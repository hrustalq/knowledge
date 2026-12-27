import { PROFILE_GOALS, type OnboardingAiResultResponse } from '@knowledge/contracts';
import type { OnboardingAi, Prisma } from '@prisma/client';
import { z } from 'zod';
import { readCapped } from '../common/read-capped.js';
import { wrapUntrusted } from '../common/untrusted.js';
import { providerFetch } from './provider-endpoint.js';

// Both windows use the database clock AFTER acquiring the singleton lock.
// A config edit (even switching providers) never starts a new budget.
export async function onboardingSpend(db: Prisma.TransactionClient) {
  const [usage] = await db.$queryRaw<{ at: Date; cents: number; calls: number }[]>`
    WITH stamp AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS at)
    SELECT at, COALESCE(SUM(cents) FILTER (WHERE reserved_at >= date_trunc('month', at, 'UTC')), 0)::float8 AS cents,
      COUNT(cents) FILTER (WHERE reserved_at > at - interval '1 minute')::int AS calls
    FROM stamp LEFT JOIN onboarding_ai_reservations
      ON reserved_at >= LEAST(date_trunc('month', at, 'UTC'), at - interval '1 minute')
    GROUP BY at`;
  return usage!;
}

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.literal('stop'),
    message: z.object({ content: z.string().max(256), refusal: z.null().optional() }),
  })).length(1),
});
const suggestion = z.strictObject({ goal: z.enum(PROFILE_GOALS) });

// One bounded classification only. Never forward upstream errors, free text,
// tool calls or credentials into the questionnaire or the logs.
export async function suggestGoal(
  provider: Pick<OnboardingAi, 'baseUrl' | 'model'>, apiKey: string, data: string,
): Promise<OnboardingAiResultResponse> {
  try {
    const response = await providerFetch(false)(provider.baseUrl + '/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: provider.model, max_tokens: 64,
        messages: [
          { role: 'system', content: 'Suggest one onboarding goal. Return only {"goal":"id"} using one of ' + PROFILE_GOALS.join(', ') },
          { role: 'user', content: wrapUntrusted(data, 'onboarding', 'brief') },
        ],
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { status: 'unavailable' };
    }
    const { bytes, whole } = await readCapped(response, 16_384);
    if (!whole) return { status: 'unavailable' };
    const { choices } = completion.parse(JSON.parse(new TextDecoder().decode(bytes)));
    const { goal } = suggestion.parse(JSON.parse(choices[0]!.message.content));
    return { status: 'suggested', goal };
  } catch {
    return { status: 'unavailable' };
  }
}
