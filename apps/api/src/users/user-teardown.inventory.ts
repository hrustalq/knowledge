import type { Prisma } from '@prisma/client';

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
 * here before their tables exist rather than after rows do.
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
  Session: 'delete',
  PasswordResetToken: 'delete',
  WorkspaceMember: 'delete',
  UserGroupMember: 'delete',
  AiUserBudget: 'delete',
  SavedFilter: 'delete',
  Notification: 'delete',
  NotificationSubscription: 'delete',
  NotificationPreference: 'delete',
  Credential: 'delete',
  ChatIdentity: 'delete',
  SsoAuthRequest: 'delete',
  PlaudLink: 'delete',
  ExternalIdentity: 'delete',
  // Work for a note nobody can read again (#1394): it goes with the account.
  NoteJob: 'delete',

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
  // A note outlives every container (docs/features/88 § Deletion 1): the row,
  // its transcript, summary, findings and references stay, unreadable.
  Note: 'keep',
  NoteReference: 'keep',
  NoteFinding: 'keep',
} as const satisfies Record<string, UserTeardownDisposition>;

/** Note models the ADR files before their tables exist (#1393/#1394). */
export const USER_TEARDOWN_FORWARD = ['NoteReference', 'NoteFinding', 'NoteJob'] as const;
