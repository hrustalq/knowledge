import { BadRequestException, createParamDecorator, type ExecutionContext, type RawBodyRequest } from '@nestjs/common';
import { ApiBody } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import {
  ANSWER_AUDIENCES,
  CAPABILITY_GOALS,
  CAPABILITY_IDS,
  CAPABILITY_INTERESTS,
  EXPERIENCE_DOMAINS,
  EXPERIENCE_LEVELS,
} from '@knowledge/contracts';
import { t } from '../i18n/t.js';

const goals = [...CAPABILITY_GOALS, 'other'] as const;
const experience = z.strictObject({ domain: z.enum(EXPERIENCE_DOMAINS), level: z.enum(EXPERIENCE_LEVELS) });
const choice = z.strictObject({ capabilityId: z.enum(CAPABILITY_IDS), interest: z.enum(CAPABILITY_INTERESTS) });

// PostgreSQL JSONB cannot store NUL or unpaired surrogates.
const text = z.string().trim().min(1).refine(value => !value.includes('\0') && !/\p{Surrogate}/u.test(value));

export const workspaceOverrides = z.strictObject({
  interests: z.array(choice).max(CAPABILITY_IDS.length)
    .refine(items => new Set(items.map(item => item.capabilityId)).size === items.length).optional(),
});

export const personalProfile = workspaceOverrides.extend({
  goals: z.array(z.enum(goals)).max(goals.length).refine(items => new Set(items).size === items.length).optional(),
  experience: z.array(experience).max(EXPERIENCE_DOMAINS.length)
    .refine(items => new Set(items.map(item => item.domain)).size === items.length).optional(),
  responsibilities: text.max(500).optional(),
  preferredMethodology: text.max(120).optional(),
});

export const eraseAnswer = z.strictObject({
  revision: z.uuid(),
  key: z.string().min(1).max(128),
});

export const answerConsent = eraseAnswer.extend({
  audience: z.enum(ANSWER_AUDIENCES),
  targetWorkspaceId: z.uuid().optional(),
  providerAllowed: z.boolean(),
}).refine(input => (input.audience === 'workspace') === !!input.targetWorkspaceId);

export const answerReuse = z.strictObject({
  destination: z.enum(['workspace', 'platform', 'provider']),
  targetWorkspaceId: z.uuid().optional(),
}).refine(input => (input.destination === 'workspace') === !!input.targetWorkspaceId);

// Express turns empty and BOM-only JSON into {}. Require an actual object
// delimiter in the original bytes so only an explicit object can reset answers.
// Express validates the JSON syntax and the schema checks the parsed object.
export const AnswersInput = createParamDecorator((_data: unknown, ctx: ExecutionContext): unknown => {
  const req = ctx.switchToHttp().getRequest<RawBodyRequest<Request>>();
  if (!req.is('application/json') || !req.rawBody?.includes('{')) throw new BadRequestException(t('error.validationFailed'));
  return req.body;
});

// Strict at every depth: the global whitelist would silently strip a supplied
// userId, role or sharing flag and leave a valid-looking replacement.
export function AnswersBody(schema: z.ZodObject) {
  return ApiBody({ schema: z.toJSONSchema(schema, { target: 'openapi-3.0' }) as { type: 'object' } });
}

export function answers<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new BadRequestException(t('error.validationFailed'));
  return result.data;
}
