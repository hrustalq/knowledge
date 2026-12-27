/**
 * What a future account-deletion route must do with each table (#1391,
 * docs/features/88 § Deletion 1).
 *
 * - `cascade` — an FK to `users` with `ON DELETE CASCADE` already removes it;
 *   the route writes nothing.
 * - `delete` — user-scoped with no cascade; the route deletes it explicitly.
 * - `keep` — deliberately survives the person: their work, spend, events and
 *   content stay, and a deleted person's notes become unreadable rather than
 *   gone (no `users` row, no credential, no route to read them).
 *
 * `workspace-teardown.inventory.ts` answers a different event and files some of
 * these again: a model is `cascade` here whenever its relation to `users`
 * cascades, even if that inventory deletes it by workspace.
 *
 * Every Prisma model with an `ownerId`/`userId` column is filed —
 * `user-teardown.inventory.spec.ts` fails when one is not — so the first route
 * that deletes an account cannot orphan a row, and the note models are filed
 * here before their tables exist rather than after rows do. Object-storage
 * prefixes are listed beside the models (`USER_TEARDOWN_PREFIXES`): they are
 * not rows, and nothing else sweeps them.
 */
export type UserTeardownDisposition = 'cascade' | 'delete' | 'keep';

export const USER_TEARDOWN = {
  // An FK to users with ON DELETE CASCADE already removes these.
  ApiKey: 'cascade',
  EmailVerificationToken: 'cascade',
  UserIdentity: 'cascade',
  ScimUser: 'cascade',
  ScimGroupMember: 'cascade',

  // User-scoped, no cascade: an account route must delete each one explicitly.
  OnboardingRequest: 'delete', // Includes justifications and decisions through the event FK.
  RequestNotification: 'delete',
  Session: 'delete',
  PasswordResetToken: 'delete',
  AdminSetupLink: 'delete',
  WorkspaceMember: 'delete',
  UserGroupMember: 'delete',
  AiUserBudget: 'delete',
  SavedFilter: 'delete',
  Notification: 'delete',
  NotificationSubscription: 'delete',
  NotificationPreference: 'delete',
  PersonalProfile: 'delete',
  PersonalSetupDecline: 'delete',
  QuestionnaireAttempt: 'delete',
  AnswerConsent: 'delete',
  WorkspacePersonalization: 'delete',
  AssistantRecallPreference: 'delete',
  Credential: 'delete',
  ChatIdentity: 'delete',
  AssistantThreadShare: 'delete',
  SsoAuthRequest: 'delete',
  PlaudLink: 'delete',
  ExternalIdentity: 'delete',
  // A preference of a person who no longer exists has nothing to keep.
  NoteSettings: 'delete',
  // A member's voice profile (#1403, docs/features/89 § Deletion matrix): the
  // row goes with the person, and the future account route also runs
  // `DELETE FROM VoiceProfile WHERE userId = :userId` — the vector is never
  // left without its row. No route exists yet; this inventory is the contract.
  VoiceProfile: 'delete',
  // A credential, not the person's work (#1473): an ingestion key nobody can
  // revoke is a way back into notes that no longer have a reader.
  NoteIngestKey: 'delete',
  // Work for a note nobody can read again (#1393, transcription): it goes with the account.
  NoteJob: 'delete',
  // Portable Agent Skills (#1904): a personal installation and its import jobs
  // carry owner_id with no FK to users, so the account route deletes them.
  SkillInstallation: 'delete',
  SkillImportJob: 'delete',

  // Deliberately survives the person.
  Document: 'keep',
  DocumentBranch: 'keep',
  MergeRequestReviewer: 'keep',
  AgentTrigger: 'keep',
  AiUsage: 'keep',
  OpsEvent: 'keep',
  ConnectorHarvest: 'keep',
  ChatConversation: 'keep',
  PlaudImport: 'keep',
  MemoryBank: 'keep',
  PersonalSkill: 'keep',
  SkillProposal: 'keep',
  // A note outlives every container (docs/features/88 § Deletion 1): the row,
  // its transcript, summary, findings and references stay, unreadable.
  Note: 'keep',
  NoteReference: 'keep',
  NoteFinding: 'keep',
} as const satisfies Record<string, UserTeardownDisposition>;

/**
 * Object-storage prefixes an account-deletion route must handle, relative to
 * the bucket (`{ownerId}` is substituted per person).
 *
 * Not rows, so no model can carry them, and none sits under `workspaces/{ws}/`:
 * `users/{ownerId}/` is a person's note audio (docs/features/88 § *Audio and
 * object layout*, the ADR's named entry) and `avatars/users/{ownerId}/` is their
 * uploaded avatar (`StorageService.avatarObjectKey`). Workspace teardown touches
 * neither and no cascade reaches them. The route substitutes the id and hands
 * each prefix to `StorageService.purgePrefix`. A prefix must keep the
 * `{ownerId}` placeholder and end in `/` — a prefix without it would span every
 * person's objects.
 */
export const USER_TEARDOWN_PREFIXES = ['users/{ownerId}/', 'avatars/users/{ownerId}/'] as const;

/** Note models the ADR files before their tables exist (#1393/#1394). */
export const USER_TEARDOWN_FORWARD = ['NoteReference', 'NoteFinding', 'NoteJob'] as const;
