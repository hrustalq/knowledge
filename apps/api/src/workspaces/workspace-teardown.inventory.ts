import type { Prisma } from '@prisma/client';

/**
 * What happens to each table when a workspace is deleted (#479).
 *
 * - `workspace` — carries `workspace_id`; deleted by it. **Key order is
 *   deletion order** (children before the parents their FKs RESTRICT on).
 * - `audit` — carries `workspace_id`; kept on purpose, so the record of what
 *   happened outlives the workspace it happened in.
 * - `page` — goes with its document in `ProjectCascadeService.cascadeDocuments`.
 * - `reference` — carries a nullable `workspace_id` and is **kept** on purpose:
 *   the sweep nulls `workspace_id` (and the `project_id` that filed it there)
 *   and never deletes the row (docs/features/88, a note). A model filed here
 *   must have both columns nullable.
 * - `parent` — no `workspace_id`; leaves with a workspace-owned parent row,
 *   through an `ON DELETE CASCADE` FK (`assistant_messages` is the one without
 *   one, and is deleted explicitly by thread).
 * - `platform` — not owned by any workspace.
 *
 * Every Prisma model is listed — `workspace-teardown.inventory.spec.ts` fails
 * when one is not, or when a `workspace_id` table is filed anywhere but
 * `workspace` / `audit` / `page` / `reference` — so a new table cannot silently
 * survive a deletion.
 */
