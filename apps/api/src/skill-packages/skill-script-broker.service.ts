import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { UUID_RE } from '@knowledge/contracts';
import {
  SKILL_SCRIPT_LIMITS as limits, type SkillScriptAudience, type SkillScriptRequest, type SkillScriptResult, type SkillScriptStream,
  type SkillTaskRole,
} from '@knowledge/contracts/ai/skills';
import { newAccessContext, runInAccessContext } from '../auth/access-context.js';
import { AuditService } from '../auth/audit.service.js';
import { TokenAuthService } from '../auth/token-auth.service.js';
import { SECRET_PATTERNS } from '../common/secret-scan.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { canonicalPrincipal } from './skill-imports.service.js';
import { SkillPackageResolver, type SkillPackageContext } from './skill-package-resolver.service.js';
import { SkillPolicyService } from './skill-policy.service.js';
import { pathCarriesCredentialShape, SKILL_PREFLIGHT_POLICY_VERSION as policyVersion } from './skill-preflight.js';
import { SkillRunnerClient } from './skill-runner-client.js';
import { reserveScript } from './skill-script-claims.js';
import { skillScriptInput } from './skill-script-contract.js';
import { decideSkillScript, type SkillScriptFacts } from './skill-script-policy.js';
import { SkillScriptService } from './skill-script.service.js';

/** Supplied only by the server handling a turn. A retry must retain both UUIDs. */
export interface ScriptInvocation extends SkillPackageContext {
  audience: SkillScriptAudience;
  source: { kind: 'agent'; agentKey: string } | { kind: 'mcp' };
  invocation: 'explicit';
  invocationId: string;
  runId: string;
  taskRole: SkillTaskRole;
  loaded: SkillScriptFacts['loaded'];
}

// Include URL tickets, reset, SCIM and OAuth credentials beyond the common scanner.
const knowledgeToken = /k(?:[nsrtv]|scim|o[rc]?)_[A-Za-z0-9_-]{20,}/;

function present({ bytes, truncated }: SkillScriptStream, name: string) {
  let text = new TextDecoder().decode(bytes);
  // A PEM header match alone would leave the key material in the stream.
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY[\s\S]*/g, '[redacted]')
    .replace(new RegExp(knowledgeToken.source, 'g'), '[redacted]')
    .replace(/\bBearer\s+\S+/gi, '[redacted]');
  for (const [, pattern] of SECRET_PATTERNS) text = text.replace(new RegExp(pattern.source, 'g'), '[redacted]');
  if (pathCarriesCredentialShape(text)) text = '[redacted]';
  return { text: wrapUntrusted(text, name, 'script'), truncated };
}

function expose(result: SkillScriptResult) {
  if (result.status === 'denied' || result.status === 'unavailable') return result;
  return { ...result, stdout: present(result.stdout, 'skill_stdout'), stderr: present(result.stderr, 'skill_stderr') };
}

const denied = { status: 'denied', reason: 'scope-denied' } as const;
const cancelled = { status: 'cancelled' } as const;
const unknownOutcome = { status: 'unknown' } as const;

