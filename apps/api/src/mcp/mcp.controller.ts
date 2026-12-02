import { Controller, Delete, Get, Header, HttpCode, Logger, Post, Query, Req, Res } from '@nestjs/common';
import { ApiOperation, ApiProduces, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { CAPTURE_KIT_CLIENTS, SKILL_DIR_KEYS, type CaptureKitResponse, type McpConnectionInfo, type SkillStackResponse } from '@knowledge/contracts';
import { CurrentPrincipal, InstallKeyOk, McpKeyOk, ReadKeyOk } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { MCP_SERVER_NAME, toolsetsNotOffered } from './mcp-tools.js';
import { noTrackOf } from '../analytics/analytics.recorder.js';
import { CollabDraftToolsService } from '../collab/collab-draft-tools.service.js';
import { McpService, type McpExtras } from './mcp.service.js';
import { PRODUCT_VERSION } from '../config/version.js';
import { Returns } from '../common/returns.decorator.js';
import { oauthEnabled } from '../auth/oauth-urls.js';

/**
 * MCP over Streamable HTTP (docs/features/33): the stdio server's tool set,
 * reachable by any client that can send a bearer header — Claude Code, Codex,
 * Gemini CLI, Cursor, VS Code and the rest.
 *
 * Stateless on purpose. Each POST builds a server bound to that request's
 * principal and throws it away: there is no session to pin a principal to,
 * nothing to leak between two callers, nothing to lose on a restart or behind a
 * second API replica. The cost is that the server cannot push — GET (the SSE
 * stream) answers 405, which the spec allows and every client falls back from.
 *
 * Authentication is the global AuthGuard, unchanged: `Authorization: Bearer
 * kn_…` resolves the same principal it does for REST. Authorization is per
 * tool, inside McpService — this route has no `@Access` because a JSON-RPC
 * POST has no single workspace to check. That is also why it is `@ReadKeyOk`:
 * for a read-only key, POST here is transport, not intent.
 *
 * `@McpKeyOk` on the whole controller: these are the only routes a key limited
 * to toolsets may call (#945).
 */
@ApiTags('mcp')
@McpKeyOk()
@Controller('v1/mcp')
export class McpController {
  private readonly logger = new Logger(McpController.name);

  /** The draft tools need the collab gateway, which only this process has (#316). */
  private readonly extras: McpExtras;

  constructor(
    private readonly mcp: McpService,
    private readonly config: ConfigService,
    drafts: CollabDraftToolsService,
  ) {
    this.extras = { drafts };
  }

  @Post()
  @ReadKeyOk()
  @ApiOperation({
    summary: 'MCP Streamable HTTP endpoint (JSON-RPC). Point an MCP client here with a Bearer API key',
  })
  async handle(@CurrentPrincipal() principal: Principal, @Req() req: Request, @Res() res: Response): Promise<void> {
    const asks = (method: string) => [req.body as unknown].flat().some((m) => (m as { method?: unknown } | null)?.method === method);
    const initialize = asks('initialize');
    // Only a listing is cut by section (#945): a call to a switched-off section's tool meets the per-call gate either way.
    const offSections = initialize || asks('tools/list') ? await this.offSections(principal) : undefined;
    // The personal switches ride with the sections (#1410): the same two messages need them.
    const offToolsets = initialize || asks('tools/list') ? await this.offToolsets(principal) : undefined;
    // Only `initialize` carries the instructions, so only it pays for the learnings read (#305). Guidance is
    // advisory: a failed read falls back to this caller's instructions without it rather than refusing the client.
    const instructions = initialize
      ? await this.mcp.instructionsFor(principal, offSections, offToolsets).catch((err: unknown) => {
          this.logger.warn({ err }, 'MCP learnings unavailable; instructions sent without team guidance');
          return undefined;
        })
      : undefined;
    const { server } = this.mcp.buildServer(principal, { ...this.extras, noTrack: noTrackOf(req.headers), instructions, offSections, offToolsets });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      this.logger.error({ err: e }, 'MCP request failed');
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  }

  // Declared before nothing parameterised, but kept above the 405s anyway so
  // the literal segments read first.
  @Get('connection')
  @Returns('McpConnectionInfo')
  @ApiOperation({ summary: 'What an MCP client needs to connect: endpoint URL, auth mode, and the tools it would get' })
  async connection(@CurrentPrincipal() principal: Principal): Promise<McpConnectionInfo> {
    const offSections = await this.offSections(principal);
    const offToolsets = await this.offToolsets(principal);
    const extras = { ...this.extras, offSections, offToolsets };
    return {
      url: this.mcp.publicUrl(),
      serverName: MCP_SERVER_NAME,
      authMode: this.config.get('AUTH_MODE') === 'api-key' ? 'api-key' : 'none',
      oauth: oauthEnabled(this.config),
      version: PRODUCT_VERSION,
      tools: this.mcp.toolsFor(principal, extras),
      notOffered: toolsetsNotOffered(principal, offSections, offToolsets),
      skill: await this.mcp.skillStampFor(principal, extras),
    };
  }

  /** A failed read offers every section's tools, which the per-call gate still refuses where they are off. */
  private offSections(principal: Principal) {
    return this.mcp.sectionsOffFor(principal).catch((err: unknown) => {
      this.logger.warn({ err }, 'MCP sections unavailable; every toolset offered');
      return undefined;
    });
  }

  /** A failed read withholds notes (a personal archive is not offered on an uncertain answer); the per-call guard still refuses. */
  private offToolsets(principal: Principal) {
    return this.mcp.offToolsetsFor(principal).catch((err: unknown) => {
      this.logger.warn({ err }, 'MCP note settings unavailable; the notes toolset is withheld');
      return ['notes'] as const;
    });
  }

  @Get('skill')
  @InstallKeyOk()
  @Header('Content-Type', 'text/markdown; charset=utf-8')
  @ApiProduces('text/markdown')
  @ApiOperation({
    summary:
      'SKILL.md for an AI agent using this knowledge base over MCP, generated for the caller (workspaces, projects, offered tools)',
  })
  skill(@CurrentPrincipal() principal: Principal): Promise<string> {
    return this.mcp.skillFor(principal, undefined, this.extras);
  }

  /*
   * The skill as a stack (#945): a core skill and one per offered toolset that
   * has a playbook, for a client with a skills directory. JSON for a person or
   * a tool; `install` is the same files as a script. `GET skill` above stays
   * the one-file default.
   */
  @Get('skills')
  @InstallKeyOk()
  @Returns('SkillStackResponse')
  @ApiQuery({ name: 'dir', enum: SKILL_DIR_KEYS, required: false })
  @ApiOperation({
    summary: 'The skill as a stack of SKILL.md files for the caller: a core skill plus one per offered toolset that has a playbook',
  })
  skills(@CurrentPrincipal() principal: Principal, @Query('dir') dir?: string): Promise<SkillStackResponse> {
    return this.mcp.skillStackFor(principal, dir, this.extras);
  }

  @Get('skills/install')
  @InstallKeyOk()
  @Header('Content-Type', 'text/x-shellscript; charset=utf-8')
  @ApiProduces('text/x-shellscript')
  @ApiQuery({ name: 'dir', enum: SKILL_DIR_KEYS, required: false })
  @ApiOperation({
    summary: "The skill stack as a POSIX shell script that installs it into a client's skills directory and removes a skill no longer offered",
  })
  skillsInstaller(@CurrentPrincipal() principal: Principal, @Query('dir') dir?: string): Promise<string> {
    return this.mcp.skillStackInstallerFor(principal, dir, this.extras);
  }

  /*
   * One setup command (#1347): registers the server with one client, installs
   * the skill and, inside a git repository, the capture kit. The two
   * installers above, composed, plus the register step.
   */
  @Get('setup/install')
  @InstallKeyOk()
  @Header('Content-Type', 'text/x-shellscript; charset=utf-8')
  @ApiProduces('text/x-shellscript')
  @ApiQuery({ name: 'client', type: String, description: 'A client id from the Connect AI table (claude-code, codex, cursor, …)' })
  @ApiQuery({ name: 'skill', enum: ['stack', 'single'], required: false, description: 'single installs one SKILL.md where a stack is available; stack is the default' })
  @ApiQuery({ name: 'kit', enum: ['yes', 'no'], required: false, description: 'no leaves the capture kit out; yes is the default' })
  @ApiQuery({
    name: 'scope',
    enum: ['user', 'project'],
    required: false,
    description: "project writes the client's committable config into the git repository it runs in (#1348) instead of registering per user; user is the default",
  })
  @ApiQuery({
    name: 'signIn',
    enum: ['key', 'oauth'],
    required: false,
    description: 'oauth registers the server with no credential and prints how the client signs in through the browser (#1371); needs MCP_OAUTH_ENABLED. key is the default',
  })
  @ApiOperation({
    summary: 'One POSIX shell script that registers the MCP server with a client, installs the skill and, inside a git repository, the capture kit',
  })
  setupInstaller(
    @CurrentPrincipal() principal: Principal,
    @Query('client') client: string,
    @Query('skill') skill?: string,
    @Query('kit') kit?: string,
    @Query('scope') scope?: string,
    @Query('signIn') signIn?: string,
  ): Promise<string> {
    return this.mcp.setupInstallerFor(
      principal,
      client ?? '',
      { ...(skill ? { skill } : {}), ...(kit ? { kit } : {}), ...(scope ? { scope } : {}), ...(signIn ? { signIn } : {}) },
      this.extras,
    );
  }

  /*
   * The capture kit (issue #73): a skill or rule, a hook script and the hook
   * entries for one coding agent, generated for the caller like the skill.
   * The JSON is for a person or a tool; `install` is the same files as a
   * script, for `curl … | sh` from the repository root.
   */
  @Get('capture-kit')
  @InstallKeyOk()
  @Returns('CaptureKitResponse')
  @ApiQuery({ name: 'client', enum: CAPTURE_KIT_CLIENTS })
  @ApiOperation({
    summary:
      'Capture kit for a coding agent: the skill/rule, the hook script and its entries, generated for the caller. 403 for a key offered no capture tools',
  })
  captureKit(@CurrentPrincipal() principal: Principal, @Query('client') client: string): Promise<CaptureKitResponse> {
    return this.mcp.captureKitFor(principal, client);
  }

  @Get('capture-kit/install')
  @InstallKeyOk()
  @Header('Content-Type', 'text/x-shellscript; charset=utf-8')
  @ApiProduces('text/x-shellscript')
  @ApiQuery({ name: 'client', enum: CAPTURE_KIT_CLIENTS })
  @ApiOperation({ summary: 'The capture kit as a POSIX shell script that installs it into the git repository it runs in' })
  captureKitInstaller(@CurrentPrincipal() principal: Principal, @Query('client') client: string): Promise<string> {
    return this.mcp.captureKitInstallerFor(principal, client);
  }

  @Get()
  @HttpCode(405)
  @Header('Allow', 'POST')
  @ApiOperation({ summary: 'Not supported: the server is stateless and opens no SSE stream (405, per the MCP spec)' })
  noStream() {
    return methodNotAllowed();
  }

  @Delete()
  @HttpCode(405)
  @Header('Allow', 'POST')
  @ApiOperation({ summary: 'Not supported: there are no sessions to end (405)' })
  noSession() {
    return methodNotAllowed();
  }
}

function methodNotAllowed() {
  return { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null };
}
