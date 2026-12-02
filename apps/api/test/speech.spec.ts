import { existsSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChunkTranscript } from '../src/speech/transcript.js';
import { SpeechService } from '../src/speech/speech.service.js';
import { SPEAKER_CHUNK_SECONDS, SPEAKER_OVERLAP_SECONDS } from '../src/speech/audio.js';

/**
 * The shared speech pipeline (#1424): what it pins is that the steps lifted out
 * of `MemosProcessor` still answer exactly as the memo job did — one call per
 * cut, the pieces stitched and numbered, one masker over the whole transcript,
 * and a chunk the server rejects leaving no partial result behind.
 */
vi.mock('../src/speech/audio.js', async (original) => ({
  ...(await original<typeof import('../src/speech/audio.js')>()),
  probeSeconds: vi.fn(async () => 2.39),
  detectPauses: vi.fn(async () => []),
  splitAudio: vi.fn(),
}));
const { splitAudio, detectPauses } = await import('../src/speech/audio.js');
const split = vi.mocked(splitAudio);

/** A speech server's answer to one piece, completed with the piece's own geometry. */
function fake(parts: Array<Partial<ChunkTranscript>>, over: { provider?: string; speakers?: boolean } = {}) {
  const transcribe = vi.fn(async (_path: string, offset: number, duration: number) => ({
    language: null,
    text: '',
    segments: [],
    ...parts.shift()!,
    offset,
    duration,
  }));
  const client = { provider: over.provider ?? 'openai-compatible', model: 'whisper-1', speakers: over.speakers ?? false, transcribe };
  return { service: new SpeechService(client as never), transcribe };
}

/** A `Scribe` piece's words and the spacing between them, as gen-api returns them. */
const say = (speaker: string, at: number, text: string) =>
  text.split(' ').flatMap((word, i) => [
    ...(i ? [{ text: ' ', start: at + i * 0.4 - 0.1, end: at + i * 0.4, type: 'spacing', speaker_id: speaker }] : []),
    { text: word, start: at + i * 0.4, end: at + i * 0.4 + 0.3, type: 'word', speaker_id: speaker },
  ]);

/** The cuts `splitAudio` would make, as the pieces it hands back. */
const pieces = (cuts: number[], seconds: number) =>
  [0, ...cuts].map((offset, i) => ({ path: `/chunks/chunk-${i}.mp3`, offset, duration: (cuts[i] ?? seconds) - offset }));

beforeEach(() => {
  split.mockReset();
  vi.mocked(detectPauses).mockResolvedValue([]);
});

