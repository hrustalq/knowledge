import { z } from 'zod';
import {
  CAPABILITY_FAMILIES, CAPABILITY_IDS, DRAFT_METHODOLOGIES, DRAFT_PRESET_KEYS, DRAFT_PRIORITIES,
  type DraftRecommendationRules,
} from '@knowledge/contracts';

const capabilities = z.array(z.enum(CAPABILITY_IDS)).max(CAPABILITY_IDS.length)
  .refine(ids => new Set(ids).size === ids.length);
const groups = z.array(z.enum(CAPABILITY_FAMILIES)).max(CAPABILITY_FAMILIES.length)
  .refine(ids => new Set(ids).size === ids.length);

// Empty selections are valid incomplete work. Every stable identity has
// exactly one definition, even when several groups include the same tool.
export const editRecommendationRules = z.strictObject({
  groups: z.array(z.strictObject({
    family: z.enum(CAPABILITY_FAMILIES), capabilities,
  })).length(CAPABILITY_FAMILIES.length).refine(rows => new Set(rows.map(row => row.family)).size === rows.length),
  presets: z.array(z.strictObject({
    key: z.enum(DRAFT_PRESET_KEYS), groups, capabilities, methodology: z.enum(DRAFT_METHODOLOGIES).nullable(),
  })).length(DRAFT_PRESET_KEYS.length).refine(rows => new Set(rows.map(row => row.key)).size === rows.length),
  priorities: z.array(z.strictObject({
    capabilityId: z.enum(CAPABILITY_IDS), priority: z.enum(DRAFT_PRIORITIES),
  })).length(CAPABILITY_IDS.length).refine(rows => new Set(rows.map(row => row.capabilityId)).size === rows.length),
}) satisfies z.ZodType<DraftRecommendationRules>;
