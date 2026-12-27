import { z } from 'zod';
import { QUESTIONNAIRE_DEPTHS } from '@knowledge/contracts/onboarding';

export const declineSetupOffer = z.strictObject({ expectedUserId: z.uuid() });
// Older clients send {}. A new personal dialog pins the account it opened for.
export const startPersonalAttempt = declineSetupOffer.partial();
export const startAttempt = z.strictObject({});
export const deleteAttempt = z.strictObject({ revision: z.uuid() });
export const editAttempt = deleteAttempt.extend({
  action: z.enum(['save', 'review', 'skip']),
  depth: z.enum(QUESTIONNAIRE_DEPTHS).optional(),
  cursor: z.string().nullable().optional(),
  // Omitted IDs survive autosave and path switches. Null explicitly clears a value.
  changes: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), z.union([z.string(), z.array(z.string())]).nullable()).optional(),
});
