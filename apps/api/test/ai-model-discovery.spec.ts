import { describe, expect, it } from 'vitest';
import { parseModelList } from '../src/assistant/model-list.js';

describe('parseModelList', () => {
  it('reads the opencode / models.dev entry: name, limits and price per 1M tokens', () => {
    expect(
      parseModelList([
        {
          id: 'claude-fable-5',
          object: 'model',
          name: 'Claude Fable 5',
          limit: { context: 1_000_000, input: 160_000, output: 128_000 },
          cost: { text: { input: { price: 10, cache: { read: 1, write: 12.5 } }, output: { price: 50 } } },
        },
      ]),
    ).toEqual([
      {
        code: 'claude-fable-5',
        name: 'Claude Fable 5',
        contextLimit: 1_000_000,
        inputLimit: 160_000,
        outputLimit: 128_000,
        pricePromptPerMTok: 10,
        priceCompletionPerMTok: 50,
        priceCachedPerMTok: 1,
      },
    ]);
  });

  it('leaves out what the provider did not send rather than guessing', () => {
    expect(parseModelList([{ id: 'deepseek-chat', object: 'model' }])).toEqual([{ code: 'deepseek-chat' }]);
    // A free model's zero is a price, not an absence.
    expect(parseModelList([{ id: 'free', cost: { text: { input: { price: 71 }, output: { price: 0 } } } }])).toEqual([
      { code: 'free', pricePromptPerMTok: 71, priceCompletionPerMTok: 0 },
    ]);
  });

  it('reads the context window from every shape providers publish it in (#1790)', () => {
    expect(
      parseModelList([
        // gen-api: max_input_tokens / max_output_tokens on the few models it lists them for.
        { id: 'gpt-6-2-sol', max_input_tokens: 1_050_000, max_output_tokens: 128_000 },
        // OpenRouter-style: context_length on the model, or on top_provider.
        { id: 'openrouter-model', context_length: 200_000 },
        { id: 'openrouter-top', top_provider: { context_length: 128_000 } },
        // vLLM: max_model_len.
        { id: 'local-llama', max_model_len: 32_768 },
        // Nothing published: left out, never guessed.
        { id: 'plain', object: 'model', owned_by: 'deepseek' },
      ]),
    ).toEqual([
      { code: 'gpt-6-2-sol', contextLimit: 1_050_000, outputLimit: 128_000 },
      { code: 'local-llama', contextLimit: 32_768 },
      { code: 'openrouter-model', contextLimit: 200_000 },
      { code: 'openrouter-top', contextLimit: 128_000 },
      { code: 'plain' },
    ]);
  });

  it('separates the input ceiling from the window and ignores invalid token counts', () => {
    expect(parseModelList([
      { id: 'a', context_length: 128000, max_input_tokens: 64000, max_tool_calls: 0 },
      { id: 'b', limit: { context: 1e15, input: 1.5, output: 0, tool_result: -1 } },
    ])).toEqual([
      { code: 'a', contextLimit: 128000, inputLimit: 64000, maxToolCalls: 0 },
      { code: 'b' },
    ]);
  });

  it('prefers the opencode limit.context over another shape on the same entry', () => {
    expect(parseModelList([{ id: 'both', limit: { context: 1_000_000, output: 384_000 }, context_length: 8_000 }])).toEqual([
      { code: 'both', contextLimit: 1_000_000, outputLimit: 384_000 },
    ]);
  });

  it('drops duplicates and entries with no usable id, and sorts by code', () => {
    expect(
      parseModelList([
        { id: 'b' },
        { id: 'a' },
        { id: 'a', name: 'second a' },
        { id: '' },
        { name: 'no id' },
        { id: 'x'.repeat(201) },
        null,
        'string',
      ]),
    ).toEqual([{ code: 'a' }, { code: 'b' }]);
  });

  it('answers an empty list for anything that is not an array', () => {
    expect(parseModelList(undefined)).toEqual([]);
    expect(parseModelList({ data: [{ id: 'a' }] })).toEqual([]);
  });
});