export const WORKSPACE_TEARDOWN = {
  // Rows that hang off pages, swept by workspace in case a page was already
  // gone without them (connector revert, an older cascade).
  MergeRequestCheck: 'workspace',
  IngestionJob: 'workspace',
  Attachment: 'workspace',
  ShareLink: 'workspace',
  GlossaryExclusion: 'workspace',
  RevisionEmbed: 'workspace',
  PageLink: 'workspace',
  ConnectorLink: 'workspace',
  ConnectorConflict: 'workspace',
  Notification: 'workspace',
  NotificationSubscription: 'workspace',
  NotificationPreference: 'workspace',
  AccessGrant: 'workspace',
  AccessRequest: 'workspace',
  OnboardingRequest: 'workspace',
  CollabDraft: 'workspace',
  ComponentDeclaration: 'workspace',
  ApiOperation: 'workspace',
  ApiFixtureCall: 'workspace',
  ApiTestBinding: 'workspace',
  ApiTestRun: 'workspace',
  ApiTestSuite: 'workspace',
  ApiTestEnvironment: 'workspace',
  DocumentQualityScore: 'workspace',
  // Remove local choices and decisions targeting this workspace. Keep the account answers.
  PersonalProfile: 'platform',
  PersonalSetupDecline: 'platform',
  QuestionnaireAttempt: 'workspace',
  AnswerConsent: 'workspace',
  WorkspaceOnboardingDraft: 'workspace',
  WorkspacePersonalization: 'workspace',
  // Messages first (explicitly, by thread), then the threads.
  AssistantRecallPreference: 'workspace',
  AssistantThread: 'workspace',
  // Runs RESTRICT their definition; nodes cascade from the run.
  WorkflowRun: 'workspace',
  WorkflowDefinition: 'workspace',
  // Connector children (all cascade, listed for the ones that outlive a connector row).
  ConnectorRun: 'workspace',
  ConnectorWorkItem: 'workspace',
  ConnectorHarvest: 'workspace',
  ExternalIdentity: 'workspace',
  CodeImport: 'workspace',
  CodeFile: 'workspace',
  SourceRecipe: 'workspace',
  ProjectTrackerRoute: 'workspace',
  Connector: 'workspace',
  // The scope's runs cascade from it; both RESTRICT the connection below.
  ConnectorScopeRun: 'workspace',
  ConnectorScope: 'workspace',
  // RESTRICTed by connectors.connection_id, so after them.
  Connection: 'workspace',
  GithubInstallation: 'workspace',
  // Chat, leaves to root.
  ChatMessage: 'workspace',
  ChatChunk: 'workspace',
  ChatSubscription: 'workspace',
  ChatChannelBinding: 'workspace',
  ChatIdentity: 'workspace',
  ChatConversation: 'workspace',
  ChatAnswer: 'workspace',
  ChatIntegration: 'workspace',
  // Sites (domains, versions, pages and audience rules cascade).
  PublishedSite: 'workspace',
  PublishingSettings: 'workspace',
  // Sign-in and provisioning (identities and auth requests cascade from the provider).
  IdpGroupMapping: 'workspace',
  SsoDomain: 'workspace',
  IdentityProvider: 'workspace',
  ScimUser: 'workspace',
  ScimGroup: 'workspace',
  ScimToken: 'workspace',
  UserGroup: 'workspace',
  ApiKey: 'workspace',
  // Projects, once every table that RESTRICTs on them is empty.
  GlossaryTerm: 'workspace',
  // Cascades from its project too; deleted first so the project row is light.
  ProjectCommit: 'workspace',
  // Page branches point at it with SET NULL, and the pages are gone by now.
  ProjectBranch: 'workspace',
  Project: 'workspace',
  // No FK in either direction.
  ActivityLog: 'workspace',
  AgentLearning: 'workspace',
  // Cascades from its run too; deleted first so the run rows are light.
  AgentRunStep: 'workspace',
  AgentRun: 'workspace',
  AgentTrigger: 'workspace',
  ConfigurationProposal: 'workspace',
  AiAgent: 'workspace',
  AiModel: 'workspace',
  AiPlugin: 'workspace',
  AiProvider: 'workspace',
  AiSettings: 'workspace',
  PersonalSkill: 'workspace',
  SkillRevision: 'workspace',
  SkillProposal: 'workspace',
  AiSkill: 'workspace',
  // Portable Agent Skills (#1904): an installation carries a nullable
  // workspace_id (a built-in has none and stays); its versions, review
  // attempts and activation events cascade from it. Import jobs go first so
  // no job is left unlinked mid-sweep.
  SkillScriptInvocation: 'workspace',
  SkillScriptEntry: 'workspace',
  SkillScriptPolicy: 'workspace',
  SkillImportJob: 'workspace',
  SkillInstallation: 'workspace',
  AiUsage: 'workspace',
  AiUserBudget: 'workspace',
  AnswerFeedback: 'workspace',
  EmbedFile: 'workspace',
  EmbedNode: 'workspace',
  EmbedNodeHead: 'workspace',
  EntityAlias: 'workspace',
  ExportJob: 'workspace',
  ImportJob: 'workspace',
  Memo: 'workspace',
  // A finding carries a verbatim quote of a page in this workspace (#1390,
  // docs/features/88 § Deletion 2): teardown's promise is that a deleted
  // workspace's content is gone, so the quote goes with it — a row that is not
  // a page must not outlive the page it quotes.
  NoteFinding: 'workspace',
  // A person's note (docs/features/88): the row outlives the workspace, which
  // the sweep nulls off it. Never deleted here — see `nullWorkspaceReferences`.
  Note: 'reference',
  // The person's notes switch (#1408): it carries no `workspace_id`, and one
  // workspace's death has nothing to do with a preference. It goes with the person.
  NoteSettings: 'platform',
  // A signed-ingestion credential (#1473): no `workspace_id` — it is the
  // person's, and a workspace's death must not revoke an integration that
  // writes their notes elsewhere.
  NoteIngestKey: 'platform',
  // A note's work outbox (#1425, docs/features/88 § Deletion 1): it carries no
  // `workspace_id`; it is the note's work, not the workspace's.
  NoteJob: 'platform',
  // A page, URL or file a note names (#1390, docs/features/88 §
  // Deletion 1): no `workspace_id` and no quote — it lives and dies with the
  // note, so a workspace's death must not touch it.
  NoteReference: 'platform',
  // Memory banks (#986), leaves to root.
  MemoryOperation: 'workspace',
  MemoryMentalModelHistory: 'workspace',
  MemoryMentalModel: 'workspace',
  MemoryDirective: 'workspace',
  MemoryObservationEvidence: 'workspace',
  MemoryObservationHistory: 'workspace',
  MemoryObservationScopeMember: 'workspace',
  MemoryUnit: 'workspace',
  MemoryObservationScope: 'workspace',
  MemoryBank: 'workspace',
  MemoType: 'workspace',
  // Imports cascade from their link; listed first for the ones a link outlived.
  PlaudImport: 'workspace',
  PlaudLink: 'workspace',
  KnowledgeCapture: 'workspace',
  KnowledgeConflict: 'workspace',
  KnowledgeHealthSettings: 'workspace',
  KnowledgeIssue: 'workspace',
  McpToolCall: 'workspace',
  OpsEvent: 'workspace',
  PageTemplate: 'workspace',
  ProjectBlueprint: 'workspace',
  PageView: 'workspace',
  ReleaseTag: 'workspace',
  SavedFilter: 'workspace',
  SearchQuery: 'workspace',
  SourcePolicy: 'workspace',
  WorkspaceSettings: 'workspace',
  // A member's voice profile (#1403, docs/features/89 § Deletion matrix): the
  // row carries `workspace_id` and goes with it; `deleteWorkspaceGraph` sweeps
  // its `VoiceProfile` vertex (the type is in WORKSPACE_VERTEX_TYPES). Above
  // WorkspaceMember, which RESTRICTs the workspace row and stays last.
  VoiceProfile: 'workspace',
  // An approved pipeline plugin (#1710, doc 91): workspace-scoped with no FK
  // in either direction, so it goes with the workspace like every table that
  // carries `workspace_id`. Above WorkspaceMember, which stays last.
  ConnectorPlugin: 'workspace',
  WorkspaceInvitation: 'workspace',
  // RESTRICTs the workspaces row, which goes last of all.
  WorkspaceMember: 'workspace',

  AuditLog: 'audit',

  Document: 'page',
  DocumentBranch: 'page',
  DocumentRevision: 'page',
  DocumentThread: 'page',
  DocumentComment: 'page',
  RevisionParent: 'page',
  RevisionDiff: 'page',
  MergeRequest: 'page',
  MergeRequestThread: 'page',
  MergeRequestComment: 'page',
  MergeRequestReviewer: 'page',
  SiteVersionPage: 'page',

  OnboardingRequestEvent: 'parent',
  OnboardingAiReview: 'parent',
  RequestNotification: 'parent',
  AssistantMessage: 'parent',
  AssistantThreadShare: 'parent',
  ProjectCommitParent: 'parent',
  ProjectCommitChange: 'parent',
  WorkflowRunNode: 'parent',
  ConnectorRunItem: 'parent',
  ChatBufferedMessage: 'parent',
  ChatHarvestMark: 'parent',
  ChatLinkCode: 'parent',
  SiteDomain: 'parent',
  SiteVersion: 'parent',
  SiteAudienceRule: 'parent',
  UserIdentity: 'parent',
  OAuthToken: 'parent',
  SsoAuthRequest: 'parent',
  ScimGroupMember: 'parent',
  UserGroupMember: 'parent',
  PageTemplateVersion: 'parent',
  ProjectBlueprintVersion: 'parent',
  // Portable Agent Skills children (#1904): no workspace_id; versions, review
  // attempts and activation events leave through the skill_installations
  // ON DELETE CASCADE.
  SkillScriptGrant: 'parent',
  SkillActivationEvent: 'parent',
  SkillReviewAttempt: 'parent',
  SkillPackageVersion: 'parent',

  Workspace: 'platform',
  PlatformAccessPolicy: 'platform',
  AdminQuestionnaireDraft: 'platform',
  OnboardingAi: 'platform',
  OnboardingAiReservation: 'platform',
  User: 'platform',
  Session: 'platform',
  // OAuth for MCP (#1352): clients are global; a request is a minutes-long
  // authorize attempt by a person; tokens leave with their grant (an api_keys row).
  OAuthClient: 'platform',
  OAuthRequest: 'platform',
  AdminSetupLink: 'platform',
  PasswordResetToken: 'platform',
  EmailVerificationToken: 'platform',
  // A person's sign-in (#857): the workspace's connections go, the credential stays with its owner.
  Credential: 'platform',
} as const satisfies Record<Prisma.ModelName, 'workspace' | 'audit' | 'page' | 'reference' | 'parent' | 'platform'>;

