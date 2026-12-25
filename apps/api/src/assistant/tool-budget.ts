import type { AiDiscoveredModel } from '@knowledge/contracts';
import { FALLBACK_TOOL_RESULT_CHARS } from './assistant-tool-types.js';
import type { ResolvedAiConfig } from '../ai/ai-config.service.js';

export interface ToolLimits {
  /** All tools, including UI-only calls, count against an explicit provider cap. */
  calls?: number;
  serverCalls?: number;
  timeMs?: number;
  tokens?: number;
  /** Input room after reserving space for the answer. */
  input?: number;
  result?: number;
}

/** A tool response is input to the next model round. Output is a conservative
 * per-result ceiling only when the model does not specify a tool-result limit. */
export function toolLimits(config: ResolvedAiConfig, model?: AiDiscoveredModel): ToolLimits {
  const window = Math.min(config.contextLimit || Infinity, model?.contextLimit || Infinity);
  const output = model?.outputLimit || Infinity;
  const reserve = Math.min(Math.ceil(window / 10), output);
  let input = model?.inputLimit;
  if (Number.isFinite(window)) input = Math.min(input ?? Infinity, window - reserve);
  return {
    input, result: model?.toolResultLimit || model?.outputLimit,
    calls: model?.maxToolCalls, serverCalls: config.serverToolLimit,
    timeMs: config.turnTimeMs, tokens: config.turnTokenLimit,
  };
}

// Use the context meter's chars/4 estimate for new content. For previous
// rounds the provider's measured usage can be larger (e.g. non-Latin text).
export function resultChars(limits: ToolLimits, used: number, count: number): number {
  const room = limits.input === undefined ? Infinity : Math.max(0, limits.input - used);
  const tokens = Math.min(limits.result || Infinity, Math.floor(room / count));
  // Older compatible endpoints can return only an id. Keep the old guard in that case.
  return Number.isFinite(tokens) ? Math.floor(tokens) * 4 : FALLBACK_TOOL_RESULT_CHARS;
}

/** Preserve the untrusted-content fence and make a partial result explicit. */
export function clipToolResult(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const closing = text.match(/\n<\/[\w-]+>$/)?.[0] ?? '';
  const end = '\n[Tool result truncated]' + closing;
  if (chars <= end.length) return '[truncated]'.slice(0, chars);
  return text.slice(0, chars - end.length).replace(/[\uD800-\uDBFF]$/, '') + end;
}
