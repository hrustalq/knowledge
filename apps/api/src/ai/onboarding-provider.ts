import { CAPABILITY_IDS, PROFILE_GOALS, type OnboardingAiResultResponse } from '@knowledge/contracts';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { readCapped } from '../common/read-capped.js';
import { wrapUntrusted } from '../common/untrusted.js';
import type { ResolvedAiConfig } from './ai-config.service.js';
import { estimateTokens, type AiUsageTokens } from './ai-usage.service.js';
import { providerHeaders } from './provider-headers.js';
import { providerFetch } from './provider-endpoint.js';

// Both windows use the database clock AFTER acquiring the singleton lock.
// A config edit (even switching providers) never starts a new budget.
export async function onboardingSpend(db: Prisma.TransactionClient) {
  const [usage] = await db.$queryRaw<{ at: Date; month: Date; cents: number; calls: number }[]>`
    WITH stamp AS (SELECT date_trunc('milliseconds', clock_timestamp()) AS at)
    SELECT at, date_trunc('month', at, 'UTC') AS month,
      CASE WHEN budget_month = date_trunc('month', at, 'UTC') THEN reserved_cents ELSE 0 END AS cents,
      (SELECT COUNT(*)::int FROM onboarding_ai_reservations WHERE reserved_at > at - interval '1 minute') AS calls
    FROM stamp CROSS JOIN onboarding_ai WHERE id = 1`;
  return usage!;
}

const completion = z.object({
  choices: z.array(z.object({
    finish_reason: z.literal('stop'),
    message: z.object({
      content: z.string().max(256), refusal: z.null().optional(),
      tool_calls: z.null().optional(), function_call: z.null().optional(),
    }),
  })).length(1),
});
const goal = z.strictObject({ goal: z.enum(PROFILE_GOALS) });
const tool = z.strictObject({ capabilityId: z.enum(CAPABILITY_IDS) });
const count = z.int().nonnegative().max(2_147_483_647);
const reported = z.object({
  usage: z.object({
    prompt_tokens: count, completion_tokens: count, total_tokens: count,
    prompt_cache_hit_tokens: count.optional(),
    prompt_tokens_details: z.object({ cached_tokens: count.optional() }).nullish(),
    cost: z.number().nonnegative().optional(),
  }),
});

type Connection = Pick<ResolvedAiConfig, 'baseUrl' | 'model' | 'apiKey'> &
  Partial<Pick<ResolvedAiConfig, 'provider' | 'timeoutMs' | 'privateOk' | 'contextLimit' | 'providerLimits'>>;

// One bounded request. The public vocabulary is constant: never disclose
// permissions, existing choices or the workspace's enabled subset in the prompt.
export async function suggestAnswer(
  provider: Connection, data: string, kind: 'goal' | 'tool',
): Promise<{ result: OnboardingAiResultResponse; tokens: AiUsageTokens | null }> {
  const instruction = kind === 'goal'
    ? 'Suggest one onboarding goal. Return only {"goal":"id"} using one of ' + PROFILE_GOALS.join(', ')
    : 'Suggest one tool of interest. Return only {"capabilityId":"id"} using one of ' + CAPABILITY_IDS.join(', ');
  const user = wrapUntrusted(data, 'onboarding', 'brief');
  const promptTokens = estimateTokens(instruction + user);
  // Match assistant preflight for the two plain-text messages. No upstream
  // call means no estimated usage should be charged to this workspace.
  const limit = Math.min(provider.contextLimit || Infinity, provider.providerLimits?.inputLimit || Infinity);
  if (promptTokens > limit) return { result: { status: 'unavailable' }, tokens: null };
  let tokens: AiUsageTokens = { promptTokens, completionTokens: 0, totalTokens: promptTokens, estimated: true };
  const unavailable = () => ({ result: { status: 'unavailable' } as const, tokens });
  try {
    const response = await providerFetch(provider.privateOk ?? false)(provider.baseUrl + '/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(provider.timeoutMs ?? 10_000, 10_000)),
      headers: {
        'Content-Type': 'application/json', ...providerHeaders(provider.provider),
        ...(provider.apiKey && { Authorization: 'Bearer ' + provider.apiKey }),
      },
      body: JSON.stringify({
        model: provider.model, max_tokens: Math.min(64, provider.providerLimits?.outputLimit ?? 64),
        messages: [{ role: 'system', content: instruction }, { role: 'user', content: user }],
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return unavailable();
    }
    const { bytes, whole } = await readCapped(response, 16_384);
    if (!whole) return unavailable();
    const raw: unknown = JSON.parse(new TextDecoder().decode(bytes));
    // Count billed refusals and malformed proposals too, without logging content.
    const usage = reported.safeParse(raw).data?.usage;
    if (usage && usage.total_tokens >= usage.prompt_tokens + usage.completion_tokens && usage.total_tokens > 0) {
      tokens = {
        promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, totalTokens: usage.total_tokens,
        cachedPromptTokens: usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens,
        reportedCost: usage.cost, estimated: false,
      };
    }
    const { choices } = completion.parse(raw);
    const content = choices[0]!.message.content;
    if (tokens.estimated) {
      const completionTokens = estimateTokens(content);
      tokens = { ...tokens, completionTokens, totalTokens: promptTokens + completionTokens };
    }
    const proposal = (kind === 'goal' ? goal : tool).parse(JSON.parse(content));
    return { result: { status: 'suggested', ...proposal }, tokens };
  } catch {
    return unavailable();
  }
}
