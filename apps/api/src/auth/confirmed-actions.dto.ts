import { isProfileText, SETUP_ACTIONS, SETUP_CONNECTIONS, SUPPORTED_LOCALES } from '@knowledge/contracts';
import { z } from 'zod';
import { workspaceOverrides } from './personalization.dto.js';

const name = z.string().trim().min(1).max(120).refine(isProfileText);
const personal = workspaceOverrides.extend({
  profileRevision: z.uuid().nullable(),
  overrideRevision: z.uuid().nullable(),
  theme: z.enum(['system', 'light', 'dark']).optional(),
  density: z.enum(['compact', 'spacious']).optional(),
  guidance: z.enum(['steps', 'hints', 'minimal']).optional(),
}).refine(p => !!(p.interests?.length || p.theme || p.density || p.guidance));

const project = z.strictObject({
  name,
  start: z.enum(['blank', 'import', 'freeform', 'blueprint']),
  contents: z.strictObject({
    key: name.refine(key => key !== 'blank'),
    locale: z.enum(SUPPORTED_LOCALES),
    reviewedBlueprint: z.record(z.string(), z.unknown()),
  }).optional(),
}).refine(p => (p.start === 'blueprint') === !!p.contents);

const target = z.uuid().nullable();
export const confirmActions = z.strictObject({
  revision: z.uuid(), workspaceId: target,
  workspace: z.strictObject({ name }).optional(),
  personal: personal.optional(),
  project: project.optional(),
  connections: z.array(z.enum(SETUP_CONNECTIONS)).min(1).max(SETUP_CONNECTIONS.length)
    .refine(ids => new Set(ids).size === ids.length).optional(),
}).refine(input => !!(input.workspace || input.personal || input.project || input.connections))
  .refine(input => input.workspaceId ? !input.workspace : !input.project && !input.personal?.overrideRevision);

export const actionStep = z.strictObject({
  revision: z.uuid(), workspaceId: target.optional(), action: z.enum(SETUP_ACTIONS), operation: z.enum(['run', 'skip']),
});
export type Step = z.infer<typeof actionStep>;
export type Confirmation = z.infer<typeof confirmActions>;
