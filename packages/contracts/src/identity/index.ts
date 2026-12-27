import type { CapabilityGoal, CapabilityId } from '@knowledge/contracts/capabilities';
import type { IngestionJobStatus, Locale, RevisionStatus, ScopedSetting, SourceVerificationState } from '@knowledge/contracts/core';
import type { FactExtractor } from '@knowledge/contracts/graph';
import type { ActivityEntry } from '@knowledge/contracts/documents';

// stale detection / reindex scheduling, historical fact queries
// ---------------------------------------------------------------------------

/**
 * Workspace role hierarchy: guest < viewer < editor < admin.
 *
 * `guest` sits below the ladder rather than on it: a guest reads nothing in the
 * workspace except what is granted to them or their groups (#76), so every
 * workspace-level `@Access('viewer', …)` route refuses one without knowing
 * guests exist.
 */
export const WORKSPACE_ROLES = ['guest', 'viewer', 'editor', 'admin'] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

/** Independent platform settings (#2014). A default grant is always workspace-scoped. */
export const REGISTRATION_MODES = ['open', 'approval-required', 'invitation-only'] as const;
export const WORKSPACE_CREATION_MODES = ['self-service', 'approval-required', 'admin-only'] as const;
export const DEFAULT_MEMBERSHIP_ROLES = ['viewer', 'editor', 'admin'] as const satisfies readonly WorkspaceRole[];

/** Effective platform settings for the console. A missing target cannot receive a grant. */
export interface AdminAccessPolicyResponse {
  revision: number;
  firstRun: boolean;
  passwordLogin: boolean;
  workspaceName: string | null;
  policy: {
    registration: (typeof REGISTRATION_MODES)[number];
    workspaceCreation: (typeof WORKSPACE_CREATION_MODES)[number];
    requireVerifiedEmail: boolean;
    defaultMembership: { workspaceId: string; role: (typeof DEFAULT_MEMBERSHIP_ROLES)[number] } | null;
  };
}

/** Platform and workspace applications (#2020), independent of page and project ACLs. */
export const ONBOARDING_REQUEST_KINDS = ['registration', 'workspace-creation', 'membership', 'elevation'] as const;
export type OnboardingRequestKind = (typeof ONBOARDING_REQUEST_KINDS)[number];
export const ONBOARDING_REQUEST_STATUSES = ['pending', 'approved', 'rejected', 'withdrawn', 'expired'] as const;
export type OnboardingRequestStatus = (typeof ONBOARDING_REQUEST_STATUSES)[number];

/** Current active memberships on the latest approved registration. Never a predicted grant. */
export interface RegistrationMembership {
  workspaceId: string;
  name: string;
  role: WorkspaceRole;
}

/** Personal history or one authorized review queue. Free text stays on these authenticated views. */
export interface RequestInboxResponse {
  items: RequestInboxItem[];
}
export interface RequestInboxItem {
  currentMemberships?: RegistrationMembership[];
  id: string;
  kind: OnboardingRequestKind;
  workspaceId: string | null;
  workspaceName: string | null;
  requestedRole: RequestedWorkspaceRole | null;
  status: OnboardingRequestStatus;
  createdAt: string;
  expiresAt: string;
  closedAt: string | null;
  justification: string | null;
  reason: string | null;
  /** Reviewer-only identity fields. */
  applicant: string | null;
  reviewerId: string | null;
  canApprove: boolean;
  notificationId: string | null;
}

export interface RequestNotificationResponse {
  read: boolean;
}

/** Platform admission only. Workspace-local requests have a different reviewer. */
export interface PlatformRequestResponse {
  currentMemberships?: RegistrationMembership[];
  id: string;
  kind: 'registration' | 'workspace-creation';
  ownerId: string;
  workspaceName: string | null;
  createdWorkspaceId: string | null;
  closedAt?: string | null;
  emailVerified?: boolean;
  /** Registration owner only. The unread notification for the current event, if any. */
  notificationId?: string | null;
  status: OnboardingRequestStatus;
  createdAt: string;
  expiresAt: string;
  justification: string | null;
  reason: string | null;
}

/** Workspace discovery (#2022). Domain mode requires a proven workspace domain. */
export const WORKSPACE_DISCOVERY_MODES = ['private', 'verified', 'domain'] as const;
export type WorkspaceDiscoveryMode = (typeof WORKSPACE_DISCOVERY_MODES)[number];
export type RequestedWorkspaceRole = (typeof DEFAULT_MEMBERSHIP_ROLES)[number];

export interface WorkspaceDiscoverySettings {
  mode: WorkspaceDiscoveryMode;
}

export interface WorkspaceRequestResponse {
  id: string;
  requestedRole: RequestedWorkspaceRole;
  status: OnboardingRequestStatus;
  reason: string | null;
}

export interface DiscoverableWorkspace {
  workspaceId: string;
  slug: string;
  name: string;
  kind: 'membership' | 'elevation';
  roles: RequestedWorkspaceRole[];
  request: WorkspaceRequestResponse | null;
}

export interface WorkspaceDiscoveryResponse {
  workspaces: DiscoverableWorkspace[];
}

/**
 * Grained permissions a member holds beside their role (#468), stored in
 * `workspace_members.capabilities`. Closed: the API guard, the agent run and
 * the web all read {@link hasCapability}, and a value outside this list is
 * dropped on read. Like `trustedOperator`, independent of role — a viewer may
 * hold one and an editor may not — and set by hand only: SSO role sync and
 * SCIM never write it.
 */
export const MEMBER_CAPABILITIES = [
  /** Generate and regenerate an operation's QA test suite (spends the AI budget). */
  'api-test-suites.generate',
  /** Run a suite against a real server: the browser runner, its proxied steps and the run plan (#483). */
  'api-test-suites.run',
] as const;
export type MemberCapability = (typeof MEMBER_CAPABILITIES)[number];

/** The catalogue's values in a stored column, deduplicated; anything else is dropped. */
export function memberCapabilitiesOf(stored: unknown): MemberCapability[] {
  return Array.isArray(stored)
    ? MEMBER_CAPABILITIES.filter((c) => stored.includes(c))
    : [];
}

/**
 * The one predicate (#468). Workspace admins and platform admins hold every
 * capability implicitly; everyone else holds what their row lists.
 */
export function hasCapability(
  member: { role: string; capabilities: unknown } | null | undefined,
  capability: MemberCapability,
  platformAdmin = false,
): boolean {
  if (platformAdmin) return true;
  if (!member) return false;
  return member.role === 'admin' || memberCapabilitiesOf(member.capabilities).includes(capability);
}

/** Private self-assessments (#2029). These choices never enter membership or access checks. */
export const EXPERIENCE_DOMAINS = ['writing', 'development', 'git', 'ai', 'apis', 'publishing', 'collaboration'] as const;
export const EXPERIENCE_LEVELS = ['new', 'familiar', 'comfortable', 'advanced', 'expert'] as const;
export const CAPABILITY_INTERESTS = ['essential', 'interested', 'later', 'not-relevant'] as const;

export const PROFILE_TEXT_LIMITS = { responsibilities: 500, preferredMethodology: 120 } as const;

/** Check trimmed text before storage. PostgreSQL JSONB rejects NUL and unpaired surrogates. */
export function isProfileText(value: string): boolean {
  return value.length > 0 && !value.includes('\0') && !/\p{Surrogate}/u.test(value);
}

export interface PersonalPreferences {
  /** A missing capability is unanswered. */
  interests?: { capabilityId: CapabilityId; interest: (typeof CAPABILITY_INTERESTS)[number] }[];
}

export interface PersonalProfile extends PersonalPreferences {
  /** Primary goal first. */
  goals?: (CapabilityGoal | 'other')[];
  responsibilities?: string;
  experience?: { domain: (typeof EXPERIENCE_DOMAINS)[number]; level: (typeof EXPERIENCE_LEVELS)[number] }[];
  preferredMethodology?: string;
}

export interface PersonalProfileResponse {
  scope: 'person';
  profile: PersonalProfile;
}

export interface WorkspacePersonalizationResponse {
  scope: 'person-in-workspace';
  workspaceId: string;
  /** Only local choices, without the person's defaults or any shared workspace settings. */
  overrides: PersonalPreferences;
}

/** An audience never implies permission to disclose an answer to a provider. */
export const ANSWER_AUDIENCES = ['personal', 'workspace', 'platform'] as const;
export type AnswerAudience = (typeof ANSWER_AUDIENCES)[number];

export interface PersonalizationAnswer {
  /** One ranked goals selection, one text field, or one experience domain or capability. */
  key: string;
  value: string | string[];
}

export interface PersonalizationAnswersResponse {
  scope: 'person' | 'person-in-workspace';
  workspaceId?: string;
  /** Changes on every replacement, consent decision or erasure. */
  revision: string | null;
  answers: (PersonalizationAnswer & {
    audience: AnswerAudience;
    /** False until the owner explicitly accepts or declines sharing. */
    decided: boolean;
    targetWorkspaceId?: string;
    providerAllowed: boolean;
  })[];
}

/** Only values permitted for the requested use. No other consent metadata. */
export interface ReusableAnswersResponse {
  scope: 'person' | 'person-in-workspace';
  workspaceId?: string;
  destination: 'workspace' | 'platform' | 'provider';
  targetWorkspaceId?: string;
  answers: PersonalizationAnswer[];
}

export interface WorkspaceMembership {
  workspaceId: string;
  role: WorkspaceRole;
  /** Gate for POST /v1/graph/query / knowledge.query_graph (plan.md section 9). */
  trustedOperator: boolean;
  /** Granted by hand, beside the role (#468). Admins hold every one without it being listed. */
  capabilities: MemberCapability[];
  /** Who manages the row (#75): a person by hand, or an identity provider. */
  source: MembershipSource;
}

// ---------------------------------------------------------------------------
// Enterprise auth (#75): how a session was opened and who manages a membership.
// ---------------------------------------------------------------------------

/** `sessions.auth_method`. Every session that predates SSO is `password`. */
export const AUTH_METHODS = ['password', 'oidc', 'saml', 'ldap'] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

/**
 * `workspace_members.source`. Only `manual` rows are edited by people; the
 * others belong to JIT, group sync or SCIM, which never touch a `manual` one.
 */
export const MEMBERSHIP_SOURCES = ['manual', 'jit', 'group', 'scim'] as const;
export type MembershipSource = (typeof MEMBERSHIP_SOURCES)[number];

/** A stored value outside the vocabulary reads as its default, never as a new kind. */
export function authMethodOf(stored: string): AuthMethod {
  return (AUTH_METHODS as readonly string[]).includes(stored) ? (stored as AuthMethod) : 'password';
}
export function membershipSourceOf(stored: string): MembershipSource {
  return (MEMBERSHIP_SOURCES as readonly string[]).includes(stored) ? (stored as MembershipSource) : 'manual';
}

/**
 * `audit_logs.action`. Every value here is written by at least one code path,
 * and `audit.service.spec.ts` fails if one stops being: a filter must not offer
 * an action nothing records. Later phases of #75 add their actions with the
 * code that emits them.
 */