/** The `workspace` models in deletion order. */
export const WORKSPACE_ROWS = (Object.keys(WORKSPACE_TEARDOWN) as Prisma.ModelName[]).filter(
  (m) => WORKSPACE_TEARDOWN[m] === 'workspace',
);

/** The `reference` models: kept, unfiled from the workspace, never deleted by the sweep. */
export const WORKSPACE_REFERENCE_ROWS = (Object.keys(WORKSPACE_TEARDOWN) as Prisma.ModelName[]).filter(
  (m) => WORKSPACE_TEARDOWN[m] === 'reference',
);

type ReferenceDelegate = {
  updateMany(args: {
    where: { workspaceId: string };
    data: { workspaceId: null; projectId: null };
  }): Promise<unknown>;
};

/**
 * Unfiles every `reference` row naming a workspace, before its projects go.
 *
 * `workspace_id` and `project_id` are filing hints, not ownership
 * (docs/features/88): the row survives the workspace, and this sweep never
 * deletes it. Both columns are nulled together because they are one filing —
 * the ADR makes `workspace_id` follow a project's moves (§ Deletion 3), so a
 * row naming this workspace will carry a `project_id` inside it or null. A
 * future `reference` model must keep both columns nullable, or this UPDATE has
 * nowhere to write.
 *
 * The match is `workspace_id`: a row filed only to a project of this workspace
 * (no `workspace_id`) is not unfiled here. #1409's filing rule is what keeps the
 * two columns in step; if it does not, this needs a second, project-scoped pass.
 */
export async function nullWorkspaceReferences(
  tx: Prisma.TransactionClient,
  workspaceId: string,
): Promise<void> {
  for (const model of WORKSPACE_REFERENCE_ROWS) {
    await referenceDelegateOf(tx, model).updateMany({
      where: { workspaceId },
      data: { workspaceId: null, projectId: null },
    });
  }
}

function referenceDelegateOf(tx: Prisma.TransactionClient, model: Prisma.ModelName): ReferenceDelegate {
  return (tx as unknown as Record<string, ReferenceDelegate>)[model.charAt(0).toLowerCase() + model.slice(1)];
}
