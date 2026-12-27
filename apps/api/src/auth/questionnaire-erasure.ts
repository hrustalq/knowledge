import type { PersonalProfile } from '@knowledge/contracts';
import type { Prisma } from '@prisma/client';
import { lockSubject } from '../common/subject-lock.js';
import { listedAnswers } from './personalization-answers.js';

// A full reset also clears edits that were never committed to a profile.
// For other replacements only remove keys that disappeared from the profile.
export function erasedKeys(before: PersonalProfile, after: PersonalProfile): string[] | null {
  const retained = new Set(listedAnswers(after).map(answer => answer.key));
  if (!retained.size) return null;
  return listedAnswers(before).map(answer => answer.key).filter(key => !retained.has(key));
}

// A first reset can insert an empty profile and then clear the attempt.
// There is no profile row to lock yet, so order it against a first apply
// on just this user's destination. Ordinary inserts never touch attempts.
export function lockFirstAnswerWrite(tx: Prisma.TransactionClient, userId: string, workspaceId: string | null) {
  return lockSubject(tx, `first-answer:${userId.toLowerCase()}:${workspaceId?.toLowerCase() ?? 'personal'}`);
}

/** Run inside the same transaction as the checked profile edit. Resolve IDs
 * against each pinned form, including inactive branches and closed attempts.
 * Rotate revisions even on empty drafts to reject pending offline writes. */
export async function eraseDraftAnswers(
  tx: Prisma.TransactionClient, userId: string, workspaceId: string | null, keys: string[] | null,
) {
  if (keys?.length === 0) return;
  // The personal review can target workspace overrides. Invalidate that
  // pending selection too, without erasing an unrelated personal draft.
  if (workspaceId) {
    await tx.$executeRaw`
      UPDATE questionnaire_attempts SET application = application - 'personal', updated_at = now()
      WHERE user_id = ${userId}::uuid AND workspace_id IS NULL
        AND lower(application->>'workspaceId') = ${workspaceId.toLowerCase()} AND application ? 'personal'
    `;
  }
  await tx.$executeRaw`
    UPDATE questionnaire_attempts
    SET draft = draft - ARRAY(
          SELECT q->>'id' FROM jsonb_array_elements(publication->'form'->'questions') q
          WHERE ${keys === null} OR q->>'key' = ANY(${keys ?? []}::text[])
        ),
        application = CASE WHEN ${keys === null && !workspaceId} THEN application - 'personal' - 'display'
                           ELSE application - 'personal' END,
        state = CASE state WHEN 'ready-for-review' THEN 'in-progress'
                           WHEN 'applying' THEN 'needs-attention' ELSE state END,
        updated_at = now()
    WHERE user_id = ${userId}::uuid AND workspace_id IS NOT DISTINCT FROM ${workspaceId}::uuid
      AND (${keys === null} OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(publication->'form'->'questions') q
        WHERE q->>'key' = ANY(${keys ?? []}::text[])
      ))
  `;
}