describe('SpeechService', () => {
  it('probes a local file for a caller that enforces its own ceiling', async () => {
    expect(await fake([]).service.probeSeconds('/tmp/source')).toBe(2.39);
  });

  it('cuts at pauses for gen-api, and into overlapping pieces under the measured cap for a server that labels speakers', async () => {
    split.mockImplementation(async (_path, _dir, cuts, seconds) => pieces(cuts, seconds));
    vi.mocked(detectPauses).mockResolvedValue([45, 115]);

    const gen = fake([{ text: 'a' }, { text: 'b' }, { text: 'c' }], { provider: 'gen-api' });
    await gen.service.transcribe({ path: '/tmp/source', seconds: 150, speakers: false });
    expect(detectPauses).toHaveBeenCalledWith('/tmp/source');
    expect(split).toHaveBeenLastCalledWith('/tmp/source', expect.any(String), [45, 105], 150, 0);

    const scribe = fake([{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }], { provider: 'gen-api', speakers: true });
    await scribe.service.transcribe({ path: '/tmp/source', seconds: 4000, speakers: true });
    expect(split).toHaveBeenLastCalledWith('/tmp/source', expect.any(String), [1140, 2280, 3420], 4000, 30);
    expect(scribe.transcribe).toHaveBeenCalledTimes(4);
  });

  it('leaves every speaker piece under the request cap gen-api measured, the overlap counted (#1433)', () => {
    // A later piece starts `SPEAKER_OVERLAP_SECONDS` before its cut, so that is the longest one sent: a constant
    // raised past the measured 1200 s refusal (#1428, a 29 m 17 s recording) fails here, not only on a live run.
    expect(SPEAKER_CHUNK_SECONDS + SPEAKER_OVERLAP_SECONDS).toBeLessThan(1200);
  });

  it('cuts a recording just over the cap in two and carries both voices across the seam (#1433)', async () => {
    // The 29 m 17 s recording of #1428: cut at 1140 s, the second piece reaching 30 s back to 1110 s.
    split.mockResolvedValue([
      { path: '/chunks/chunk-0.mp3', offset: 0, duration: 1140 },
      { path: '/chunks/chunk-1.mp3', offset: 1110, duration: 647 },
    ]);
    const { service, transcribe } = fake([
      { anonymousSpeakers: true, words: [...say('speaker_0', 1131, 'anna'), ...say('speaker_1', 1132, 'boris')] },
      {
        anonymousSpeakers: true,
        words: [
          // In the overlap (local 20–30 s), Scribe calls the two voices the other way round: only the matching can pair them.
          ...say('speaker_1', 21, 'anna'),
          ...say('speaker_0', 22, 'boris'),
          ...say('speaker_1', 40, 'after'),
          ...say('speaker_0', 50, 'later'),
        ],
      },
    ]);
    const { segments } = await service.transcribe({ path: '/tmp/source', seconds: 1757, speakers: true });
    expect(split).toHaveBeenCalledWith('/tmp/source', expect.any(String), [1140], 1757, 30);
    // Two calls, at the seam's own geometry: 1140 s from 0, then 647 s from 1110.
    expect(transcribe.mock.calls.map(([, offset, duration]) => [offset, duration])).toEqual([
      [0, 1140],
      [1110, 647],
    ]);
    // One voice keeps one number on both sides of 1140, though the second piece named it differently.
    expect(segments.map((s) => [s.speaker, s.text, s.start])).toEqual([
      ['Speaker 1', 'anna', 1131],
      ['Speaker 2', 'boris', 1132],
      ['Speaker 1', 'after', 1150],
      ['Speaker 2', 'later', 1160],
    ]);
  });

  it('stitches a Scribe piece and a plain piece into one numbered, offset transcript', async () => {
    split.mockResolvedValue(pieces([12], 20));
    const { service } = fake([
      { language: 'rus', anonymousSpeakers: true, words: say('speaker_0', 1, 'Привет, мир.'), cost: 0.5 },
      { segments: [{ start: 0.5, end: 2, text: 'Продолжаем.' }], cost: 0.25 },
    ]);
    expect(await service.transcribe({ path: '/tmp/source', seconds: 20, speakers: false, voice: (n) => `Голос ${n}` })).toEqual({
      segments: [
        { i: 0, start: 1, end: 1.7, text: 'Привет, мир.', speaker: 'Голос 1' },
        { i: 1, start: 12.5, end: 14, text: 'Продолжаем.' },
      ],
      language: 'rus',
      costMicros: 750_000,
    });
  });

  it('masks an email and a phone spoken twice to one placeholder each, across pieces', async () => {
    split.mockResolvedValue(pieces([60], 120));
    const { service } = fake([
      {
        segments: [
          { start: 0, end: 5, text: 'Почта anna@example.com тут' },
          { start: 5, end: 9, text: 'мой номер +7 999 123-45-67' },
        ],
      },
      {
        segments: [
          { start: 0, end: 4, text: 'Напиши anna@example.com снова' },
          { start: 4, end: 8, text: 'набери +7 999 123-45-67 ещё' },
        ],
      },
    ]);
    const { segments } = await service.transcribe({ path: '/tmp/source', seconds: 120, speakers: false });
    expect(segments.map((s) => s.text)).toEqual([
      'Почта [EMAIL_1] тут',
      'мой номер [PHONE_1]',
      'Напиши [EMAIL_1] снова',
      'набери [PHONE_1] ещё',
    ]);
  });

  it('keeps one number per voice across an overlapping seam (#893)', async () => {
    // Two people around the seam; the second piece reaches back two seconds and calls them the other way round.
    const { service } = fake([
      { anonymousSpeakers: true, words: [...say('speaker_0', 10, 'Anna here'), ...say('speaker_1', 11, 'Boris too')] },
      {
        anonymousSpeakers: true,
        words: [
          ...say('speaker_1', 0.02, 'Anna here'),
          ...say('speaker_0', 1.02, 'Boris too'),
          ...say('speaker_1', 4, 'Anna closes'),
          ...say('speaker_0', 6, 'Boris agrees'),
        ],
      },
    ]);
    split.mockResolvedValue([{ path: '/chunks/chunk-0.mp3', offset: 0, duration: 12 }, { path: '/chunks/chunk-1.mp3', offset: 10, duration: 8 }]);
    const { segments } = await service.transcribe({ path: '/tmp/source', seconds: 18, speakers: false });
    expect(segments.map((s) => [s.speaker, s.text, s.start])).toEqual([
      ['Speaker 1', 'Anna here', 10],
      ['Speaker 2', 'Boris too', 11.02],
      ['Speaker 1', 'Anna closes', 14],
      ['Speaker 2', 'Boris agrees', 16],
    ]);
  });

  it('makes one speech call per cut and sums what the server charged', async () => {
    split.mockImplementation(async (_path, _dir, cuts, seconds) => pieces(cuts, seconds));
    const { service, transcribe } = fake([{ cost: 0.5, text: 'ok' }, { cost: 0.25, text: 'ok' }, { cost: 0.25, text: 'ok' }]);
    const result = await service.transcribe({ path: '/tmp/source', seconds: 1300, speakers: false });
    expect(split).toHaveBeenCalledWith('/tmp/source', expect.any(String), [600, 1200], 1300, 0);
    expect(transcribe).toHaveBeenCalledTimes(3);
    expect(result.segments.map((s) => s.start)).toEqual([0, 600, 1200]);
    expect(result.costMicros).toBe(1_000_000);
  });

  it('returns no cost when one piece did not report one', async () => {
    split.mockImplementation(async (_path, _dir, cuts, seconds) => pieces(cuts, seconds));
    const { service } = fake([{ cost: 0.5, text: 'ok' }, { text: 'ok' }, { cost: 0.25, text: 'ok' }]);
    const bill: { costMicros: number | null } = { costMicros: 0 };
    const { costMicros } = await service.transcribe({ path: '/tmp/source', seconds: 1300, speakers: false, bill });
    expect(costMicros).toBeNull();
    expect(bill.costMicros).toBeNull();
  });

  it('leaves the bill so far when a later piece fails (#793)', async () => {
    split.mockImplementation(async (_path, _dir, cuts, seconds) => pieces(cuts, seconds));
    let calls = 0;
    const transcribe = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw new Error('speech server refused');
      return { offset: 0, duration: 600, language: null, text: 'ok', segments: [], cost: 0.5 };
    });
    const service = new SpeechService({ provider: 'openai-compatible', model: 'whisper-1', speakers: false, transcribe } as never);
    const bill: { costMicros: number | null } = { costMicros: 0 };
    await expect(service.transcribe({ path: '/tmp/source', seconds: 1300, speakers: false, bill })).rejects.toThrow('speech server refused');
    expect(bill.costMicros).toBe(500_000);
  });

  it('rejects when a piece does, with no partial result and no chunk dir left behind', async () => {
    split.mockImplementation(async (_path, _dir, cuts, seconds) => pieces(cuts, seconds));
    let calls = 0;
    const transcribe = vi.fn(async () => {
      if (calls++) throw new Error('speech server refused');
      return { offset: 0, duration: 600, language: null, text: 'ok', segments: [] };
    });
    const service = new SpeechService({ provider: 'openai-compatible', model: 'whisper-1', speakers: false, transcribe } as never);
    await expect(service.transcribe({ path: '/tmp/source', seconds: 1300, speakers: false })).rejects.toThrow('speech server refused');
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(existsSync(split.mock.calls.at(-1)![1])).toBe(false);
  });
});
