import type { MemoParticipant } from '@knowledge/contracts';
import { foldName } from './speakers.js';

/**
 * The uploader's manual roster (#1414, docs/features/89 § Participants): the
 * pure part of the write and the one read that resolves a person from an
 * address. No service state, so the service, the spec and a future provider
 * adapter can share the same rules.
 */

/** One person as a request carries them: what a list can state, never an id. */
export interface ParticipantInput {
  name: string;
  email?: string | null;
}

/** What `memos.participants` stores: `MemoParticipant` without `external`, which is derived on read. */
export type StoredParticipant = Omit<MemoParticipant, 'external'>;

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
 * Dedupe by address first, then by the folded name `speakers.ts` already uses;
 * the first occurrence wins and input order is kept. The passes are separate:
 * an addressed person can shadow a later same-name entry that has no address,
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
 */
export async function storedParticipants(
  prisma: { user: { findMany(args: object): Promise<Array<{ id: string; email: string }>> } },
  opts: { workspaceId: string; list: readonly ParticipantInput[]; source: 'manual' | 'metadata' },
): Promise<StoredParticipant[]> {
  const people = dedupeParticipants(opts.list);
  const keys = [
    ...new Set(
      people.flatMap((person) => {
        const key = emailKey(person.email);
        return key ? [key] : [];
      }),
    ),
  ];
  const users = keys.length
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
      email: person.email?.trim() || null,
      userId: (key && byEmail.get(key)) || null,
      source: opts.source,
      trackKey: null,
    };
  });
}
