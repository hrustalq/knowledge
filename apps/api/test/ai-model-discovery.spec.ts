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
