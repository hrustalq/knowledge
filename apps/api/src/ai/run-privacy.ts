import type { Prisma } from '@prisma/client';
import type { Principal } from '../auth/principal.js';
import { NOTE_RUN_PREFIX } from '../notes/notes.constants.js';

/**
 * The `subject_key` prefix of a memo's analysis: `MemosProcessor.analyse`
 * spells the key from this, and the predicates below read it, so the two
 * cannot drift.
 */
export const MEMO_RUN_PREFIX = 'memo:';

/**
 * A run over a repository whose project the workspace cannot see (#553): a
 * drift check reads that project's diff, so its findings are its owner's
 * (`DriftTriggerService` sets `restricted:<projectId>`). Read like a memo's.
 */
export const RESTRICTED_RUN_PREFIX = 'restricted:';
const PRIVATE_PREFIXES = [MEMO_RUN_PREFIX, RESTRICTED_RUN_PREFIX, NOTE_RUN_PREFIX];

/**
 * The prefixes **no admin override reaches** (#1439, docs/features/88 §
 * Deletion 4). A `note:` run holds page quotes and the note's analysis, and the
 * feature's rule is that a platform admin gets the same bare 404 a stranger
 * gets — so this set is owner-or-dev in all three readers below, while a memo's
 * and a restricted project's runs keep their admin-read rule.
 */
const OWNER_ONLY_PREFIXES = [NOTE_RUN_PREFIX];

/**
 * A memo is its uploader's (doc 68, `MemosService.require`), and so is the
 * `secretary` run that analyses it (#1089): its summary and drafts are the
 * recording in other words. Anyone else reads such a run as missing, whatever
 * their role. A platform admin sees it, as they see the memo; so does the dev
 * principal. Every other run is the workspace's, as before.
 *
 * Two spellings of one rule (a Prisma filter for lists and counts, a check
 * for one row), both reading only `subject_key` and `created_by`.
 */
export function privateRunWhere(principal: Principal): Prisma.AgentRunWhereInput {
  if (principal.mode === 'dev') return {};
  return {
    OR: [
      { subjectKey: null },
      // An admin's exemption is the memo/restricted pair only: a `note:` run
      // never matches the exclusion, so it survives only through `createdBy`.
      { AND: prefixesFor(principal).map((prefix) => ({ NOT: { subjectKey: { startsWith: prefix } } })) },
      { createdBy: principal.userId },
    ],
  };
}

export function mayReadRun(run: { subjectKey: string | null; createdBy: string }, principal: Principal): boolean {
  if (isOwnerOnlyRun(run)) return principal.mode === 'dev' || run.createdBy === principal.userId;
  return seesEveryRun(principal) || !isPrivateRun(run) || run.createdBy === principal.userId;
}

/**
 * A memo's, a restricted project's or a note's run: none of them is the
 * workspace's. The note prefix additionally never yields to `isAdmin` —
 * `mayReadRun` is where that exception lives, so `isPrivateRun` stays the
 * plain "carries a private prefix" test the executor also reads.
 */
export function isPrivateRun(run: { subjectKey: string | null }): boolean {
  return PRIVATE_PREFIXES.some((prefix) => run.subjectKey?.startsWith(prefix) === true);
}

/**
 * The address of a run's live frame (#1140): a private run's goes to its
 * creator alone, so the bus never tells the workspace such a run exists — and
 * a note run's goes there for everyone, admin included.
 */
export function runFrameAddress(run: { subjectKey: string | null; createdBy: string }): { userId?: string } {
  return isPrivateRun(run) ? { userId: run.createdBy } : {};
}

export function isMemoRun(run: { subjectKey: string | null }): boolean {
  return run.subjectKey?.startsWith(MEMO_RUN_PREFIX) === true;
}

/** The prefixes one caller must exclude: an admin keeps memo/restricted readable, and only those. */
function prefixesFor(principal: Principal): readonly string[] {
  return principal.isAdmin ? OWNER_ONLY_PREFIXES : PRIVATE_PREFIXES;
}

function isOwnerOnlyRun(run: { subjectKey: string | null }): boolean {
  return OWNER_ONLY_PREFIXES.some((prefix) => run.subjectKey?.startsWith(prefix) === true);
}

function seesEveryRun(principal: Principal): boolean {
  return principal.mode === 'dev' || principal.isAdmin;
}