@Injectable()
export class SkillScriptBroker {
  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: SkillPackageResolver,
    private readonly policy: SkillPolicyService,
    private readonly scripts: SkillScriptService,
    private readonly tokens: TokenAuthService,
    private readonly runner: SkillRunnerClient,
    private readonly audit: AuditService,
  ) {}

  private async caller({ principal, workspaceId, source }: ScriptInvocation): Promise<SkillScriptFacts['caller']> {
    const key = principal.apiKey;
    if (key) {
      const live = await this.tokens.mcpConnection(principal, key.id);
      if (!live || live.userId !== principal.userId || !isDeepStrictEqual(live.apiKey, key)) throw new Error();
    }
    if (source.kind === 'mcp') {
      if (principal.mode !== 'api-key' || !key || key.scope !== 'write' ||
          (key.toolsets && !key.toolsets.includes('agents'))) throw new Error();
      return { kind: 'mcp', connectionId: key.id, userId: principal.userId };
    }
    if (source.kind !== 'agent' || !source.agentKey) throw new Error();
    const row = await this.prisma.aiAgent.findUnique({
      where: { workspaceId_key: { workspaceId, key: source.agentKey }, enabled: true }, select: { id: true },
    });
    if (!row) throw new Error();
    return { kind: 'agent', agentId: row.id };
  }

  private async consent(ctx: ScriptInvocation, path: string, activeDigest: string, caller: SkillScriptFacts['caller']) {
    const { principal, workspaceId, projectId, loaded, audience } = ctx;
    const grantee = caller.kind === 'agent' ? caller : { kind: caller.kind, connectionId: caller.connectionId };
    const consent = await this.scripts.consent(principal, loaded.installationId, {
      workspaceId, projectId: projectId ?? undefined, activeVersionId: loaded.activeVersionId,
      activatedAt: loaded.activatedAt, activeDigest, path, grantee, audience,
    });
    if (consent.denial || !consent.grant || !consent.state.effective) throw new Error();
    return { ...consent, grant: consent.grant };
  }

  /** Discovery only. No claim or byte reads, and invoke repeats all checks. */
  async canOffer(ctx: ScriptInvocation, path: string) {
    if (!this.runner.configured || ctx.taskRole !== ctx.loaded.taskRole) return false;
    try {
      const caller = await this.caller(ctx);
      const current = await this.resolver.verify(ctx, ctx.loaded.installationId, ctx.loaded);
      if (!current.activeDigest || (current.target.kind === 'personal' && !ctx.includePersonal) ||
          !current.files.some(file => file.kind === 'script' && file.path === path)) return false;
      await this.consent(ctx, path, current.activeDigest, caller);
      return true;
    } catch {
      return false;
    }
  }

  /** Only input is model-controlled. No raw exception or stream crosses the audit boundary. */
  async invoke(context: ScriptInvocation, input: unknown, signal: AbortSignal) {
    if (signal.aborted) return cancelled;
    const parsed = skillScriptInput.safeParse(input);
    if (!parsed.success || parsed.data.timeoutMs > limits.defaultTimeoutMs ||
        parsed.data.outputBytes > limits.defaultOutputBytes ||
        [parsed.data.path, parsed.data.stdin, ...parsed.data.argv].some(value => knowledgeToken.test(value)) ||
        pathCarriesCredentialShape(parsed.data.path)) return { status: 'denied', reason: 'invalid-input' } as const;
    const { path, timeoutMs, outputBytes } = parsed.data;
    const start = performance.now();
    try {
      const ctx = structuredClone(context);
      ctx.turn = true;
      ctx.includePersonal = ctx.includePersonal === true;
      ctx.workspaceId = ctx.workspaceId.toLowerCase();
      ctx.projectId = ctx.projectId?.toLowerCase() ?? null;
      ctx.principal = canonicalPrincipal(ctx.principal);
      const { principal, workspaceId, projectId, loaded, audience, invocation, taskRole } = ctx;
      const invocationId = ctx.invocationId.toLowerCase();
      const runId = ctx.runId.toLowerCase();
      if (!UUID_RE.test(invocationId) || !UUID_RE.test(runId) ||
          invocation !== 'explicit' || !taskRole || taskRole !== loaded.taskRole || !audience) return denied;
      const { installationId, activeVersionId } = loaded;
      const caller = await this.caller(ctx);
      const selection = await this.resolver.verify(ctx, installationId, loaded);
      const { activeDigest } = selection;
      if (!activeDigest || (selection.target.kind === 'personal' && !ctx.includePersonal)) return denied;
      const first = await this.consent(ctx, path, activeDigest, caller);
      if (signal.aborted) return cancelled;
      const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs + 25_000)]);
      const claim = await reserveScript(this.prisma, { invocationId, runId, workspaceId, timeoutMs, outputBytes });
      if (claim !== 'reserved') return { status: claim } as const;

      let attempted = false;
      let contents: ReadonlyMap<string, Uint8Array>;
      const authorize = (send?: (request: SkillScriptRequest) => void) => this.prisma.withTransaction(() =>
        runInAccessContext({ ...newAccessContext(), fresh: true }, async () => {
          // consent takes the workspace and installation locks. Keep both through verification.
          const { state, enabledPaths, grant } = await this.consent(ctx, path, activeDigest, caller);
          if (!isDeepStrictEqual(grant, first.grant) || !isDeepStrictEqual(caller, await this.caller(ctx))) throw new Error();
          const current = await this.resolver.verify(ctx, installationId, loaded);
          if (current.activeDigest !== activeDigest || current.taskRole !== taskRole) throw new Error();
          const { target } = current;
          const access = await this.policy.executionFacts(principal, target, { workspaceId, shared: audience.kind !== 'private' });
          const release = target.kind === 'built-in' ? { installationId, activeVersionId, activeDigest } : null;
          const review = release ? null : await this.prisma.skillReviewAttempt.findUnique({
            where: { versionId_digest_policyVersion: { versionId: activeVersionId, digest: activeDigest, policyVersion } },
          });
          const decision = decideSkillScript({
            operatorEnabled: state.operatorEnabled, workspace: { workspaceId, scriptsEnabled: state.workspaceEnabled },
            principal, workspaceId, projectId, audience, audienceAllowed: true, invocation, loaded, caller, access,
            current: { ...current, activeDigest, enabledPaths }, release, review, grant, contents,
          }, parsed.data);
          if (!decision.allowed) throw new Error();
          // The claim already committed. Queue the frame before releasing the consent locks.
          // No runner I/O is awaited in this read transaction.
          if (!send) return;
          stop.throwIfAborted();
          attempted = true;
          send(decision.request);
        }));

      let result: SkillScriptResult | null = null;
      try {
        contents = await this.scripts.snapshot(principal, first.grant, selection.files, stop);
        if (selection.files.some(file => knowledgeToken.test(file.path)) ||
            [...contents.values()].some(bytes => knowledgeToken.test(Buffer.from(bytes).toString('latin1')))) throw new Error();
        result = await this.runner.run(stop, authorize);
      } catch {
        // Never relay diagnostics or retry a possibly transmitted frame.
      }
      const callerId = caller.kind === 'agent' ? { agentId: caller.agentId } : { connectionId: caller.connectionId };
      const failure = attempted ? unknownOutcome : denied;
      const outcome = signal.aborted ? 'cancelled' : result?.status ?? failure.status;
      try {
        await this.audit.recordRequired({
          action: 'ai.skill.script.invocation', actor: principal.userId, workspaceId, target: installationId,
          durationMs: Math.floor(performance.now() - start), ok: !signal.aborted && result?.status === 'exit' && result.exitCode === 0,
          params: { invocationId, runId, activeVersionId, path, ...callerId, outcome },
        });
      } catch {
        return signal.aborted ? cancelled : failure;
      }
      if (signal.aborted) return cancelled;
      if (!attempted || !result) return failure;
      await authorize();
      if (signal.aborted) return cancelled;
      return expose(result);
    } catch {
      return signal.aborted ? cancelled : denied;
    }
  }
}