export const AUDIT_ACTIONS = [
  'graph.query',
  'acl.platform_policy_updated',
  'acl.onboarding_ai_updated',
  'acl.onboarding_draft_saved',
  'acl.bypass',
  'acl.update',
  'acl.request',
  'acl.request.approve',
  'acl.request.deny',
  'ai-readable.llms-full',
  'api.try',
  'feedback.export',
  'analytics.export',
  'merge-request.lint-override',
  'auth.login',
  'auth.login_failed',
  'auth.admin_link_issued',
  'auth.admin_link_redeemed',
  'auth.logout',
  'auth.session_revoked',
  'sso.provider_created',
  'sso.provider_updated',
  'sso.provider_deleted',
  'sso.jit_user_created',
  'sso.identity_linked',
  'auth.account_claimed',
  'sso.group_mapping_created',
  'sso.group_mapping_deleted',
  'role_sync.applied',
  'role_sync.blocked_last_admin',
  'sso.domain_claimed',
  'sso.domain_verified',
  'sso.domain_enforced',
  'sso.domain_updated',
  'sso.domain_removed',
  'sso.policy_updated',
  'auth.sso_bypassed',
  'scim.user_created',
  'scim.user_updated',
  'scim.user_deactivated',
  'scim.user_deleted',
  'scim.group_created',
  'scim.group_updated',
  'scim.group_deleted',
  'scim.token_created',
  'scim.token_revoked',
  'scim.settings_updated',
  'chat.search_enabled',
  'chat.search_disabled',
  'chat.listen_enabled',
  'chat.listen_disabled',
  'chat.auto_harvest_enabled',
  'chat.auto_harvest_disabled',
  /** A member's capabilities changed (#468): `params` lists what was granted and revoked. */
  'member.capabilities_changed',
  /** A workspace was deleted (#479): `params` holds what it held, so the record outlives every row it counts. */
  'workspace.deleted',
  /** A workspace was renamed (#478): `params` holds `from` and `to`. */
  'workspace.renamed',
  'workspace.discovery_updated',
  /** The editing policy changed (#958): `params` holds the columns written, null = back to inheriting. */
  'workspace.editing_policy_updated',
  /** A memory bank was created or deleted (#986): `target` is its `bank_id`, `params` what a delete removed. */
  'memory.bank_created',
  'memory.bank_deleted',
  /**
   * Every other write to a memory bank (#1168), by REST, MCP or the bank page: `target` is the bank's `bank_id`,
   * `params` the ids the request named and the operation, never memory text. Recall, reflect and the runtime's
   * per-turn retention are not audited.
   */
  'memory.bank_updated',
  'memory.retained',
  'memory.memories_deleted',
  'memory.observations_cleared',
  'memory.consolidation_requested',
  'memory.mental_model_changed',
  'memory.directive_changed',
  'memory.operation_cancelled',
  'memory.promoted',
  /**
   * Account writes by a platform admin (#1239), `target` the user. One action per kind of change, written only when
   * the value changed: `renamed` carries `from`/`to`, `created` whether an invite was mailed. Never a password.
   */
  'user.created',
  'user.renamed',
  'user.admin_granted',
  'user.admin_revoked',
  'user.disabled',
  'user.enabled',
  'user.password_set',
  /**
   * Workspace administration (#1251), written by the service that does it. `member.updated` carries a
   * `{ from, to }` pair per field that moved (role, trustedOperator, source); a no-op writes nothing.
   */
  'member.added',
  'member.updated',
  'member.removed',
  'workspace.created',
  /** `params.disabled` / `params.enabled`: the sections switched off and on by this write. */
  'workspace.features_updated',
  'workspace.purpose_updated',
  /** The workspace's voice policy (`voice_profiles`) moved: `params` is `{ from, to }`, `null` off / `'allow'` on; a no-op writes nothing. */
  'workspace.voice_profiles_updated',
  /** `params` per key that moved, `{ from, to }`; null = back to the default. */
  'publishing.settings_updated',
  /** A personal key, filed under the workspace it is pinned to (else a platform event). `params` never holds the secret. */
  'api-key.created',
  'api-key.revoked',
  // #1352: a person approved an MCP client on the consent screen; a reused refresh token or a revocation call ended a grant.
  'oauth.granted',
  'oauth.revoked',
  /** An admin downloaded the audit trail itself: `params` is the filter, `rowCount` what left. */
  'audit.exported',
  /**
   * Admin writes that already record a feed row (#1251): `ActivityService` copies an activity whose action is in
   * this list into the trail, so the call site writes one `action:` and the two cannot drift. `params` is the
   * feed's metadata (names and which fields moved, never values of a secret), `target` its subject.
   */
  'ai.settings.updated',
  'ai.provider.created',
  'ai.provider.updated',
  'ai.provider.deleted',
  'ai.agent.created',
  'ai.agent.updated',
  'ai.agent.deleted',
  'ai.agent.reset',
  'ai.agent.trigger.created',
  'ai.agent.trigger.updated',
  'ai.agent.trigger.deleted',
  'ai.agent.recipe.applied',
  'ai.plugin.created',
  'ai.plugin.updated',
  'ai.plugin.deleted',
  'ai.skill.created',
  'ai.skill.updated',
  'ai.skill.deleted',
  'ai.skill.imported',
  'ai.skill.install.confirmed',
  'ai.skill.update.confirmed',
  'ai.skill.install.disabled',
  'ai.skill.install.enabled',
  'ai.skill.script.policy',
  'ai.skill.script.entry',
  'ai.skill.script.granted',
  'ai.skill.script.revoked',
  'ai.skill.script.invocation',
  'ai.skill.install.rolled_back',
  'ai.skill.install.roles_changed',
  'ai.skill.install.removed',
  'ai.skill.install.review_requested',
  'ai.styleguide.updated',
  'ai.styleguide.deleted',
  'ai.lint-policy.updated',
  'connector.created',
  'connector.updated',
  'connector.deleted',
  'connector.link.removed',
  'workflow.created',
  'workflow.updated',
  'workflow.deleted',
  'template.created',
  'template.updated',
  'template.archived',
  'template.unarchived',
  'template.reset',
  'glossary.term.created',
  'glossary.term.updated',
  'glossary.term.deleted',
  /**
   * A member's voice profile (#1403, docs/features/89 § Consent): `voice.consent` when the opt-in row is written, with
   * the consent version it echoed; `voice.enrolled` when the worker has written the embedding, with the version the
   * row carries (a re-enroll writes it again); `voice.revoked` when it is withdrawn or deleted — `params.mode` says
   * which. Never the embedding, the vector, the sample, the file name or the consent text.
   */
  'voice.consent',
  'voice.enrolled',
  'voice.revoked',
  /**
   * A voice-matching run (#1577, docs/features/89 § Consent): one row per run
   * that compared at least one label, with counts only — `labels` compared,
   * `matched` machine rows written and `auto` rows that cleared both
   * `SPEAKER_AUTO_*` lines at the time of the run. Never an embedding, a vector,
   * a sample, a file name or a label text.
   */
  'voice.matched',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const AUDIT_ACTION_SET: ReadonlySet<string> = new Set(AUDIT_ACTIONS);
export function isAuditAction(action: string): action is AuditAction {
  return AUDIT_ACTION_SET.has(action);
}

/**
 * The audit view's coarse filter (#1251). Derived from the action, never stored: the inverse is
 * `auditActionsIn`, an `action IN (…)` list, so filtering stays in SQL. First matching rule wins.
 */
export const AUDIT_CATEGORIES = ['sign-in', 'people', 'access', 'workspace', 'ai', 'integrations', 'content', 'memory', 'data'] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

export function auditCategoryOf(action: string): AuditCategory {
  const prefix = action.slice(0, action.indexOf('.'));
  if (prefix === 'auth' || prefix === 'sso' || prefix === 'scim' || prefix === 'role_sync') return 'sign-in';
  if (prefix === 'user' || prefix === 'member' || prefix === 'api-key') return 'people';
  if (prefix === 'acl') return 'access';
  if (prefix === 'workspace' || prefix === 'publishing' || prefix === 'chat') return 'workspace';
  if (prefix === 'ai') return 'ai';
  if (prefix === 'connector') return 'integrations';
  if (prefix === 'workflow' || prefix === 'template' || prefix === 'glossary' || prefix === 'merge-request') return 'content';
  if (prefix === 'memory') return 'memory';
  // Trusted-operator graph reads, the try-it proxy and every export: data leaving through a side door.
  return 'data';
}

export function auditActionsIn(category: AuditCategory): AuditAction[] {
  return AUDIT_ACTIONS.filter((a) => auditCategoryOf(a) === category);
}

// ---------------------------------------------------------------------------
// Identity providers (#75 phase 2). Owned by a workspace; a platform admin may
// mark one `platformWide` so a single-tenant install offers it on every login.
// ---------------------------------------------------------------------------

/** `identity_providers.kind`. LDAP is offered only under AUTH_LDAP_ENABLED. */
export const IDP_KINDS = ['oidc', 'saml', 'ldap'] as const;
export type IdpKind = (typeof IDP_KINDS)[number];

/**
 * `identity_providers.preset`: which IdP's quirks apply. `yandex` is OAuth 2 +
 * userinfo rather than OIDC (no discovery document, no id_token), so its
 * endpoints are fixed and `issuer` is ignored.
 */
export const IDP_PRESETS = ['keycloak', 'entra', 'google', 'yandex', 'generic'] as const;
export type IdpPreset = (typeof IDP_PRESETS)[number];

/** Additive grants what the IdP's groups map to; authoritative also takes away what they no longer do. */
export const GROUP_SYNC_MODES = ['additive', 'authoritative'] as const;
export type GroupSyncMode = (typeof GROUP_SYNC_MODES)[number];

/**
 * One IdP group → one workspace role (#75 phases 3 and 5). On every SSO
 * sign-in the person's groups are matched against the mappings of the
 * provider they used; a SCIM group's mapping (no provider) applies as soon as
 * provisioning changes the group. The highest mapped role wins, and any
 * matching mapping with `trustedOperator` grants it. Rows a person set by hand
 * are never touched.
 */
export interface GroupMappingView {
  id: string;
  workspaceId: string;
  /** Null for a SCIM group's mapping. */
  providerId: string | null;
  /** The provider's name, for the table; null if it has since been removed, or for a SCIM mapping. */
  providerName: string | null;
  /** The value as it arrives in the provider's groups claim, or the SCIM group's id. */
  externalGroup: string;
  /** A SCIM mapping's group name; null if the client has since deleted the group, or for a provider mapping. */
  scimGroupName: string | null;
  role: WorkspaceRole;
  trustedOperator: boolean;
  createdAt: string;
}

// GET /v1/workspaces/:id/group-mappings
export interface ListGroupMappingsResponse {
  mappings: GroupMappingView[];
  /** Providers a mapping may name: the workspace's own and every platform-wide one. Empty while SSO is off. */
  providers: { id: string; name: string; groupSyncMode: GroupSyncMode; groupsClaim: string | null }[];
  /** Groups the workspace's SCIM client has pushed. Empty while SCIM is off. */
  scimGroups: { id: string; displayName: string; memberCount: number }[];
  /** Which kinds of mapping the instance offers: AUTH_SSO_ENABLED and AUTH_SCIM_ENABLED (both under AUTH_MODE=api-key). */
  enabled: { sso: boolean; scim: boolean };
}

// ---------------------------------------------------------------------------
// SCIM 2.0 provisioning (#75 phase 5). A workspace's IdP creates, updates and
// deactivates its people over /v1/scim/v2 with a `kscim_` bearer token. The
// token is a credential for that workspace's provisioning only — never a
// principal, so it opens no other route.
// ---------------------------------------------------------------------------

/**
 * `workspace_settings.scim_default_role`: what a provisioned user is given
 * when no mapped SCIM group says more. `none` grants nothing without a group.
 */
export const SCIM_DEFAULT_ROLES = ['none', ...WORKSPACE_ROLES] as const;
export type ScimDefaultRole = (typeof SCIM_DEFAULT_ROLES)[number];

/** A SCIM token as its workspace's admins see it. Never the secret. */
export interface ScimTokenView {
  id: string;
  name: string;
  /** `kscim_` and the next 8 characters: enough to recognise it in the IdP's settings. */
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}

// GET/PUT /v1/workspaces/:id/scim
export interface ScimSettingsView {
  workspaceId: string;
  /** The SCIM base URL to paste into the IdP: `${API_PUBLIC_URL}/v1/scim/v2`. */
  baseUrl: string;
  /** Stored null reads as `viewer`. */
  defaultRole: ScimDefaultRole;
  tokens: ScimTokenView[];
  /** Users and groups the client has provisioned into this workspace. */
  users: number;
  activeUsers: number;
  groups: number;
}

// POST /v1/workspaces/:id/scim-tokens
export interface ScimTokenCreated {
  token: ScimTokenView;
  /** The bearer token itself, shown once. Only its SHA-256 is stored. */
  secret: string;
}

// ---------------------------------------------------------------------------
// Enforced SSO (#75 phase 4): a workspace policy, and email domains a
// workspace has proven it owns.
// ---------------------------------------------------------------------------

/**
 * The `workspace_settings` auth columns as an admin set them. `null` inherits:
 * an empty row is no enforcement, keys allowed, no admin password exception,
 * and the instance session lifetime.
 */
export interface WorkspaceAuthPolicySettings {
  /** Sessions must come from one of this workspace's (or a platform-wide) providers. */
  ssoEnforced: boolean | null;
  /** Under enforced SSO, `kn_` keys still open the workspace. Null is yes. */
  allowApiKeys: boolean | null;
  /** Platform admins may still use a password on this workspace's enforced domains. Null is no. */
  allowPasswordForAdmins: boolean | null;
  /** A session older than this must sign in again to reach the workspace. Null is no cap. */
  sessionMaxAgeHours: number | null;
}

/** What the API enforces after the instance ceilings. */
export interface WorkspaceAuthPolicyApplied {
  ssoEnforced: boolean;
  allowApiKeys: boolean;
  allowPasswordForAdmins: boolean;
  /** Null when no cap applies — none asked, or one no shorter than AUTH_SESSION_TTL_HOURS. */
  sessionMaxAgeHours: number | null;
}

// GET/PUT /v1/workspaces/:id/auth-policy
export interface WorkspaceAuthPolicyView {
  workspaceId: string;
  asked: WorkspaceAuthPolicySettings;
  applied: WorkspaceAuthPolicyApplied;
  /** The instance values that clamp `asked`: AUTH_SSO_ENABLED (with AUTH_MODE=api-key) and AUTH_SESSION_TTL_HOURS. */
  ceilings: { ssoEnabled: boolean; sessionTtlHours: number };
  /** Enabled providers whose sessions satisfy enforcement. */
  providers: { id: string; name: string }[];
  updatedAt: string | null;
}

/** `PUT /v1/workspaces/:id/auth-policy` refuses to save a policy its own caller would fail. */
export type AuthPolicyFailure = 'password-session' | 'foreign-provider' | 'api-key' | 'session-too-old';

/** An email domain a workspace claims. Only a verified one may be enforced. */
export interface SsoDomainView {
  /** Lower-case punycode. */
  domain: string;
  workspaceId: string;
  /** The provider people on this domain are sent to; null = any of the workspace's. */
  providerId: string | null;
  providerName: string | null;
  /** The DNS name to publish the TXT record at: `_knowledge-challenge.<domain>`. */
  recordName: string;
  /** The TXT record's value. */
  verificationToken: string;
  verifiedAt: string | null;
  /** Password sign-in, signup and reset are refused for addresses on this domain. */
  enforced: boolean;
  createdAt: string;
  /** Until when the API keeps rechecking DNS by itself; null once verified. */
  recheckUntil: string | null;
}

// GET /v1/workspaces/:id/sso-domains
export interface ListSsoDomainsResponse {
  domains: SsoDomainView[];
  /** Providers a domain may send people to: the workspace's own and every platform-wide one. */
  providers: { id: string; name: string }[];
  /** The caller is a platform admin and may mark a domain verified without DNS. */
  canVerifyManually: boolean;
}

// POST /v1/workspaces/:id/sso-domains/:domain/verify
export interface VerifySsoDomainResponse {
  domain: SsoDomainView;
  /** Why DNS did not prove it, when it did not: `no-record`, `mismatch`, `lookup-failed`. */
  error: 'no-record' | 'mismatch' | 'lookup-failed' | null;
}

/** The non-secret half of an OIDC provider (`identity_providers.config`). */
export interface OidcProviderConfig {
  /** The issuer identifier; discovery is `<issuer>/.well-known/openid-configuration`. */
  issuer: string;
  clientId: string;
  /** `openid` is always requested; these are added to it. */
  scopes: string[];
}

/**
 * The non-secret half of a SAML provider (#75 phase 6). The groups attribute
 * is the provider's `groupsClaim`, shared with OIDC; the SP key pair is made
 * on create and only its certificate leaves the API, inside the metadata.
 */
export interface SamlProviderConfig {
  /** The IdP's entity ID: the assertion's `Issuer` must equal it. */
  idpEntityId: string;
  /** Where the browser is sent with the AuthnRequest (HTTP-Redirect binding). */
  ssoUrl: string;
  /** PEM certificate(s) the IdP signs with; two during a rollover. */
  idpCert: string;
  /** Accept a response no AuthnRequest of ours asked for (a tile in the IdP's app portal). */
  allowIdpInitiated: boolean;
  /** Attribute holding the address; null tries the usual names, then an email-format NameID. */
  emailAttribute: string | null;
  /** Attribute holding the display name; null tries the usual names. */
  nameAttribute: string | null;
}

/**
 * The search an LDAP sign-in runs when the provider names none: a person
 * whose uid, mail, sAMAccountName or userPrincipalName is what they typed.
 * `{username}` is replaced by the typed value, escaped per RFC 4515.
 */
export const LDAP_DEFAULT_USER_FILTER =
  '(&(objectClass=person)(|(uid={username})(mail={username})(sAMAccountName={username})(userPrincipalName={username})))';

/**
 * The non-secret half of an LDAP / Active Directory provider (#75 phase 7).
 * The service account's password is the provider's secret (write-only, like
 * an OIDC client secret); the groups attribute is its `groupsClaim`, which
 * defaults to `memberOf`.
 */
export interface LdapProviderConfig {
  /** `ldaps://host[:port]`, or `ldap://` with `startTls`. */
  url: string;
  /** Upgrade an `ldap://` connection with StartTLS before anything is sent. */
  startTls: boolean;
  /** The service account that searches for the person; null searches anonymously. */
  bindDn: string | null;
  /** Where the search starts, e.g. `ou=people,dc=corp,dc=example`. */
  baseDn: string;
  /** Null uses LDAP_DEFAULT_USER_FILTER. Must contain `{username}`. */
  userFilter: string | null;
  /** Attribute holding the address; null is `mail`. */
  emailAttribute: string | null;
  /** Attribute holding the display name; null tries displayName, then cn. */
  nameAttribute: string | null;
}

export interface SamlProviderView extends SamlProviderConfig {
  /** Our entity ID, which is also the URL the SP metadata is served at. */
  entityId: string;
}

export interface IdentityProviderView {
  id: string;
  workspaceId: string;
  kind: IdpKind;
  preset: IdpPreset;
  name: string;
  enabled: boolean;
  showOnLogin: boolean;
  platformWide: boolean;
  /** OIDC settings; empty strings for a SAML provider. */
  config: OidcProviderConfig;
  /** SAML settings and our SP endpoints; null for OIDC. */
  saml: SamlProviderView | null;
  /** LDAP settings; null for the other kinds. */
  ldap: LdapProviderConfig | null;
  /** A client secret is stored. The secret itself never leaves the API. */
  hasSecret: boolean;
  jitEnabled: boolean;
  defaultRole: WorkspaceRole | null;
  /** Email domains this provider may assert. Linking and JIT both need the address to be in one. */
  allowedDomains: string[];
  /**
   * Domains on that list that do not match yet: this workspace has not proven
   * them in DNS (Security → Domains). Empty for a platform-wide provider.
   */
  unverifiedDomains: string[];
  groupsClaim: string | null;
  groupSyncMode: GroupSyncMode;
  sessionTtlHours: number | null;
  /** What to register at the IdP: the OIDC redirect URI, or the SAML ACS URL. Empty for LDAP. */
  redirectUri: string;
  /** OIDC back-channel logout URI to register at the IdP; null for kinds and presets without one. */
  backchannelLogoutUri: string | null;
  createdAt: string;
  updatedAt: string;
}

// GET /v1/workspaces/:id/identity-providers
export interface ListIdentityProvidersResponse {
  providers: IdentityProviderView[];
  /** SETTINGS_ENCRYPTION_KEY is set: a client secret can be saved. */
  secretsWritable: boolean;
  /** The kinds a new provider may have on this instance (LDAP only under AUTH_LDAP_ENABLED). */
  kinds: IdpKind[];
}

// POST /v1/workspaces/:id/identity-providers/:providerId/test
export interface TestIdentityProviderResponse {
  ok: boolean;
  /** The issuer the discovery document names, when it was reached. */
  issuer: string | null;
  authorizationEndpoint: string | null;
  error: string | null;
}

/** A provider as the login page shows it: enough for a button, nothing more. */
export interface SsoLoginProvider {
  id: string;
  name: string;
  kind: IdpKind;
  preset: IdpPreset;
}

// GET /v1/auth/sso/providers?workspaceId=
export interface SsoProvidersResponse {
  /**
   * SSO is on for this instance (#645). False answers 200 with no providers
   * rather than the other SSO routes' 404, so the login page's one probe does
   * not log an error on every visit; it then shows the plain password form.
   */
  enabled: boolean;
  /** Platform-wide buttons, plus the requested workspace for a live member session. */
  providers: SsoLoginProvider[];
  /** AUTH_PASSWORD_LOGIN_ENABLED: the password form is offered at all. */
  passwordLogin: boolean;
  /** Direct password signup is open at the instance level. Discovery also checks the domain. */
  signupEnabled: boolean;
  registrationRequestEnabled?: boolean;
  /** An unverified session needs to confirm its address before accessing protected routes. */
  emailVerificationRequired: boolean;
}

// POST /v1/auth/sso/discover
export interface SsoDiscoverResponse {
  /** `sso` when a provider asserts this address's domain. Never says whether an account exists. */
  method: 'password' | 'sso';
  /**
   * The domain is verified and enforced (#75 phase 4): a password is refused
   * for it, break-glass aside. Says nothing about whether an account exists.
   */
  enforced: boolean;
  providers: SsoLoginProvider[];
  /** A password may still be used for this address (the ceiling, or a break-glass entry). */
  passwordAllowed: boolean;
  /** Direct password signup is open for this domain. Never says whether an account exists. */
  signupEnabled: boolean;
  registrationRequestEnabled?: boolean;
  /** The same verification gate as on the initial login options. */
  emailVerificationRequired: boolean;
}

// POST /v1/auth/sso/exchange
export interface SsoExchangeResponse extends AuthSessionResponse {
  /** The web path the sign-in started from. */
  returnTo: string;
}

/**
 * Why an SSO callback sent the browser back to `/login?error=`. The reason in
 * detail goes to the audit trail; the browser gets one of these.
 */
export const SSO_LOGIN_ERRORS = [
  'invalid-state',
  'provider-error',
  'id-token-invalid',
  'email-missing',
  'email-not-verified',
  'domain-not-allowed',
  'jit-disabled',
  'account-disabled',
  /** The address belongs to a platform admin, whom SSO never links by address (GHSA-xj6f-x636-xrx8). */
  'admin-link-refused',
  /** The fragment code was unknown, expired or already spent (POST /v1/auth/sso/exchange). */
  'exchange-invalid',
  'failed',
] as const;
export type SsoLoginError = (typeof SSO_LOGIN_ERRORS)[number];

/** One login session, as its owner (or a platform admin) sees it. Never the token. */
export interface SessionView {
  id: string;
  authMethod: AuthMethod;
  /** identity_providers.id for an SSO login. */
  providerId: string | null;
  /** That provider's login-button name, while the provider still exists (#292). */
  providerName: string | null;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  /** Null until the session is first used after sign-in. */
  lastSeenAt: string | null;
  expiresAt: string;
  /** The session this request came in on. */
  current: boolean;
}

// GET /v1/me/sessions, GET /v1/users/:id/sessions
export interface ListSessionsResponse {
  sessions: SessionView[];
}

// POST /v1/users/:id/revoke-sessions
export interface RevokeSessionsResponse {
  revoked: number;
}

// GET /v1/me
/**
 * Where to fetch a picture, or null when there is none and the face is drawn
 * from initials (people) or a monogram (projects) instead.
 *
 * Always a bare `/v1/...` path, never an absolute URL: one value has to work
 * through the dev proxy, in production, and during SSR. The browser turns it
 * into something an `<img>` can load with `resolveAssetUrl()`, which adds the
 * host and the `?token=` — an `<img>` cannot send an Authorization header. A
 * `?v=` stamp rides along, because replacing a picture reuses its key and would
 * otherwise be invisible to everyone who had already loaded the old one.
 */
export type AvatarUrl = string | null;

export interface MeResponse {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl: AvatarUrl;
  /** 'dev' = AUTH_MODE=none (full access); 'api-key' = Bearer API key; 'session' = login session token. */
  mode: 'dev' | 'api-key' | 'session';
  /** Platform admin (users.is_admin): full access to every workspace + user management. */
  isAdmin: boolean;
  /** UI + API language (docs/features/18). 'en' for the dev principal, which has no users row. */
  locale: Locale;
  /** How the current session was opened (#75); null for an API key or the dev principal. */
  authMethod: AuthMethod | null;
  /** The address is proven (docs/features/41). Always true for the dev principal. */
  emailVerified: boolean;
  /** Unverified sessions are limited to verification, profile and sign-out routes. */
  emailVerificationRequired: boolean;
  /** POST /v1/workspaces permits direct creation for this caller under current policy and key scope. */
  canCreateWorkspace: boolean;
  canRequestWorkspace?: boolean;
  /**
   * Notes are available to this caller **now** — `NOTES_ENABLED` (the server
   * ceiling) AND their own switch (`PATCH /v1/me/notes`). False means every
   * `/v1/notes` route answers 404 and no notes tool is offered, so a client
   * must not show an entry point it would be refused at.
   *
   * The API always answers it; it is optional only because the typed client
   * (`@knowledge/api-client/schema.d.ts`) is regenerated at release, and a
   * feature PR does not carry that artifact. A client must read an absent value
   * as false — never as "the question was not asked".
   */
  notesEnabled?: boolean;
  /** Empty in dev mode (the dev principal is admin+operator everywhere). */
  memberships: WorkspaceMembership[];
}


export interface GraphQueryResponse {
  rows: Record<string, unknown>[];
  rowCount: number;
  /** True when the row cap cut the result off. */
  truncated: boolean;
  durationMs: number;
}

export interface AuditLogEntry {
  id: string;
  /** Null for a platform event — a sign-in belongs to no workspace (#75). */
  workspaceId: string | null;
  /** users.id, or a synthetic actor ("dev", "mcp-operator", "anonymous"). */
  actor: string;
  /** An {@link AuditAction}; typed as string because old rows may hold a retired one. */
  action: string;
  /** Client address of the request behind it, when there was one. */
  ip: string | null;
  /** Who or what it was done to — a user id, a provider id. */
  target: string | null;
  params: Record<string, unknown>;
  rowCount: number | null;
  durationMs: number | null;
  ok: boolean;
  error: string | null;
  createdAt: string;
}

// GET /v1/audit-logs?workspaceId=&action=&category=&actor=&target=&from=&to=&ok=&cursor=
// (the same filter exports at /v1/audit-logs/export, and /v1/admin/audit-logs[/export] for the platform)
export interface ListAuditLogsResponse {
  workspaceId: string;
  entries: AuditLogEntry[];
  /** Pass as `cursor` for the next (older) page; null on the last one. */
  nextCursor: string | null;
}

// GET /v1/admin/audit-logs?action=&cursor= (platform admin; includes platform events)
export interface ListPlatformAuditLogsResponse {
  entries: AuditLogEntry[];
  nextCursor: string | null;
}

/** A fact as asserted at a point in the revision DAG (Phase 5 historical queries). */
export interface HistoricalFact {
  type: string;
  targetKey: string;
  entityType: string;
  name: string;
  extractor: FactExtractor | string;
  confidence: number;
  /** Revision that asserted the fact; null for un-anchored document-level facts. */
  assertedByRevisionId: string | null;
}

// GET /v1/documents/:id/facts?at=<revisionId>
export interface FactsAtResponse {
  documentId: string;
  atRevisionId: string;
  /**
   * The ancestor revision whose revision-scoped fact set is the effective
   * snapshot at `at` (null when no ancestor asserted revision-scoped facts).
   */
  effectiveRevisionId: string | null;
  facts: HistoricalFact[];
}

export interface FactTimelineEntry {
  type: string;
  targetKey: string;
  extractor: FactExtractor | string;
  /**
   * `removed`: a later revision stopped asserting it. `retracted` (#81): a
   * person withdrew it, or a re-extraction of the same revision dropped it —
   * the page did not change, the belief did.
   */
  status: 'active' | 'removed' | 'retracted';
  introducedInRevisionId: string | null;
  introducedAt: string | null;
  /** First later revision that asserted facts without this one (removed-facts audit). */
  removedInRevisionId: string | null;
  removedAt: string | null;
  /** When the fact was retracted (#81); null unless `status` is `retracted`. */
  retractedAt: string | null;
  /** `user:<id>` or `extractor`; null unless `status` is `retracted`. */
  retractedBy: string | null;
}

// GET /v1/documents/:id/facts/timeline?branch=
export interface FactTimelineResponse {
  documentId: string;
  branch: string;
  entries: FactTimelineEntry[];
}

// GET /v1/ingestion/jobs/:id
export interface IngestionJobInfo {
  jobId: string;
  workspaceId: string;
  revisionId: string;
  type: string;
  status: IngestionJobStatus | string;
  attempts: number;
  error: unknown;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

// GET /v1/ingestion/stale?workspaceId=
export interface StaleReportResponse {
  workspaceId: string;
  /** Current embedding signature (provider:model:dim); heads indexed under a different one are drifted. */
  embeddingSignature: string;
  driftedHeads: Array<{
    documentId: string;
    revisionId: string;
    title: string;
    embeddingModel: string | null;
    indexedAt: string | null;
  }>;
  stuckIndexing: Array<{ jobId: string; revisionId: string; startedAt: string | null }>;
  failedJobs: Array<{ jobId: string; revisionId: string; attempts: number; error: unknown }>;
}

export interface ReindexResponse {
  workspaceId: string;
  enqueued: number;
  jobIds: string[];
}

// ---------------------------------------------------------------------------
// Product features (docs/features): categorization, nesting, full content,
// Phase 5 api-key auth) + users & access-control management.
// ---------------------------------------------------------------------------



/**
 * The browser's `ks_` session cookie (#650). The API sets it HttpOnly on every
 * sign-in and clears it on logout; no script reads or writes it.
 */
export const SESSION_COOKIE = 'kn_token';

/**
 * The header that proves a cookie-authenticated write came from the app
 * (#650): a cross-site form cannot set it. The web sends it on every call.
 */
export const CSRF_HEADER = { 'X-Requested-With': 'knowledge' } as const;

/**
 * Returned by signup and login. The session itself is the HttpOnly
 * `kn_token` cookie set on the same response (#650); the body never carries it.
 */
export interface AuthSessionResponse {
  /** Present while the caller has only an applicant session. */
  registrationRequestId?: string;
  expiresAt: string;
  me: MeResponse;
}

/** POST /v1/auth/admin-setup/inspect. Only a usable link discloses its target. */
export type AdminSetupPreview =
  | { state: 'ready'; email: string; mode: 'setup' | 'recovery'; expiresAt: string }
  | { state: 'expired' | 'used' | 'invalid' };

// POST /v1/auth/logout
export interface LogoutResponse {
  ok: boolean;
}

// POST /v1/auth/session-cookie (#650 migration): `ok` false when the bearer was not a live session.
export interface SessionCookieResponse {
  ok: boolean;
}

/**
 * POST /v1/auth/url-ticket (#102): a single-use `kt_` credential for a URL
 * that cannot carry a header (EventSource). Put it in `?token=`; it is
 * redeemed on first use and expires at `expiresAt` either way.
 */
export interface UrlTicketResponse {
  ticket: string;
  expiresAt: string;
}

export interface ForgotPasswordResponse {
  /** Always true — the endpoint never reveals whether the email exists. */
  ok: boolean;
  /** Reset token echoed back outside production only, so a dev flow needs no inbox. */
  debugToken?: string;
}

/** POST /v1/auth/verify-email (docs/features/41). */
export interface VerifyEmailResponse {
  ok: boolean;
}

/** POST /v1/auth/resend-verification. `alreadyVerified` = nothing was sent. */
export interface ResendVerificationResponse {
  ok: boolean;
  alreadyVerified: boolean;
  /** Verification token echoed back outside production only. */
  debugToken?: string;
}

export interface ResetPasswordResponse {
  ok: boolean;
}


// ---------------------------------------------------------------------------
// Users management (platform admin)
// ---------------------------------------------------------------------------

export interface UserSummary {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl: AvatarUrl;
  isAdmin: boolean;
  /** Disabled users cannot authenticate (sessions and API keys stop working). */
  disabled: boolean;
  hasPassword: boolean;
  /** users.email_verified_at is set (docs/features/41). */
  emailVerified: boolean;
  hasApiKey: boolean;
  createdAt: string;
  /** The newest session's `created_at` (#1239), derived, never stored. Null: never signed in with a session. */
  lastSignInAt: string | null;
  /** Live workspaces only: a deleted one's memberships are left out. */
  memberships: (WorkspaceMembership & { workspaceName: string })[];
}

// GET /v1/users
export interface ListUsersResponse {
  users: UserSummary[];
  /** Only this enabled platform administrator can sign in. Rechecked on write. */
  lastAdminId: string | null;
}

// ---------------------------------------------------------------------------
// Profiles — one workspace member as a work record (identity, what is open on
// them, what they have touched). Workspace-scoped because activity_log is: a
// profile answers "who is this, here", never "who is this, everywhere".
// ---------------------------------------------------------------------------

/** A page this person has written on, newest touch first. */
export interface ProfilePage {
  documentId: string;
  title: string;
  category: string;
  projectId: string;
  /** Head-revision status, for the lifecycle dot. */
  status: RevisionStatus | null;
  /** True when this person created the document, not merely revised it. */
  authored: boolean;
  revisions: number;
  lastTouchedAt: string;
}

/** Work still owed, in the product's own terms. */
export interface ProfileOpenWork {
  /** Merge requests they opened that are still open. */
  authoredMergeRequests: number;
  /** Open merge requests where they are a reviewer and have not approved. */
  awaitingTheirReview: number;
  /** Unresolved, resolvable threads they have commented in. */
  unresolvedThreads: number;
}

// GET /v1/profiles/:userId?workspaceId=
export interface UserProfileResponse {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl: AvatarUrl;
  /** Platform admin (users.is_admin). Null unless the reader is the subject or a platform admin (#1091). */
  isAdmin: boolean | null;
  disabled: boolean;
  /** users.created_at — when the account was made, not when they joined here. */
  createdAt: string;
  /** Null when the subject is not a member of this workspace (a platform admin looking in). */
  role: WorkspaceRole | null;
  trustedOperator: boolean;
  /** workspace_members.created_at — when they joined THIS workspace. */
  memberSince: string | null;
  /** True when this profile is the caller's own. */
  isSelf: boolean;
  /** Null unless the reader is the subject or a platform admin (#1091). */
  hasPassword: boolean | null;
  /** Null unless the reader is the subject or a platform admin (#1091). */
  hasApiKey: boolean | null;
  pages: ProfilePage[];
  /** Distinct documents they have revised in this workspace (pages[] is capped). */
  pageCount: number;
  openWork: ProfileOpenWork;
}

// POST /v1/me/api-key — rotate the caller's key; the plaintext is shown once.
export interface RotateApiKeyResponse {
  /** `kn_…`. Never retrievable again — only its SHA-256 is stored. */
  apiKey: string;
  rotatedAt: string;
}

// ---------------------------------------------------------------------------
// API keys (docs/features/33) — many named keys per person, each optionally
// narrowed. A key can only ever do less than the person who minted it: the
// narrowing is applied on top of their workspace role, never instead of it.
// ---------------------------------------------------------------------------

/**
 * `read` caps every workspace at the viewer role; `write` leaves the owner's
 * own role in force. `capture` (issue #73) reads like `read` and may also
 * propose — the agent-memory tools and routes, which only ever open a merge
 * request — but never write, merge, approve or sync. Narrowest first. Closed:
 * the guard, the form and the MCP tool filter all read this one list.
 */
export const API_KEY_SCOPES = ['read', 'capture', 'write'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/**
 * The scope a stored `api_keys.scope` grants. Anything this release does not
 * know reads as `read` — the narrowest — so a value from a newer release, or
 * a typo in a hand-edited row, can never widen a key.
 */
export function apiKeyScopeOf(stored: string): ApiKeyScope {
  return (API_KEY_SCOPES as readonly string[]).includes(stored) ? (stored as ApiKeyScope) : 'read';
}

/** How many projects a `capture` key may be pinned to. */
export const API_KEY_MAX_PROJECTS = 20;

/** How long a Connect wizard setup key lives (#1371): long enough to run the installer, short enough to be worth nothing in a shell history. */
export const INSTALL_KEY_TTL_MINUTES = 60;

export interface ApiKeyInfo {
  id: string;
  name: string;
  /** The first characters of the key (`kn_1a2b3c4d`), enough to recognise it in a config file. */
  prefix: string;
  scope: ApiKeyScope;
  /** Pinned to one workspace, or null for every workspace the owner belongs to. */
  workspaceId: string | null;
  /**
   * A `capture` key pinned to these projects: it may propose into them and no
   * other (issue #73). Null for every project. Reads are not narrowed by it.
   */
  projectIds: string[] | null;
  /**
   * The MCP toolsets the key is limited to (#945), `core` always among them;
   * null for standard toolsets. Session history always requires explicit selection. A key with a list is MCP-only: refused on REST,
   * the git remote and the plain-markdown URLs.
   */
  toolsets: McpToolset[] | null;
  /**
   * An OAuth grant a client got through the consent screen (#1352), not a key
   * pasted into a config: `name` is the client's, `prefix` means nothing.
   * Revoked the same way.
   */
  oauth: boolean;
  /**
   * A setup key the Connect wizard minted for a browser sign-in (#1371): it
   * fetches the skill and capture-kit installers for an hour and is refused
   * everywhere else, MCP calls included. Never a client's connection.
   */
  install: boolean;
  expiresAt: string | null;
  /** Coarse — refreshed at most once a minute, so it answers "is this still in use", not "when exactly". */
  lastUsedAt: string | null;
  createdAt: string;
}

// OAuth for MCP clients (#1352, docs/features/33). The consent screen reads a
// pending authorize request and answers it; the browser then follows `redirect`
// back to the client.
/** How long a grant lasts when the consent screen is not told otherwise. */
export const OAUTH_GRANT_DEFAULT_DAYS = 90;

// GET /v1/oauth/requests/:id
export interface OAuthRequestView {
  client: {
    /** What the client calls itself. Only a `cimd` client's name is vouched for, by `domain` hosting its metadata. */
    name: string;
    kind: 'dcr' | 'cimd';
    domain: string | null;
  };
  /** Where the browser goes after the answer: a host, or a native app's scheme. */
  redirectTo: string;
  expiresAt: string;
}

// POST /v1/oauth/requests/:id/approve and /deny
export interface OAuthDecisionResponse {
  redirect: string;
}

// GET /v1/me/api-keys
export interface ListApiKeysResponse {
  keys: ApiKeyInfo[];
}

// POST /v1/me/api-keys — the plaintext is in this response and nowhere else, ever.
export interface CreateApiKeyResponse {
  key: ApiKeyInfo;
  /** `kn_…`. Only its SHA-256 is stored. */
  apiKey: string;
}

// ---------------------------------------------------------------------------
// MCP over HTTP (docs/features/33) — what a client needs to connect.
// ---------------------------------------------------------------------------

export interface McpToolSummary {
  name: string;
  description: string;
  /** The one toolset of `MCP_TOOLSETS` the tool is filed in (#945). */
  toolset: McpToolset;
  /** Mirrors the tool's MCP `readOnlyHint`: false means it can change the knowledge base. */
  readOnly: boolean;
}

/** Direct bank access, before any individual bank's ACL. Capture adds retain, write adds forget. */
export interface McpMemoryAccess {
  workspaceId: string | null;
  scope: ApiKeyScope | null;
  mcpOnly: boolean;
  access: ApiKeyScope | null;
  reason: McpToolsetOffReason | null;
  /** Automatic hooks require REST retain. A reminder uses only MCP. */
  auto: boolean;
}

// GET /v1/mcp/connection
export interface McpConnectionInfo {
  /** Streamable HTTP endpoint, absolute — this is what goes into a client's config. */
  url: string;
  /** The server key used in every generated config snippet. */
  serverName: string;
  /** 'none' means the server accepts any caller as the dev principal and no key is needed. */
  authMode: 'none' | 'api-key';
  /** The server signs clients in with OAuth (#1352, MCP_OAUTH_ENABLED): a client that can skips the key. */
  oauth: boolean;
  version: string;
  /** Absent on older servers. */
  memory?: McpMemoryAccess;
  /** Tools the calling credential would be offered. */
  tools: McpToolSummary[];
  /** The toolsets it is not offered at all, each with why (#945). */
  notOffered: { toolset: McpToolset; reason: McpToolsetOffReason }[];
  /** What a skill generated for this credential now would carry (#1349). */
  skill: McpSkillStamp;
}

/**
 * A skill's content stamp (#1349): a short hash of what the server renders for
 * one caller, leaving the server version out. An installed skill carries the
 * stamp it was rendered with; `knowledge_whoami` and the connection page carry
 * the current one, so a difference means the installed files are stale.
 */
export interface McpSkillStamp {
  stamp: string;
  /** `CAPTURE_KIT_VERSION`: an installed kit's hook names its version in its header. */
  kitVersion: number;
}

/**
 * Where a client keeps its skills: the directories the skill stack installs
 * into (#945), named by a key so a URL never carries a path.
 */
export const SKILL_DIRS = { claude: '~/.claude/skills', agents: '~/.agents/skills' } as const;
export type SkillDirKey = keyof typeof SKILL_DIRS;
export const SKILL_DIR_KEYS = Object.keys(SKILL_DIRS) as SkillDirKey[];

// GET /v1/mcp/skills — the skill as a stack: a core skill and one per offered toolset that has a playbook.
export interface SkillStackResponse {
  /** Bumped when the stack's layout changes; an installed skill names it. */
  version: number;
  /** The skills directory the paths are relative to. */
  dir: string;
  files: { path: string; content: string; toolset: McpToolset }[];
}

/**
 * Why a whole toolset is missing from an offer: its section is off in every
 * workspace the caller reaches, the key's own toolset list leaves it out, or
 * the person's settings withhold it (`notes`, #1410). Memory also requires
 * verified workspace access and, outside development, a pinned credential.
 * A key's scope hides single write tools, never a whole toolset.
 */
export type McpToolsetOffReason = 'section-off' | 'key-toolsets' | 'person-off' | 'workspace-required' | 'workspace-access' | 'unknown';



// ---------------------------------------------------------------------------
// Access control management (workspace members)
// ---------------------------------------------------------------------------

export interface WorkspaceSummary {
  /** Stable member URL segment. */
  slug: string;
  workspaceId: string;
  name: string;
  createdAt: string;
  memberCount: number;
  /** Caller's role in this workspace (null for platform admins listing foreign workspaces). */
  myRole: WorkspaceRole | null;
}

// GET /v1/workspaces
export interface ListWorkspacesResponse {
  workspaces: WorkspaceSummary[];
}

export interface CreateWorkspaceResponse {
  /** Stable member URL segment. */
  slug: string;
  workspaceId: string;
  name: string;
}

// PATCH /v1/workspaces/:id
export interface UpdateWorkspaceResponse {
  workspaceId: string;
  name: string;
}

/**
 * What deleting a workspace destroys (#479), counted rather than estimated —
 * the same argument `ProjectCascadeCounts` makes for a project.
 */
export interface WorkspaceDeletionCounts {
  projects: number;
  documents: number;
  revisions: number;
  /** Each revision stores its source and a normalized JSON; every attachment is one more. */
  storedFiles: number;
  connectors: number;
  chatBindings: number;
  apiKeys: number;
  publishedSites: number;
}

// GET /v1/workspaces/:id/deletion-preview
export interface WorkspaceDeletionPreviewResponse {
  workspaceId: string;
  name: string;
  counts: WorkspaceDeletionCounts;
}

// DELETE /v1/workspaces/:id — the workspace is gone at once; its contents go on the teardown sweeper's next tick.
export interface DeleteWorkspaceResponse {
  workspaceId: string;
  deletedAt: string;
  counts: WorkspaceDeletionCounts;
}

// ---------------------------------------------------------------------------
// Projects — the organizational layer between a workspace and its documents.
// Projects carry no ACLs of their own: access is resolved at the workspace.
// ---------------------------------------------------------------------------

export interface ProjectSummary {
  /** Stable member URL segment. */
  slug: string;
  projectId: string;
  workspaceId: string;
  name: string;
  description: string | null;
  /** An uploaded picture. Null when the project uses an emoji, or neither. */
  avatarUrl: AvatarUrl;
  /**
   * A chosen emoji, drawn on `avatarColor`. Null when the project has a picture
   * or neither — the three states are exclusive, and the API clears whichever
   * one the write did not set.
   *
   * Worth offering beside an upload because a project tile is 20px in the
   * sidebar, where an emoji stays legible and a scaled-down photograph does not.
   */
  avatarEmoji: string | null;
  /** Backs the emoji only; an image brings its own colours. Hex, e.g. `#3b82f6`. */
  avatarColor: string | null;
  /** Pages in it the caller may open. */
  documentCount: number;
  createdAt: string;
  /** Only grantees (and admins) open it or anything in it (#76). */
  restricted?: boolean;
}

export interface ListProjectsResponse {
  projects: ProjectSummary[];
  /** Always null when the request carried no `limit`. */
  nextCursor: string | null;
}

export interface CreateProjectResponse {
  project: ProjectSummary;
}


// ---------------------------------------------------------------------------
// Deleting a project — GET /v1/projects/:id/deletion-preview,
// DELETE /v1/projects/:id?moveContentsTo=
//
// Removal is *move-then-delete*, not a cascade. Documents are never deleted
// anywhere in this product — revisions are immutable and the S3 keys, graph
// vertices, chunks and merge requests all hang off them — so a project's
// contents are reassigned to a sibling project and the emptied project is then
// dropped. Since a workspace always keeps at least one project, a non-empty
// project always has somewhere to move to.
//
// The preview exists so the warning can name what is about to move before it
// moves. It is derived on every request with no stored table, exactly as
// ProjectOverviewResponse is.
// ---------------------------------------------------------------------------

/** What a project holds, and therefore what a deletion has to relocate. */
export interface ProjectDeletionCounts {
  documents: number;
  glossaryTerms: number;
  connectors: number;
  workflowDefinitions: number;
  /**
   * Runs that are `pending | running | awaiting-review | paused` — work a move
   * relocates mid-flight, which is worth saying out loud before it happens.
   */
  activeWorkflowRuns: number;
  /** Imports still `awaiting-upload | queued | running`: their destination changes under them. */
  pendingImports: number;
  /**
   * Memos filed here, everyone's, including ones the caller cannot open: a memo
   * is private to its uploader, but it moves or goes with the project all the
   * same (#901).
   */
  memos: number;
  /**
   * People watching the project itself. Not moved and not blocking — the
   * subscriptions go away with their subject — but disclosed, because those
   * people stop hearing about this work without ever pressing anything.
   */
  watchers: number;
}

/**
 * How a project's contents are dealt with.
 *
 * `move` is the safe default and the shape the product is built for: pages are
 * never deleted, so they are reassigned to a sibling project. `cascade`
 * destroys them along with everything downstream — revisions, stored files,
 * merge requests, discussions, workflow runs, graph vertices and search index
 * entries — and is the only operation in the product that removes a page at
 * all. It is irreversible and there is no undo, so it is gated on echoing the
 * project's name back (`confirm`), server-side, not only in the dialog.
 */
export const PROJECT_DELETION_MODES = ['move', 'cascade'] as const;
export type ProjectDeletionMode = (typeof PROJECT_DELETION_MODES)[number];

/**
 * What a cascade destroys, beyond the holdings a move would relocate.
 *
 * Reported separately from `ProjectDeletionCounts` because these are the
 * numbers that make the difference between the two modes legible: a project
 * with 12 pages is also 300 revisions and 340 files in object storage, and the
 * second number is the one that says what "delete everything" costs.
 */
export interface ProjectCascadeCounts {
  documents: number;
  revisions: number;
  attachments: number;
  mergeRequests: number;
  /** Review threads and page comment threads together — every discussion lost. */
  discussions: number;
  workflowRuns: number;
  /** Memos, everyone's; any recording a memo still has goes with it (#901). */
  memos: number;
  /** Objects in storage: each revision's source and normalized JSON, plus attachments. */
  storedFiles: number;
}

export interface ProjectDeletionPreview {
  projectId: string;
  name: string;
  /** Holds nothing at all, so it can be deleted outright with no destination. */
  empty: boolean;
  /**
   * The workspace's only project. Nothing can be done about this one: the next
   * page created would have nowhere to go, so the delete is refused whatever
   * the project holds.
   */
  lastInWorkspace: boolean;
  counts: ProjectDeletionCounts;
  /**
   * Terms this project defines that the destination already defines.
   * `glossary_terms` is unique on `(project_id, term)`, so both cannot survive
   * the move: the destination's definition wins and these rows are dropped.
   * Empty unless the request named a `target`.
   */
  glossaryConflicts: string[];
  /**
   * What choosing `cascade` would destroy. Always present, so the dialog can
   * show the price of the destructive option without a second round trip —
   * the point of the preview is that both choices are legible before either is
   * taken.
   */
  cascade: ProjectCascadeCounts;
}


export interface DeleteProjectResponse {
  deleted: true;
  mode: ProjectDeletionMode;
  /** The project its contents were moved into. Null on a cascade, or when empty. */
  movedTo: string | null;
  /** What actually moved. Zeroes throughout on a cascade, or when empty. */
  moved: ProjectDeletionCounts;
  /** What was destroyed. Null unless the mode was `cascade`. */
  destroyed: ProjectCascadeCounts | null;
  /** Terms dropped in favour of the destination's own definition. */
  droppedGlossaryTerms: string[];
}

// ---------------------------------------------------------------------------
// GET /v1/projects/:id/overview — what a project *is*, for the page you read
// rather than the form you edit it in.
//
// Derived on every request, with no stored table, exactly as UserProfileResponse
// is: every number here is a count over rows that already exist, and a cached
// copy would only introduce a second answer to the same question.
// ---------------------------------------------------------------------------

/**
 * Someone who has worked in this project.
 *
 * Derived, never assigned. Projects hold no members and are not going to
 * (docs/features/11: "organizational only") — a second ACL layer under the
 * workspace boundary would be a new authorization surface for no gain. So the
 * people shown here are the people who have actually revised a page in it,
 * which has the useful property of staying true without anyone maintaining it.
 *
 * Ids only: names and faces come from the workspace-member roster the client
 * already has cached, so this endpoint never re-sends them.
 */
export interface ProjectContributor {
  userId: string;
  /** Distinct pages in this project they have authored a revision of. */
  pageCount: number;
  /** Their most recent revision here. */
  lastActiveAt: string;
}

export interface ProjectOverviewResponse {
  project: ProjectSummary;
  contributors: ProjectContributor[];
  counts: {
    documents: number;
    glossaryTerms: number;
    connectors: number;
    workflows: number;
    openMergeRequests: number;
  };
  /** Most recently updated pages, capped — the rail links out for the rest. */
  recentPages: HomeRecentPage[];
}

// GET /v1/projects/:id/git (#636). 404 while the workspace has git switched off.
export interface ProjectGitResponse {
  /** The HTTPS clone URL; null while the deployment runs no git remote (`GIT_REMOTE_ENABLED`). */
  url: string | null;
}

// ---------------------------------------------------------------------------
// Avatars. The same three-step upload page attachments use, for the same
// reason: the bytes go straight to object storage on a presigned URL, so a
// picture never streams through Node. `POST …/avatar` reserves and answers with
// the URL to PUT to; `POST …/avatar/complete` is what makes it the live face,
// after the API has confirmed the bytes actually arrived.
// ---------------------------------------------------------------------------

/** Image types an avatar may be. Checked at reserve time, before any bytes move. */
export const AVATAR_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type AvatarContentType = (typeof AVATAR_CONTENT_TYPES)[number];

/**
 * 2 MB. Smaller than a page attachment on purpose: this is a face rendered at
 * 28px, and the cost of a large one is paid on every screen that lists people.
 */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

// POST /v1/me/avatar · POST /v1/projects/:id/avatar
export interface CreateAvatarUploadRequest {
  filename: string;
  contentType: AvatarContentType;
  sizeBytes: number;
}
export interface CreateAvatarUploadResponse {
  /**
   * Names this attempt. Echoed back on complete, so the API can rebuild the
   * object key it signed rather than trusting a key from the client — the same
   * reason attachments reserve a row before the bytes exist.
   */
  uploadId: string;
  upload: { url: string; method: 'PUT'; headers: Record<string, string>; expiresAt: string };
}

export interface CompleteAvatarUploadResponse {
  avatarUrl: AvatarUrl;
}

export interface WorkspaceMemberEntry {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl: AvatarUrl;
  role: WorkspaceRole;
  trustedOperator: boolean;
  /** Granted by hand (#468); editable on any row, since no IdP manages it. */
  capabilities: MemberCapability[];
  /** Who manages the row (#75). Only `manual` rows are edited by hand; the rest need `convertToManual`. */
  source: MembershipSource;
  disabled: boolean;
  createdAt: string;
}

// GET /v1/workspaces/:id/members
export interface ListWorkspaceMembersResponse {
  workspaceId: string;
  members: WorkspaceMemberEntry[];
}

/**
 * A user who is *not* yet a member of the workspace — what the add-member
 * picker searches. Deliberately thinner than {@link UserSummary}: workspace
 * admins are not platform admins, so they see identity only, never
 * credentials, the platform-admin flag or foreign memberships.
 */
export interface WorkspaceCandidate {
  userId: string;
  email: string;
  displayName: string;
  /** Disabled accounts cannot authenticate; adding one is legal but inert. */
  disabled: boolean;
}

// GET /v1/workspaces/:id/candidates?q=&limit=
export interface ListWorkspaceCandidatesResponse {
  workspaceId: string;
  candidates: WorkspaceCandidate[];
}

// ---------------------------------------------------------------------------
// User groups (#76): workspace-scoped sets of members that page and project
// restrictions grant to. Membership is manual today; `connector` groups are
// mirrored from a source by ACL sync and `scim` ones by provisioning, and both
// are read-only over the API — a manual edit would be overwritten next sync.

export const GROUP_SOURCES = ['manual', 'connector', 'scim'] as const;
export type GroupSource = (typeof GROUP_SOURCES)[number];

export interface UserGroupSummary {
  groupId: string;
  workspaceId: string;
  name: string;
  description: string | null;
  source: GroupSource;
  memberCount: number;
  createdAt: string;
}

// GET /v1/groups?workspaceId=
export interface ListUserGroupsResponse {
  workspaceId: string;
  groups: UserGroupSummary[];
}

export interface UserGroupMemberEntry {
  userId: string;
  email: string;
  displayName: string;
  avatarUrl: AvatarUrl;
  /** The person's workspace role — a guest in a group still reads only what the group is granted. */
  role: WorkspaceRole;
  source: GroupSource;
  createdAt: string;
}

// GET /v1/groups/:id/members · PUT /v1/groups/:id/members
export interface ListUserGroupMembersResponse {
  groupId: string;
  members: UserGroupMemberEntry[];
}

// ---------------------------------------------------------------------------
// Page and project restrictions (#76, phase 2).
//
// A project or page is *restricted* when its own switch is on. A reader must be
// admitted by every restricted node on the chain project → root → … → page, so
// restricting a parent hides its whole subtree and a child can only narrow.
// Grants on an unrestricted node admit nobody new to the workspace's members;
// they are how a guest reaches a page and how edit/manage are handed out.
// The workspace role stays the ceiling: a viewer with an `edit` grant still
// reads only. Workspace admins see and manage everything.

export const ACCESS_LEVELS = ['view', 'edit', 'manage'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];
/** What a caller may do with one page or project; `none` = they may not open it. */
export type EffectiveAccessLevel = AccessLevel | 'none';

/** none < view < edit < manage, for comparing two levels without a lookup table at each site. */
export function accessRank(level: EffectiveAccessLevel): number {
  return level === 'none' ? -1 : ACCESS_LEVELS.indexOf(level);
}

export const ACCESS_RESOURCE_TYPES = ['project', 'document'] as const;
export type AccessResourceType = (typeof ACCESS_RESOURCE_TYPES)[number];

export const ACCESS_SUBJECT_TYPES = ['user', 'group'] as const;
export type AccessSubjectType = (typeof ACCESS_SUBJECT_TYPES)[number];

export interface AccessGrantInput {
  subjectType: AccessSubjectType;
  subjectId: string;
  level: AccessLevel;
}

/**
 * Who wrote a grant. `manual` rows are a manager's, replaced by `PUT …/access`;
 * `connector` rows mirror an upstream ACL (#76, phase 6) and are rewritten
 * only by that connector's sync, so the dialog shows them read-only and never
 * sends them back.
 */
export const ACCESS_GRANT_ORIGINS = ['manual', 'connector'] as const;
export type AccessGrantOrigin = (typeof ACCESS_GRANT_ORIGINS)[number];

export interface AccessGrantEntry extends AccessGrantInput {
  origin: AccessGrantOrigin;
  /** The connector a `connector` grant came from; null for manual ones. */
  connectorId: string | null;
  /** The group's name or the person's display name; null when the subject is gone. */
  name: string | null;
  /** People only. */
  email: string | null;
  avatarUrl: AvatarUrl;
  /** Groups only. */
  memberCount: number | null;
}

/** A restricted node above the one being looked at, which every reader must also pass. */
export interface InheritedRestriction {
  resourceType: AccessResourceType;
  resourceId: string;
  /** Null when the caller may not open that node — a guest's ungranted ancestor. */
  title: string | null;
  grantCount: number;
}

// GET /v1/documents/:id/access · GET /v1/projects/:id/access
export interface ResourceAccessResponse {
  resourceType: AccessResourceType;
  resourceId: string;
  restricted: boolean;
  /**
   * A private draft (#474): restricted until published, and only publish lifts
   * it — the PUT refuses `restricted: false` with 409 `access.draftPublishFirst`.
   */
  draft: boolean;
  /** Outermost first: the project, then ancestors root-first. Empty when nothing above is restricted. */
  inherited: InheritedRestriction[];
  /** What the caller may do here. */
  level: EffectiveAccessLevel;
  canManage: boolean;
  /** Grants on this node itself. Empty unless `canManage`: who holds what is a manager's business. */
  grants: AccessGrantEntry[];
}

// GET /v1/documents/:id/branches/:branchId/access (#474)
export interface BranchAccessResponse {
  branchId: string;
  /** Private: only its owner, the grantees below and admins read it. */
  restricted: boolean;
  ownerId: string | null;
  /** The owner or a workspace admin: who may change the grants. */
  canManage: boolean;
  /** View or edit grants on the branch. Empty unless `canManage`. */
  grants: AccessGrantEntry[];
}

// PUT /v1/documents/:id/branches/:branchId/access
export interface UpdateBranchAccessRequest {
  /** Replaces the branch's grants as a whole; `view` or `edit` only. */
  grants: AccessGrantInput[];
}

// PUT /v1/documents/:id/access · PUT /v1/projects/:id/access
export interface UpdateResourceAccessRequest {
  restricted: boolean;
  /** Replaces the node's grants as a whole. */
  grants: AccessGrantInput[];
}

/** Why someone holds the level they do. */
export const EFFECTIVE_ACCESS_SOURCES = ['admin', 'role', 'grant'] as const;
export type EffectiveAccessSource = (typeof EFFECTIVE_ACCESS_SOURCES)[number];

export interface EffectiveAccessEntry {
  userId: string;
  displayName: string;
  email: string;
  avatarUrl: AvatarUrl;
  role: WorkspaceRole;
  level: AccessLevel;
  /** `admin`: workspace admin; `role`: the workspace role decides; `grant`: a user or group grant does. */
  source: EffectiveAccessSource;
}

// GET /v1/documents/:id/access/effective · GET /v1/projects/:id/access/effective
export interface EffectiveAccessResponse {
  resourceType: AccessResourceType;
  resourceId: string;
  /** Everyone who may open it, highest level first. */
  entries: EffectiveAccessEntry[];
}

// ---------------------------------------------------------------------------
// Access requests (#76, phase 5): somebody refused a page or project asks for a
// level on it; whoever manages it approves (choosing the level) or denies.
// A pending request expires after ACCESS_REQUEST_TTL_DAYS.

export const ACCESS_REQUEST_STATUSES = ['pending', 'approved', 'denied', 'cancelled', 'expired'] as const;
export type AccessRequestStatus = (typeof ACCESS_REQUEST_STATUSES)[number];

/** A level a person may ask for: manage is handed out, never requested. */
export const REQUESTABLE_ACCESS_LEVELS = ['view', 'edit'] as const;
export type RequestableAccessLevel = (typeof REQUESTABLE_ACCESS_LEVELS)[number];

export interface AccessRequestPerson {
  userId: string;
  displayName: string | null;
  email: string | null;
  avatarUrl: AvatarUrl;
}

export interface AccessRequestEntry {
  requestId: string;
  workspaceId: string;
  resourceType: AccessResourceType;
  resourceId: string;
  /**
   * The page or project name — for its managers, who can open it, and for the
   * requester once approved. Null for a requester who still cannot open it:
   * asking for a page is not a way to learn what it is called.
   */
  resourceTitle: string | null;
  requester: AccessRequestPerson;
  level: RequestableAccessLevel;
  message: string | null;
  status: AccessRequestStatus;
  decidedBy: AccessRequestPerson | null;
  decidedLevel: AccessLevel | null;
  decidedAt: string | null;
  /** Why a request was denied, when the manager said. */
  reason: string | null;
  /** When a pending request lapses. */
  expiresAt: string;
  createdAt: string;
  /** Whether the caller may approve or deny it. */
  canDecide: boolean;
}

// POST /v1/access-requests
export interface CreateAccessRequestRequest {
  workspaceId: string;
  resourceType: AccessResourceType;
  resourceId: string;
  level: RequestableAccessLevel;
  message?: string | null;
}

// GET /v1/access-requests?workspaceId=&status=&mine=&resourceType=&resourceId=
export interface ListAccessRequestsResponse {
  workspaceId: string;
  requests: AccessRequestEntry[];
}

// POST /v1/access-requests/:id/approve
export interface ApproveAccessRequestRequest {
  /** Defaults to the level asked for; a manager may hand out less, or more up to the requester's ceiling. */
  level?: AccessLevel;
}

// POST /v1/access-requests/:id/deny
export interface DenyAccessRequestRequest {
  reason?: string | null;
}

/**
 * What a posted comment adds to its thread response (#76, phase 5): the people
 * it named who cannot open the page. They were not notified; the editor offers
 * a manager "Grant view" and everyone else "Ask a manager".
 */
export interface MentionAccessNote {
  mentionedWithoutAccess: string[];
}



// ---------------------------------------------------------------------------
// Strict error contract

// ---------------------------------------------------------------------------
// Feature toggles (#604)
// ---------------------------------------------------------------------------

/**
 * The sections a workspace admin may switch off. Off hides the section's nav
 * entry and pages in the web app, answers its API routes with 404 and refuses
 * its MCP tools. Background work (the arbiter, the harvester, analytics
 * recording) is not stopped by a toggle: each has its own setting.
 */
export const WORKSPACE_FEATURES = [
  'workflows',
  'knowledge-health',
  'qa',
  'analytics',
  'captures',
  'memos',
  'conflicts',
  'assistant',
  'git',
  // Source-backed pages (#674); also under the WEB_SOURCES_ENABLED ceiling.
  'sources',
  // Memory banks (#986): the memory API, the MCP memory toolset and the web section; also under the MEMORY_ENABLED ceiling.
  'memory',
] as const;
export type WorkspaceFeature = (typeof WORKSPACE_FEATURES)[number];

export function isWorkspaceFeature(value: unknown): value is WorkspaceFeature {
  return (WORKSPACE_FEATURES as readonly unknown[]).includes(value);
}

/**
 * What a workspace may be used for (#934), each with the sections it needs.
 * Closed: the purpose interview picks from this list and never names a section
 * key. A purpose is advice — `workspace_settings.disabled_features` stays the
 * only switch — so a use only ever *suggests* which sections are on. A new
 * section joins the uses that need it here, or `ALWAYS_NEEDED_FEATURES`; one in
 * neither is suggested off for every purpose.
 */
export const WORKSPACE_USES = {
  'team-wiki': ['workflows'],
  'engineering-docs': ['git', 'conflicts', 'captures', 'sources', 'memory'],
  'api-docs': ['qa', 'git', 'sources'],
  'meeting-notes': ['memos', 'captures'],
  'support-kb': ['analytics', 'conflicts', 'sources'],
  'public-docs': ['analytics', 'sources'],
} as const satisfies Record<string, readonly WorkspaceFeature[]>;
export type WorkspaceUse = keyof typeof WORKSPACE_USES;
export const WORKSPACE_USE_KEYS = Object.keys(WORKSPACE_USES) as WorkspaceUse[];

/** Sections every use needs, so no purpose suggests them off. */
export const ALWAYS_NEEDED_FEATURES: readonly WorkspaceFeature[] = ['assistant', 'knowledge-health'];

export function isWorkspaceUse(value: unknown): value is WorkspaceUse {
  return typeof value === 'string' && Object.hasOwn(WORKSPACE_USES, value);
}

/** The sections a purpose suggests off: every one no chosen use needs. No uses suggests nothing. */
export function suggestedDisabled(uses: readonly WorkspaceUse[]): WorkspaceFeature[] {
  if (!uses.length) return [];
  const needed = new Set<WorkspaceFeature>([...ALWAYS_NEEDED_FEATURES, ...uses.flatMap((u) => WORKSPACE_USES[u])]);
  return WORKSPACE_FEATURES.filter((f) => !needed.has(f));
}

/**
 * Moving a workspace from one purpose to another without a stored "set by
 * hand" flag: a section whose state still matches what the previous uses
 * suggested follows the next suggestion; one that differs was set by hand, so
 * it stays as it is and is reported in `kept` when the next suggestion would
 * have had it the other way.
 */
export function reconcilePurpose(
  previous: readonly WorkspaceUse[],
  next: readonly WorkspaceUse[],
  disabled: readonly WorkspaceFeature[],
): { disabled: WorkspaceFeature[]; kept: WorkspaceFeature[] } {
  const before = suggestedDisabled(previous);
  const after = suggestedDisabled(next);
  const out: WorkspaceFeature[] = [];
  const kept: WorkspaceFeature[] = [];
  for (const f of WORKSPACE_FEATURES) {
    const off = disabled.includes(f);
    const byHand = off !== before.includes(f);
    if (byHand ? off : after.includes(f)) out.push(f);
    if (byHand && off !== after.includes(f)) kept.push(f);
  }
  return { disabled: out, kept };
}

// GET / PUT /v1/workspaces/:id/features
export interface WorkspaceFeaturesResponse {
  workspaceId: string;
  /** Switched off in this workspace; every other feature is on. */
  disabled: WorkspaceFeature[];
  /** Off on this server whatever the workspace chose (an env ceiling, e.g. `sources` under WEB_SOURCES_ENABLED). */
  unavailable: WorkspaceFeature[];
  /** What the workspace is used for (#934); empty when no purpose was set. Never the description. */
  uses: WorkspaceUse[];
  /** False until an admin confirmed or skipped the first-visit purpose question. */
  purposeAsked: boolean;
}

/** The home catalogue. A saved layout orders the visible subset across the entire grid. */
export const HOME_WIDGETS = ['needs-you', 'recent', 'starred', 'actions', 'metrics', 'activity', 'agents'] as const;
export type HomeWidget = (typeof HOME_WIDGETS)[number];
export const DEFAULT_HOME_WIDGETS: readonly HomeWidget[] = HOME_WIDGETS.filter((w) => w !== 'agents');

export const HOME_SIZES = ['compact', 'wide', 'tall'] as const;
export type HomeSize = (typeof HOME_SIZES)[number];
export const DEFAULT_HOME_SIZES: Record<HomeWidget, HomeSize> = {
  'needs-you': 'wide',
  recent: 'tall',
  starred: 'compact',
  actions: 'compact',
  metrics: 'wide',
  activity: 'compact',
  agents: 'compact',
};

export function isHomeWidget(value: unknown): value is HomeWidget {
  return (HOME_WIDGETS as readonly unknown[]).includes(value);
}

/** The stored column read back: anything but a list is the default; unknown keys and repeats drop. */
export function homeLayoutOf(stored: unknown): HomeWidget[] {
  if (!Array.isArray(stored)) return [...DEFAULT_HOME_WIDGETS];
  return [...new Set(stored.filter(isHomeWidget))];
}

/** A metric the caller may not see, or whose section is off, is null — never a zero. */
export interface HomeMetrics {
  /** Pages the caller may open (archived and scaffold stubs excluded when knowledge health counts them). */
  pages: number;
  /** Verified pages, out of `pages`; null while knowledge health is off. */
  verified: number | null;
  /** Pages whose review interval ran out; null while knowledge health is off. */
  stale: number | null;
  /** Open merge requests on pages the caller may open; null for a guest. */
  openMergeRequests: number | null;
  /** Searches that found nothing in the last `searchDays`; workspace admins only, while analytics is on. */
  unansweredSearches: number | null;
  searchDays: number;
}

export interface HomeReview {
  id: string;
  title: string;
  authorId: string;
  createdAt: string;
}

export interface HomeNotification {
  id: string;
  title: string | null;
  documentId: string | null;
  createdAt: string;
}

export interface HomeNeedsYou {
  /** Open merge requests with the caller as a reviewer, newest first; null for a guest. */
  reviews: HomeReview[] | null;
  reviewCount: number;
  /** The caller's newest unread notifications. */
  notifications: HomeNotification[];
  unreadCount: number;
}

/** A recently revised page, on the workspace home and the project page (#1293: the marks a tree row draws). */
export interface HomeRecentPage {
  documentId: string;
  title: string;
  updatedAt: string;
  /** The default branch head's lifecycle; null for a page with no revision yet. */
  headRevisionStatus: RevisionStatus | null;
  verification: SourceVerificationState;
}

/** A running agent, without its input, findings or subject: the home names what runs, not what it reads. */
export interface HomeAgentRun {
  id: string;
  agentName: string;
  stage: string | null;
  startedAt: string;
}

// GET /v1/workspaces/:id/home
export interface HomeResponse {
  workspaceId: string;
  /** The workspace default, in display order. */
  layout: HomeWidget[];
  /** False while the workspace uses the built-in layout. */
  custom: boolean;
  /** Requested widgets (defaulting to the workspace layout) the caller may read. */
  widgets: HomeWidget[];
  metrics?: HomeMetrics;
  needsYou?: HomeNeedsYou;
  recent?: HomeRecentPage[];
  activity?: ActivityEntry[];
  agents?: { runs: HomeAgentRun[]; queued: number };
}

// PUT /v1/workspaces/:id/home/layout (workspace admin)
export interface HomeLayoutResponse {
  workspaceId: string;
  layout: HomeWidget[];
  custom: boolean;
}

/**
 * The path a person's edit takes to the default branch of a published page
 * (#958). `review`: through a merge request. `direct`: the save is live. What
 * a person did not write (an agent finding, a capture, a connector proposal)
 * is a merge request in both.
 */
export const PUBLISH_MODES = ['review', 'direct'] as const;
export type PublishMode = (typeof PUBLISH_MODES)[number];

/** Who may read a page's history (#958): everyone who can open it, or editors and up. The current page is never hidden. */
export const HISTORY_AUDIENCES = ['everyone', 'editors'] as const;
export type HistoryAudience = (typeof HISTORY_AUDIENCES)[number];

// GET / PUT /v1/workspaces/:id/editing-policy. Every member reads it; `project` is always null (no project override yet).
export interface EditingPolicyResponse {
  workspaceId: string;
  publishMode: ScopedSetting<PublishMode>;
  historyAudience: ScopedSetting<HistoryAudience>;
  /** Non-author approvals a merge needs; the default is MR_REQUIRED_APPROVALS. */
  requiredApprovals: ScopedSetting<number>;
  /** MR_REQUIRED_APPROVALS: what `requiredApprovals` goes back to when the workspace stops setting it. */
  requiredApprovalsDefault: number;
}

// GET / PUT /v1/workspaces/:id/purpose (workspace admin)
export interface WorkspacePurposeResponse {
  workspaceId: string;
  uses: WorkspaceUse[];
  /** The admin's own words. */
  description: string | null;
  askedAt: string | null;
  /** The sections these uses suggest off (`suggestedDisabled`). */
  suggestedDisabled: WorkspaceFeature[];
  /** The sections actually off — the switch, which a purpose only advises. */
  disabled: WorkspaceFeature[];
}

// ---------------------------------------------------------------------------
// MCP toolsets (#945)
// ---------------------------------------------------------------------------

/**
 * Every MCP tool, filed in exactly one toolset. A toolset is the unit that is
 * offered, switched (through its `feature`, a section a workspace may turn
 * off), narrowed by a key and described by the skill. Closed: a tool registered
 * without an entry here fails `apps/api/test/mcp-http.spec.ts` and is not
 * offered. The order is the order the skill's sections and the Connect page
 * list them in.
 */
export const MCP_TOOLSETS = {
  core: {
    tools: [
      'knowledge_whoami',
      'knowledge_search',
      'knowledge_context',
      'knowledge_list_projects',
      'knowledge_list_documents',
      'knowledge_get_document',
      'knowledge_get_document_content',
      'knowledge_find_similar',
      'knowledge_feedback',
      'knowledge_report_issue',
    ],
  },
  authoring: {
    tools: [
      'knowledge_create_document',
      'knowledge_move_document',
      'knowledge_create_branch',
      'knowledge_create_revision',
      'knowledge_patch_document',
      'knowledge_start_upload',
      'knowledge_finalize_upload',
      'knowledge_ingest',
      'knowledge_list_revisions',
      'knowledge_compare_revisions',
      'knowledge_list_branches',
      'knowledge_list_templates',
      'knowledge_get_template',
      'knowledge_flag_document',
    ],
  },
  quality: { tools: ['knowledge_lint_draft', 'knowledge_get_page_quality'] },
  review: {
    tools: [
      'knowledge_list_merge_requests',
      'knowledge_get_merge_request',
      'knowledge_create_merge_request',
      'knowledge_approve_merge_request',
      'knowledge_close_merge_request',
      'knowledge_comment_merge_request',
      'knowledge_merge_revision',
      'knowledge_update_merge_request_branch',
    ],
  },
  graph: {
    tools: [
      'knowledge_get_workspace_graph',
      'knowledge_find_relations',
      'knowledge_impact_analysis',
      'knowledge_trace_relation',
      'knowledge_query_graph',
      'knowledge_global_overview',
      'knowledge_get_historical_context',
      'knowledge_list_release_tags',
      'knowledge_create_release_tag',
    ],
  },
  conflicts: { feature: 'conflicts', tools: ['knowledge_list_conflicts', 'knowledge_resolve_conflict'] },
  captures: {
    feature: 'captures',
    tools: [
      'knowledge_capture_decision',
      'knowledge_capture_note',
      'knowledge_propose_glossary_term',
      'knowledge_propose_relation',
      'knowledge_propose_answer',
      'knowledge_list_captures',
    ],
  },
  // #1764: the agent's own memory banks, on the platform's single MCP server.
  // The toolset every workspace may switch off with its `memory` section.
  memory: {
    feature: 'memory',
    tools: [
      'knowledge_retain_memory',
      'knowledge_recall_memory',
      'knowledge_reflect_memory',
      'knowledge_list_memories',
      'knowledge_forget_memory',
    ],
  },
  qa: {
    feature: 'qa',
    tools: [
      'knowledge_list_test_fixtures',
      'knowledge_get_test_fixture',
      'knowledge_get_test_suite',
      'knowledge_generate_test_suite',
      'knowledge_suggest_test_fixtures',
      'knowledge_set_test_fixtures',
      'knowledge_get_test_run_plan',
      'knowledge_run_test_suite',
      'knowledge_get_test_run',
      'knowledge_qa_overview',
    ],
  },
  'api-reference': { tools: ['knowledge_list_api_operations', 'knowledge_get_api_operation', 'knowledge_diff_api_spec'] },
  code: {
    tools: ['knowledge_code_usages', 'knowledge_document_component', 'knowledge_repo_wiki', 'knowledge_regenerate_wiki'],
  },
  connectors: {
    tools: [
      'knowledge_list_connectors',
      'knowledge_sync_connector',
      'knowledge_get_connector_run',
      'knowledge_list_work_items',
      'knowledge_handoff_work_item',
    ],
  },
  workflows: {
    feature: 'workflows',
    tools: ['knowledge_list_workflows', 'knowledge_start_workflow', 'knowledge_get_workflow_run'],
  },
  agents: { tools: ['knowledge_list_agents', 'knowledge_list_skills', 'knowledge_load_skill', 'knowledge_read_skill_file', 'knowledge_run_skill_script', 'knowledge_list_agent_learnings', 'knowledge_propose_agent_learning'] },
  insights: { feature: 'analytics', tools: ['knowledge_get_page_insights', 'knowledge_list_search_gaps'] },
  memos: { feature: 'memos', tools: ['knowledge_list_memos', 'knowledge_get_memo'] },
  // #1410: no `feature` — no workspace owns a note (docs/features/88 § MCP). Its
  // switch is the person's own row, so `offToolsets` withholds it, never `offSections`.
  // #1447 adds the write door and the note's own search.
  notes: {
    tools: [
      'knowledge_create_note',
      'knowledge_list_notes',
      'knowledge_get_note',
      'knowledge_search_notes',
      'knowledge_reaudit_note',
    ],
  },
  sharing: {
    tools: [
      'knowledge_share_page',
      'knowledge_export',
      'knowledge_get_export',
      'knowledge_get_page_access',
      'knowledge_request_access',
    ],
  },
  embeds: { tools: ['knowledge_get_embed', 'knowledge_find_embeds'] },
  chat: { tools: ['knowledge_search_chat'] },
  sessions: { feature: 'assistant', tools: ['knowledge_list_sessions', 'knowledge_search_sessions', 'knowledge_read_session'] },
  projects: { tools: ['knowledge_list_blueprints', 'knowledge_scaffold_project'] },
  // Registered over HTTP only, with COLLAB_ENABLED (#316).
  drafts: { tools: ['knowledge_get_draft', 'knowledge_suggest_draft_edit'] },
} as const satisfies Record<string, { feature?: WorkspaceFeature; tools: readonly string[] }>;

export type McpToolset = keyof typeof MCP_TOOLSETS;

export const MCP_TOOLSET_KEYS = Object.keys(MCP_TOOLSETS) as McpToolset[];

export function isMcpToolset(value: unknown): value is McpToolset {
  return typeof value === 'string' && Object.hasOwn(MCP_TOOLSETS, value);
}

const TOOLSET_OF_TOOL = new Map<string, McpToolset>(
  MCP_TOOLSET_KEYS.flatMap((key) => MCP_TOOLSETS[key].tools.map((tool) => [tool, key] as const)),
);

/**
 * `api_keys.toolsets` as a key's list: null (standard toolsets only) unless an
 * array was stored. A stored value the catalogue no longer holds reads as
 * absent from the list, never as "all"; `core` is always in a list.
 */
export function keyToolsetsOf(stored: unknown): McpToolset[] | null {
  if (!Array.isArray(stored)) return null;
  return [...new Set<McpToolset>(['core', ...stored.filter(isMcpToolset)])];
}

/** The toolset a tool is filed in; null for a name the catalogue does not hold. */
export function toolsetOf(tool: string): McpToolset | null {
  return TOOLSET_OF_TOOL.get(tool) ?? null;
}

/** The section a toolset is switched by, if any. */
export function featureOfToolset(toolset: McpToolset): WorkspaceFeature | null {
  return (MCP_TOOLSETS[toolset] as { feature?: WorkspaceFeature }).feature ?? null;
}

/** #2023. No page-level grant or platform privileges travel with an invitation. */
export type InvitationRole = (typeof DEFAULT_MEMBERSHIP_ROLES)[number];

export interface WorkspaceInvitationEntry {
  id: string;
  email: string;
  role: InvitationRole;
  expiresAt: string;
}

export interface WorkspaceInvitationsResponse {
  invitations: WorkspaceInvitationEntry[];
}

/** Hints for the sign-in card only. No address, workspace name, grant or content. */
export interface InvitationEntryResponse {
  signupAllowed: boolean;
  ssoRequired: boolean;
  workspaceId: string;
  /** Email discovery remains available even when there are no visible buttons. */
  ssoEnabled: boolean;
  /** Platform-wide and invitation-scoped login buttons. */
  providers: SsoLoginProvider[];
}

export interface InvitationReviewResponse {
  /** Only on acceptance, for binding optional setup across a session reload. */
  acceptedUserId?: string;
  /** Echo on acceptance when supplied. Bound to this session, invitation and closed registration. */
  reviewId?: string;
  workspace: { id: string; name: string; slug: string };
  role: InvitationRole;
  destination: { projectSlug: string; documentSlug: string | null; title: string } | null;
  destinationUnavailable: boolean;
  accepted: boolean;
}
