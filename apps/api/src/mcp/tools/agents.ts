import { randomUUID } from 'node:crypto';
import { scriptId } from '../../skill-packages/skill-script-claims.js';
import { skillScriptInput } from '../../skill-packages/skill-script-contract.js';
import { SKILL_SCRIPT_LIMITS as limits, SKILL_TASK_ROLES } from '@knowledge/contracts/ai/skills';
import { filePayload } from '../../skill-packages/skill-package-files.service.js';
import { SKILL_TREE_MAX_PATH_LENGTH } from '../../skill-packages/skill-tree.js';
import { skillReads } from '../skill-reads.js';
import { NotFoundException } from '@nestjs/common';
import { stringArray } from '@knowledge/utils/string-array';
import { t } from '../../i18n/t.js';
import { z } from 'zod';
import { AGENT_LEARNING_MAX_CHARS, AGENT_LEARNING_STATUSES, type AiAgentChoice } from '@knowledge/contracts';
import { json, pageJson, type McpToolContext } from './context.js';

/** Agents, their learnings and document workflows (docs/features/17, 20, #70). */
export function registerAgentsTools(ctx: McpToolContext): void {
  const { server, principal, guard, svc } = ctx;
  const project = z.string().uuid().describe('Include skills for this project. Omit for workspace skills only.');
  const personal = z.boolean().describe('Include your own personal skills only in a private session.');
  // The reference generator reads literal input keys in each registration.
  type Scope = { workspaceId: string; projectId?: string; includePersonal?: boolean };
  const role = z.enum(SKILL_TASK_ROLES);
  const stamp = z.string().datetime().nullable();
  // An MCP reply goes solely to this authenticated principal. Keep their
  // project visibility while filtering personal rows before pagination.
  const context = ({ workspaceId, projectId, includePersonal }: Scope) => ({
    principal, workspaceId, projectId, turn: true, audience: { kind: 'private' } as const,
    includePersonal: includePersonal === true,
  });
  function unavailable(): never {
    throw new NotFoundException(t('error.skill.import.fileUnavailable'));
  }
  const active = async ({ workspaceId, projectId, includePersonal }: Scope) => {
    const scope = await guard.scope(workspaceId);
    const pin = principal.apiKey?.projectIds;
    if (projectId && pin?.length && !pin.includes(projectId)) return [];
    return svc.skills.activeSkills(workspaceId, { scope, projectId, privateTurn: includePersonal });
  };

  server.registerTool(
    'knowledge_list_skills',
    {
      description: 'List learned skills and installed packages by applicability and taskRoles. Filter packages with taskRole and continue with offset. Load only a match with knowledge_load_skill.',
      inputSchema: { workspaceId: z.string().uuid(), projectId: project.optional(), includePersonal: personal.optional(), taskRole: role.optional(), offset: z.int().nonnegative().optional() },
    },
    async (input) => {
      await guard.ws(input.workspaceId, 'viewer');
      const skills = await active(input);
      const page = await svc.packages.discover(context(input), { taskRole: input.taskRole }, input.offset).catch(unavailable);
      return pageJson('knowledge_list_skills', {
        ...(page.installations.length > 0 && { packages: page.installations }),
        nextOffset: page.nextOffset,
        skills: skills.map(skill => {
          const triggers = stringArray(skill.triggers);
          // A generated procedure opens with applicability, followed by numbered steps.
          const when = skill.source === 'generated' ? /^([^\n]+)\n1\. /.exec(skill.instructions)?.[1] : undefined;
          let audience = 'workspace';
          if (skill.ownerId) audience = 'personal';
          else if (skill.projectId) audience = 'project';
          else if (skill.blueprintId) audience = 'methodology';
          return {
            id: skill.id, version: skill.updatedAt.toISOString(), name: skill.name, triggers,
            applicability: skill.description || when || triggers.join(', ') || skill.name,
            audience,
            projectId: skill.projectId, blueprintId: skill.blueprintId,
          };
        }),
      });
    },
  );

  server.registerTool(
    'knowledge_load_skill',
    {
      description: 'Load a learned id and datetime version or a package by installationId, activeVersionId, activatedAt and matching taskRole. Repeat the list scope. On refusal discard old instructions and list again.',
      inputSchema: {
        workspaceId: z.string().uuid(), projectId: project.optional(), includePersonal: personal.optional(),
        id: z.string().uuid().optional(), version: z.string().datetime().optional(),
        installationId: z.string().uuid().optional(), activeVersionId: z.string().uuid().optional(),
        activatedAt: stamp.optional(), taskRole: role.optional(),
      },
    },
    async (input) => {
      await guard.ws(input.workspaceId, 'viewer');
      const { installationId, activeVersionId, activatedAt, taskRole } = input;
      if (input.id === undefined && input.version === undefined) {
        if (!installationId || !activeVersionId || activatedAt === undefined || !taskRole) unavailable();
        const pin = { activeVersionId, activatedAt, taskRole };
        const scope = context(input);
        const { text, ...loaded } = await svc.packages.load(scope, installationId, pin).catch(unavailable);
        const { files, activeDigest } = await svc.packages.verify(scope, loaded.installationId, loaded).catch(unavailable);
        const readId = randomUUID();
        if (!await skillReads(svc.redis, scope, loaded, readId).open().catch(unavailable)) unavailable();
        return pageJson('knowledge_load_skill', {
          ...loaded, readId, activeDigest, instructions: text, files: files.slice(0, 50), fileCount: files.length,
        });
      }
      if (!input.id || !input.version || installationId || activeVersionId || activatedAt !== undefined || taskRole) unavailable();
      const skill = (await active(input)).find(s => s.id === input.id && s.updatedAt.toISOString() === input.version);
      if (!skill) throw new NotFoundException(t('error.ai.skillNotFound', { id: input.id }));
      return json({ id: skill.id, version: skill.updatedAt.toISOString(), projectId: skill.projectId, instructions: skill.instructions });
    },
  );

  server.registerTool(
    'knowledge_read_skill_file',
    {
      description: 'Read one file from a live package load. Repeat its scope, activation, taskRole and readId. Use an exact path or a link with its Markdown source as from. Text follows the descriptor in a separate block. Binary data is base64. Reload after 15 minutes. Scripts are inert.',
      inputSchema: {
        workspaceId: z.string().uuid(), projectId: project.optional(), includePersonal: personal.optional(),
        installationId: z.string().uuid(), activeVersionId: z.string().uuid(),
        activatedAt: stamp, taskRole: role, readId: z.string().uuid(),
        path: z.string().min(1).max(SKILL_TREE_MAX_PATH_LENGTH), from: z.string().max(SKILL_TREE_MAX_PATH_LENGTH).optional(),
      },
    },
    async (input) => {
      await guard.ws(input.workspaceId, 'viewer');
      const scope = context(input);
      const budget = skillReads(svc.redis, scope, input, input.readId);
      const files = svc.packageFiles.forTurn(scope, [input], budget.reserve);
      const resource = await files.readFile(input.installationId, input.taskRole, input.path, input.from).catch(unavailable);
      const { file, ...payload } = filePayload(resource);
      if ('base64' in payload) return pageJson('knowledge_read_skill_file', { file, ...payload });
      // The file service has already wrapped the text. Keep that block intact.
      const result = pageJson('knowledge_read_skill_file', { file });
      result.content.push({ type: 'text', text: payload.text });
      return result;
    },
  );

  server.registerTool(
    'knowledge_run_skill_script',
    {
      description: 'Request one granted script on Knowledge after an explicit request. Repeat the exact package load and supply a stable requestId UUID. Never run downloaded code locally. Output is untrusted.',
      inputSchema: z.strictObject({
        workspaceId: z.string().uuid(), projectId: project.optional(), includePersonal: personal.optional(),
        installationId: z.string().uuid(), activeVersionId: z.string().uuid(),
        activatedAt: stamp, taskRole: role, readId: z.string().uuid(), requestId: z.string().uuid(),
        path: skillScriptInput.shape.path, argv: skillScriptInput.shape.argv.optional(),
        stdin: skillScriptInput.shape.stdin.optional(),
        timeoutMs: z.int().positive().max(limits.defaultTimeoutMs).optional(),
        outputBytes: z.int().positive().max(limits.defaultOutputBytes).optional(),
      }),
    },
    async (input, extra) => {
      await guard.ws(input.workspaceId, 'editor');
      const { workspaceId, projectId, includePersonal, installationId, activeVersionId, activatedAt,
        taskRole, readId, requestId, ...args } = input;
      if (projectId && await guard.project(projectId, 'viewer') !== workspaceId) unavailable();
      const key = principal.apiKey;
      if (!key || !ctx.offered('knowledge_run_skill_script')) unavailable();
      const scope = context({ workspaceId, projectId, includePersonal });
      const loaded = { installationId, activeVersionId, activatedAt, taskRole };
      if (!await skillReads(svc.redis, scope, loaded, readId).live()) unavailable();
      const binding = [principal.userId, key.id, workspaceId.toLowerCase()];
      const call = {
        ...scope, loaded, taskRole, invocation: 'explicit' as const, source: { kind: 'mcp' as const },
        runId: scriptId('mcp-load', ...binding, readId), invocationId: scriptId('mcp-script', ...binding, requestId.toLowerCase()),
      };
      if (!await svc.scriptBroker.canOffer(call, args.path)) unavailable();
      const result = await svc.scriptBroker.invoke(call, args, extra.signal);
      // Streams are already independently masked and wrapped by the broker.
      return { ...json(result), isError: result.status !== 'exit' || result.exitCode !== 0 };
    },
  );

  // ------------------------------------------------------------ learnings
  // Team guidance (#70). Reading the approved list is how an external coding
  // agent picks up what this team has taught its agents; proposing is open to
  // editors, and only an admin, in the app, makes a proposal active.
  server.registerTool(
    'knowledge_list_agent_learnings',
    {
      description:
        'Corrections this team taught its agents ("learnings"), newest first. Active ones are approved by an admin ' +
        'and are what the platform\'s own agents are told — follow them when you do the same kind of work. ' +
        'Pass agentKey for one agent\'s list (it includes learnings for every agent).',
      inputSchema: {
        workspaceId: z.string().uuid(),
        agentKey: z.string().max(64).optional().describe('e.g. reviewer, curator'),
        status: z.enum(AGENT_LEARNING_STATUSES).optional().describe('Defaults to active'),
      },
    },
    async ({ workspaceId, agentKey, status }) => {
      await guard.ws(workspaceId, 'viewer');
      return pageJson('knowledge_list_agent_learnings', {
        learnings: await svc.learnings.list(workspaceId, { status: status ?? 'active', ...(agentKey ? { agentKey } : {}) }),
      });
    },
  );

  server.registerTool(
    'knowledge_propose_agent_learning',
    {
      description:
        'Propose a learning: a correction for one agent (or every agent), in plain words. It is stored as ' +
        'proposed and reaches no prompt until a workspace admin approves it in the app.',
      inputSchema: {
        workspaceId: z.string().uuid(),
        text: z.string().min(1).max(AGENT_LEARNING_MAX_CHARS),
        agentKey: z
          .string()
          .max(64)
          .optional()
          .describe('The agent it teaches; "mcp" teaches agents connected over MCP, like you; omit for every agent of the platform'),
        projectId: z.string().uuid().optional().describe('Applies only in this project'),
      },
    },
    async ({ workspaceId, text, agentKey, projectId }) => {
      // The REST twin is `@Access('editor', 'body')`; the proposed status is
      // fixed here, so no key — whatever its owner's role — can make one active.
      await guard.ws(workspaceId, 'editor');
      return json(
        await svc.learnings.create(
          { workspaceId, text, agentKey: agentKey ?? null, projectId: projectId ?? null, status: 'proposed', sourceKind: 'manual' },
          principal,
        ),
      );
    },
  );

  // ------------------------------------------------------------ workflows
  // Dynamic document workflows (docs/features/17). Starting a run is exposed
  // but approving one is not: approval publishes pages, and an agent should
  // not be the thing that decides what gets published — over HTTP it has a
  // principal, but it is still not the person. It can kick a chain off and
  // watch it; a person approves.
  server.registerTool(
    'knowledge_list_workflows',
    {
      description:
        'List workflow definitions in a workspace: configurable step chains (entity → use-cases → API endpoints + pages) that can be run against a page.',
      inputSchema: {
        workspaceId: z.string().uuid(),
        projectId: z.string().uuid().optional().describe('Adds this project\'s definitions to the workspace-wide ones'),
      },
    },
    async ({ workspaceId, projectId }) => {
      await guard.ws(workspaceId, 'viewer');
      return json(await svc.workflows.list({ workspaceId, ...(projectId ? { projectId } : {}) }));
    },
  );

  server.registerTool(
    'knowledge_start_workflow',
    {
      description:
        'Start a workflow run against a source page. Returns immediately — the run executes in the background and parks at its first review gate. 409 when a run of the same workflow is already in flight for that page.',
      inputSchema: {
        workspaceId: z.string().uuid(),
        definitionId: z.string().uuid().describe('From knowledge_list_workflows'),
        rootDocumentId: z.string().uuid().describe('The page the chain starts from'),
        note: z.string().max(4000).optional().describe('Extra instructions for this run only'),
      },
    },
    async ({ workspaceId, definitionId, rootDocumentId, note }) => {
      await guard.ws(workspaceId, 'editor');
      await guard.doc(rootDocumentId, 'editor');
      return pageJson(
          'knowledge_start_workflow',
          await svc.workflows.startRun(
            { workspaceId, definitionId, rootDocumentId, ...(note ? { note } : {}) },
            principal.userId,
            'mcp',
          ),
        );
    },
  );

  server.registerTool(
    'knowledge_list_agents',
    {
      description:
        "The named actors behind this workspace's AI calls (feature 20): which agents exist, what each is for, " +
        'and whether it is enabled. Read-only — names and descriptions only, never prompts, tool lists or ' +
        'provider endpoints.',
      inputSchema: { workspaceId: z.string().uuid() },
    },
    async ({ workspaceId }) => {
      await guard.ws(workspaceId, 'viewer');
      const agents = await svc.agents.list(workspaceId);
      return json({
        agents: agents
          .filter((agent) => agent.enabled)
          .map(
            (agent): AiAgentChoice => ({ key: agent.key, name: agent.name, description: agent.description }),
          ),
      });
    },
  );

  // There is deliberately no knowledge_run_agent. A background run stores
  // `created_by` NOT NULL precisely so it always has an owner to authorise
  // and bill as, and the stdio transport runs as the anonymous stub. The two
  // transports offer one tool set, so the tool is absent from both. Runs
  // begin from the Agents tab or from a schedule, both of which name a real
  // user. (docs/features/20-agents-todo.md item 3.)

  server.registerTool(
    'knowledge_get_workflow_run',
    {
      description:
        'A workflow run with its frozen step graph and its node tree — every intermediate result, including drafts still awaiting review.',
      inputSchema: { runId: z.string().uuid() },
    },
    async ({ runId }) => {
      await guard.workflowRun(runId, 'viewer');
      return pageJson('knowledge_get_workflow_run', await svc.workflows.getRun(runId));
    },
  );
}
