import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AgentRegistryService } from '../../agents/agent-registry.service.js';
import { AiUsageService } from '../../ai/ai-usage.service.js';
import { AssistantClient } from '../../assistant/assistant.client.js';
import type { Env } from '../../config/env.js';
import { githubRepoAcl, githubTeamMembers } from './github-acl.js';
import { TreeSitterService } from './tree-sitter.service.js';
import { PipelineHost } from './pipeline/pipeline.host.js';
import type {
  CodeImportIndex,
  ConnectorAdapter,
  ConnectorContext,
  ExternalAcl,
  ExternalDocument,
  ExternalGroupMember,
  ExternalPrincipal,
  ExternalRef,
} from './connector.types.js';
import type { ConnectorCapabilities, ConnectorKind } from '@knowledge/contracts';

/**
 * A repository as a subject to document (docs/features/27).
 *
 * `markdown-git` mirrors prose that already exists. This one reads the *code*
 * and derives pages that exist nowhere upstream: a hub for the repository, one
 * page per module, and — when the binding's pipeline selects them — the wiki
 * sections, release notes and API specs.
 *
 * ## The one house rule this adapter bends, and why
 *
 * Every other adapter is plain `fetch` with no model anywhere near it. This one
 * injects the model client, because every other adapter's external system
 * already holds prose and this one's holds source code: there is no "fetch the
 * text" step to separate from "write the text". Keeping the derivation in the
 * adapter is what avoids the alternative — a kind-specific branch inside
 * `ConnectorSyncService`, which would put this feature's shape into the generic
 * pipeline every other connector runs through.
 *
 * The rule that replaces it is **the adapter derives, the pipeline stages, the
 * API applies** — feature 17's *worker generates, API publishes*, one layer
 * down. Nothing here writes a page; staging and review are unchanged.
 *
 * ## The pipeline host (#1696)
 *
 * The derivation itself lives in `adapters/pipeline/`: this class is the
 * `ConnectorAdapter` seam and the host's owner. A run resolves its pipeline
 * once into `ctx.pipeline`, the host downloads the archive and builds the plan
 * once per context, and each selected parser emits its units, code facts and
 * warnings. `pipeline = null` means the legacy pipeline derived from the
 * connector config, and it reproduces the pre-4.2 output exactly.
 */
@Injectable()
export class CodebaseAdapter implements ConnectorAdapter {
  readonly kind: ConnectorKind = 'codebase';
  // `webhook: true` since the repo wiki (docs/features/46): a push queues an
  // unscoped run in `ConnectorWebhookController`, and this adapter is never
  // asked to name units from a delivery — which is why it has no `verifyWebhook`.
  readonly capabilities: ConnectorCapabilities = { pull: true, push: false, webhook: true, tree: true, acl: true };

  private readonly pipeline: PipelineHost;

  constructor(
    treeSitter: TreeSitterService,
    agents: AgentRegistryService,
    client: AssistantClient,
    aiUsage: AiUsageService,
    config: ConfigService<Env, true>,
  ) {
    this.pipeline = new PipelineHost(treeSitter, agents, client, aiUsage, config);
  }

  /** The repository's readers, the same for every page (#76) — see `github-acl.ts`. */
  permissions(ctx: ConnectorContext): Promise<ExternalAcl> {
    return githubRepoAcl(ctx);
  }

  groupMembers(ctx: ConnectorContext, group: ExternalPrincipal): Promise<ExternalGroupMember[]> {
    return githubTeamMembers(ctx, group);
  }

  testConnection(
    ctx: ConnectorContext,
  ): Promise<{ ok: boolean; detail?: string; apiSpecSuggestions?: string[] }> {
    // Deliberately does not parse: this answers "can I reach it and is there
    // anything there", and a person is waiting for it in a dialog.
    return this.pipeline.testConnection(ctx);
  }

  /** The same set as `children()`, flat — the orphan repair pass reads this. */
  async *list(ctx: ConnectorContext): AsyncIterable<ExternalRef> {
    for (const ref of await this.pipeline.units(ctx)) {
      const { parentExternalId: _parent, hasChildren: _children, ...flat } = ref;
      yield flat;
    }
  }

  /**
   * The two-level shape `list()` already implies, said out loud.
   *
   * The overview has been "the page everything else hangs under" since this
   * adapter was written, but it was never in the data — so `seedFlat` imported
   * the overview and every module as siblings, and a repo with forty modules
   * put forty pages at the destination's top level.
   */
  async *children(ctx: ConnectorContext, parent: ExternalRef | null): AsyncIterable<ExternalRef> {
    const want = parent?.externalId ?? null;
    for (const ref of await this.pipeline.units(ctx)) {
      if ((ref.parentExternalId ?? null) === want) yield ref;
    }
  }

  fetch(ctx: ConnectorContext, ref: ExternalRef): Promise<ExternalDocument> {
    return this.pipeline.fetch(ctx, ref);
  }

  /**
   * The repository's reverse-import index at the head this run read (#236).
   * A pipeline that selects no `knowledge.imports` parser answers an empty
   * index; the caller owns the "leave the stored one alone" rule because the
   * adapter cannot read stored facts.
   */
  codeImports(ctx: ConnectorContext): Promise<CodeImportIndex> {
    return this.pipeline.codeImports(ctx);
  }

  /**
   * The parser ids the run executes: the plan's effective selection, which is
   * the connector's pipeline narrowed by `.knowledge/pipeline.yml` (#1735).
   */
  async effectiveParserIds(ctx: ConnectorContext): Promise<string[]> {
    return (await this.pipeline.plan(ctx)).parsers.map((parser) => parser.id);
  }
}
