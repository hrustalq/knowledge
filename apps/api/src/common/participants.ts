import { blankToNull } from '@knowledge/utils/blank-to-null';
import { foldName } from './text.js';

/**
 * A participant roster's write and dedupe (#1414, #1551, docs/features/89
 * § Participants). Pure rules plus one membership query, shared by the memo
 * and the note halves — the second consumer is what moved them out of
 * `memos/participants.ts`. No service state, so a future provider adapter can
 * use the same rules.
 */

/** One person as a request carries them: what a list can state, never an id. */
export interface ParticipantInput {
  name: string;
  email?: string | null;
}

/**
 * What a resource's `participants` JSONB stores: every field filled, `external`
 * left out because it is derived on read. Both resources store this shape.
 */
export interface ParticipantRow {
  name: string;
  email: string | null;
  userId: string | null;
  source: 'manual' | 'metadata';
  trackKey: string | null;
}

/**
 * The address as a key: trimmed, lower-cased — `users.email` is stored that way
 * (`auth-flow.service.ts:88`), so the match is exact on the folded key. A blank
 * or absent address has no key and is not compared.
 */
export function emailKey(email: string | null | undefined): string | null {
  if (typeof email !== 'string') return null;
  return email.trim().toLowerCase() || null;
}

/**
 * Dedupe by address first, then by the folded name (`text.ts`); the first
 * occurrence wins and input order is kept. The passes are separate: an
 * addressed person can shadow a later same-name entry that has no address,
 * which is the list saying the same person twice.
 */
export function dedupeParticipants(list: readonly ParticipantInput[]): ParticipantInput[] {
  const emails = new Set<string>();
  const byAddress = list.filter((person) => {
    const key = emailKey(person.email);
    if (!key) return true;
    if (emails.has(key)) return false;
    emails.add(key);
    return true;
  });
  const names = new Set<string>();
  return byAddress.filter((person) => {
    const key = foldName(person.name);
    if (names.has(key)) return false;
    names.add(key);
    return true;
  });
}

/**
 * The rows to store: deduped, `name`/`email` trimmed, `userId` for each address
 * that is a VERIFIED `users.email` of a member of `workspaceId`. One query, no
 * per-person read. An unknown, unverified or non-member address, and a
 * name-only entry, stay `userId: null` — a guest is never auto-created and a
 * display name never resolves an id.
 *
 * `workspaceId: null` (an unfiled resource) maps nobody **and runs no query**:
 * `memberships: { some: { workspaceId: undefined } }` matches every
 * membership, so the null case must short-circuit rather than ask.
 */
export async function storedParticipants(
  prisma: { user: { findMany(args: object): Promise<Array<{ id: string; email: string }>> } },
  opts: { workspaceId: string | null; list: readonly ParticipantInput[]; source: 'manual' | 'metadata' },
): Promise<ParticipantRow[]> {
  const people = dedupeParticipants(opts.list);
  const keys = [
    ...new Set(
      people.flatMap((person) => {
        const key = emailKey(person.email);
        return key ? [key] : [];
      }),
    ),
  ];
  const users = opts.workspaceId && keys.length
    ? await prisma.user.findMany({
        where: {
          email: { in: keys },
          emailVerifiedAt: { not: null },
          memberships: { some: { workspaceId: opts.workspaceId } },
        },
        select: { id: true, email: true },
      })
    : [];
  const byEmail = new Map(users.map((user) => [user.email, user.id]));
  return people.map((person) => {
    const key = emailKey(person.email);
    return {
      name: person.name.trim(),
      email: blankToNull(person.email),
      userId: (key && byEmail.get(key)) || null,
      source: opts.source,
      trackKey: null,
    };
  });
}
