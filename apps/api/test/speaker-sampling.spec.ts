import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/config/env.js';
import { planSpeakerSamples, type SpeakerSegment, SpeakerSamplingService } from '../src/voice/speaker-sampling.js';
import { SPEAKER_SAMPLE_MAX_TURNS, SPEAKER_SAMPLE_SECONDS, VOICE_EMBEDDING_DIM } from '../src/voice/voice.constants.js';
import { cosineSimilarity, VOICE_SAMPLE_RATE, VoiceEmbeddingService } from '../src/voice/voice.embedding.js';

/**
 * #1561: the sampler and per-label embeddings, shipped dark for 3.2.
 *
 * The planner is pure and carries the rules that are easy to get subtly wrong —
 * the floor is a sum and not a span, the longest turns are chosen but returned
 * in time order, an overlap is clipped rather than planned twice. The service is
 * driven against a fake cut so this file needs no ffmpeg; the real ffmpeg cut
 * and the real graph are the one gated case at the bottom, skipped wherever
 * `~/.hermes/artifacts/voice-1557/` is absent (CI).
 *
 * Every fixture is audible: `realCut` marks each cut with an amplitude of
 * `0.1 + start / 1000`, so the joined clip's first sample still proves which
 * range came first, and the other fixtures carry 0.5. A silent fixture would
 * never reach the graph: since #1576 the sampler refuses an all-zero or clipped
 * joined sample before it embeds anything.
 */

const config = (minSeconds = 3) =>
  ({ get: (key: string) => (key === 'SPEAKER_MIN_SECONDS' ? minSeconds : undefined) }) as unknown as ConfigService<Env, true>;

const turn = (start: number, end: number, speaker?: string): SpeakerSegment => ({ start, end, speaker });

const fill = (samples: number, value: number): Float32Array => Float32Array.from({ length: samples }, () => value);

/**
 * A range cut that returns exactly what the transcript claimed, marked by its
 * start at an audible and unclipped level. The mark stays near 0.1 for the whole
 * seconds these cases use, and 0.5 is left well clear of both level lines.
 */
const realCut = async (_file: string, start: number, end: number) =>
  fill(Math.round((end - start) * VOICE_SAMPLE_RATE), 0.1 + start / 1000);

/** Records each `embed` and answers a 192-float unit-ish vector; optionally missing or failing. */
class FakeEmbedding {
  readonly embeds: Array<{ length: number; first: number }> = [];
  constructor(
    private readonly present = true,
    private readonly fails = false,
  ) {}
  available(): boolean {
    return this.present;
  }
  async embed(pcm: Float32Array): Promise<Float32Array> {
    if (this.fails) throw new Error('the voice model returned no embedding');
    this.embeds.push({ length: pcm.length, first: pcm[0] ?? Number.NaN });
    return Float32Array.from({ length: VOICE_EMBEDDING_DIM }, (_, i) => (i === 0 ? 1 : 0));
  }
}

type Cut = (file: string, start: number, end: number) => Promise<Float32Array>;

/** The service with its ffmpeg cut replaced: the unit suite must never spawn a process. */
class TestSampler extends SpeakerSamplingService {
  readonly cuts: Array<[number, number]> = [];
  constructor(
    configService: ConfigService<Env, true>,
    embedding: VoiceEmbeddingService,
    private readonly cut: Cut,
  ) {
    super(configService, embedding);
  }
  protected override decodeRange(file: string, start: number, end: number): Promise<Float32Array> {
    this.cuts.push([start, end]);
    return this.cut(file, start, end);
  }
}

const samplerWith = (
  cut: Cut,
  options: { minSeconds?: number; present?: boolean; fails?: boolean } = {},
): { sampler: TestSampler; embedding: FakeEmbedding } => {
  const embedding = new FakeEmbedding(options.present ?? true, options.fails ?? false);
  const sampler = new TestSampler(config(options.minSeconds ?? 3), embedding as unknown as VoiceEmbeddingService, cut);
  return { sampler, embedding };
};

describe('planSpeakerSamples (#1561)', () => {
  it('plans every label above the floor and leaves a short one out', () => {
    const plans = planSpeakerSamples(
      [
        turn(0, 30), // no speaker: nobody's speech
        turn(0, 6, 'Speaker 1'),
        turn(8, 9, 'Speaker 2'), // 1 s, under the 3 s floor
        turn(10, 15, 'Speaker 1'),
        turn(20, 24, 'Speaker 3'),
      ],
      { minSeconds: 3 },
    );
    expect(plans.map((p) => p.label)).toEqual(['Speaker 1', 'Speaker 3']);
    expect(plans[0]!.ranges).toEqual([
      { start: 0, end: 6 },
      { start: 10, end: 15 },
    ]);
    expect(plans[0]!.voicedSeconds).toBe(11);
    expect(plans[1]!.ranges).toEqual([{ start: 20, end: 24 }]);
  });

  it("measures the floor by the sum of a label's speech, not by its span", () => {
    // 11 s apart, but only 2 s of it is voiced — too little to compare.
    const plans = planSpeakerSamples([turn(0, 1, 'Speaker 1'), turn(10, 11, 'Speaker 1')], { minSeconds: 3 });
    expect(plans).toEqual([]);
  });

  it('keeps labels in the order they first speak, not the order the input lists them', () => {
    // The later turn is listed first: input order would answer Speaker 2 first.
    const plans = planSpeakerSamples([turn(10, 14, 'Speaker 2'), turn(0, 4, 'Speaker 1')], { minSeconds: 3 });
    expect(plans.map((p) => p.label)).toEqual(['Speaker 1', 'Speaker 2']);
  });

  it('takes the longest turns up to the cap and returns them in time order', () => {
    const plans = planSpeakerSamples(
      [turn(0, 5, 'A'), turn(10, 17, 'A'), turn(20, 22, 'A'), turn(30, 45, 'A')],
      { minSeconds: 3, maxSeconds: 20 },
    );
    // 15 s and then the 7 s turn trimmed to the remaining 5 s; length order would start at 30 s.
    expect(plans[0]!.ranges).toEqual([
      { start: 10, end: 15 },
      { start: 30, end: 45 },
    ]);
    expect(plans[0]!.voicedSeconds).toBe(20);
  });

  it('trims the turn that reaches the cap instead of overrunning it', () => {
    const plans = planSpeakerSamples([turn(100, 150, 'A')], { minSeconds: 3, maxSeconds: 20 });
    expect(plans[0]!.ranges).toEqual([{ start: 100, end: 120 }]);
    expect(plans[0]!.voicedSeconds).toBe(20);
  });

  it('stops at the turn bound', () => {
    const turns = Array.from({ length: 12 }, (_, i) => turn(i * 2, i * 2 + 1.5, 'A'));
    const plans = planSpeakerSamples(turns, { minSeconds: 3, maxSeconds: 100, maxTurns: 8 });
    expect(plans[0]!.ranges).toHaveLength(8);
    expect(plans[0]!.ranges[7]).toEqual({ start: 14, end: 15.5 });
  });

  it('never plans two ranges over the same second', () => {
    const plans = planSpeakerSamples(
      [turn(0, 2, 'A'), turn(1, 3, 'A'), turn(2, 2, 'A'), turn(4, 6, 'A')],
      { minSeconds: 3 },
    );
    // The first turn keeps its seconds, the overlapping one loses the shared head, the empty one is nobody.
    expect(plans[0]!.ranges).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 3 },
      { start: 4, end: 6 },
    ]);
    const ranges = plans[0]!.ranges;
    for (let i = 1; i < ranges.length; i++) expect(ranges[i]!.start).toBeGreaterThanOrEqual(ranges[i - 1]!.end);
  });

  it('rounds every range edge to whole milliseconds', () => {
    const plans = planSpeakerSamples([turn(0.0004, 1.0006, 'A'), turn(2.5, 4.0004, 'A')], { minSeconds: 2 });
    expect(plans[0]!.ranges).toEqual([
      { start: 0, end: 1.001 },
      { start: 2.5, end: 4 },
    ]);
    expect(plans[0]!.voicedSeconds).toBeCloseTo(2.501, 10);
  });

  it('defaults to the model’s 20 s clip and eight turns', () => {
    expect(SPEAKER_SAMPLE_SECONDS).toBe(20);
    expect(SPEAKER_SAMPLE_MAX_TURNS).toBe(8);
    expect(planSpeakerSamples([turn(0, 40, 'A')], { minSeconds: 3 })[0]!.voicedSeconds).toBe(20);
    const many = Array.from({ length: 12 }, (_, i) => turn(i * 2, i * 2 + 1.5, 'A'));
    const plans = planSpeakerSamples(many, { minSeconds: 3 });
    expect(plans[0]!.ranges).toHaveLength(8);
    expect(plans[0]!.voicedSeconds).toBe(12);
  });
});

describe('SpeakerSamplingService (#1561)', () => {
  it("joins a label's cuts in time order even though the longest turn was chosen first", async () => {
    const { sampler, embedding } = samplerWith(realCut);
    const samples = await sampler.sample('/recording.opus', [turn(0, 3, 'Speaker 1'), turn(10, 16, 'Speaker 1')]);
    expect(samples).toHaveLength(1);
    expect(samples[0]!.label).toBe('Speaker 1');
    expect(samples[0]!.voicedSeconds).toBe(9);
    // The 6 s turn is chosen first, but the clip starts with the 3 s one: `cuts` is the time order the join follows,
    // and the first sample carries that range's 0.1 mark rather than the 6 s range's 0.11.
    expect(sampler.cuts).toEqual([
      [0, 3],
      [10, 16],
    ]);
    expect(embedding.embeds).toHaveLength(1);
    expect(embedding.embeds[0]!.length).toBe(9 * VOICE_SAMPLE_RATE);
    expect(embedding.embeds[0]!.first).toBeCloseTo(0.1, 4);
  });

  it('skips a label whose decoded audio is under the floor, and embeds the one that is not', async () => {
    const { sampler, embedding } = samplerWith(async (_file, start, end) =>
      fill(start === 0 ? VOICE_SAMPLE_RATE : Math.round((end - start) * VOICE_SAMPLE_RATE), 0.5),
    );
    const samples = await sampler.sample('/recording.opus', [turn(0, 4, 'Speaker 1'), turn(10, 14, 'Speaker 2')]);
    expect(samples.map((s) => s.label)).toEqual(['Speaker 2']);
    expect(embedding.embeds).toEqual([{ length: 4 * VOICE_SAMPLE_RATE, first: 0.5 }]);
  });

  it('skips the label whose cut fails, and costs the others nothing', async () => {
    const { sampler, embedding } = samplerWith(async (_file, start, end) => {
      if (start < 10) throw new Error('ffmpeg read nothing');
      return realCut(_file, start, end);
    });
    const samples = await sampler.sample('/recording.opus', [turn(0, 4, 'Speaker 1'), turn(10, 14, 'Speaker 2')]);
    expect(samples.map((s) => s.label)).toEqual(['Speaker 2']);
    expect(embedding.embeds).toHaveLength(1);
  });

  it('never cuts or embeds a label the planner left under the floor', async () => {
    const { sampler, embedding } = samplerWith(realCut);
    const samples = await sampler.sample('/recording.opus', [turn(0, 2, 'Speaker 1')]);
    expect(samples).toEqual([]);
    expect(sampler.cuts).toEqual([]);
    expect(embedding.embeds).toEqual([]);
  });

  it('throws when the artifact is missing, before decoding anything', async () => {
    const { sampler, embedding } = samplerWith(realCut, { present: false });
    await expect(sampler.sample('/recording.opus', [turn(0, 5, 'Speaker 1')])).rejects.toThrow(/not available/);
    expect(sampler.cuts).toEqual([]);
    expect(embedding.embeds).toEqual([]);
  });

  it('throws when the graph fails, rather than answering a zero vector', async () => {
    const { sampler } = samplerWith(realCut, { fails: true });
    await expect(sampler.sample('/recording.opus', [turn(0, 5, 'Speaker 1')])).rejects.toThrow(/no embedding/);
  });

  it('reports the planned total, not the number of samples a cut happened to return', async () => {
    const { sampler, embedding } = samplerWith(async () => fill(4 * VOICE_SAMPLE_RATE, 0.5), { minSeconds: 2 });
    const [sample] = await sampler.sample('/recording.opus', [turn(5, 7, 'Speaker 1')]);
    expect(sample!.voicedSeconds).toBe(2);
    expect(embedding.embeds[0]!.length).toBe(4 * VOICE_SAMPLE_RATE);
  });
});

/**
 * The real ffmpeg cut and the real graph over the probe's clips (#1561, #1412 §
 * Chosen model). CI has no artifact and no `apps/api/models`, so this suite is
 * skipped there; locally it is the only case that proves the range cut and the
 * 192-d unit vector end to end.
 */
const artifactDir = join(homedir(), '.hermes', 'artifacts', 'voice-1557');
const clips = join(artifactDir, 'clips');
const artifactPresent =
  existsSync(join(artifactDir, 'ecapa.onnx')) &&
  existsSync(join(artifactDir, 'ecapa.onnx.data')) &&
  existsSync(join(clips, 'ru_milena_a.wav')) &&
  existsSync(join(clips, 'ru_milena_b.wav')) &&
  existsSync(join(clips, 'ru_chulsky_a.wav'));

describe.skipIf(!artifactPresent)('the real artifact (#1561)', () => {
  it('turns one 20 s clip with two turns into one 192-d vector, and puts one speaker closer than another', async () => {
    const embedding = new VoiceEmbeddingService({ get: () => artifactDir } as never);
    const sampler = new SpeakerSamplingService(config(3), embedding);
    const transcript = [turn(0, 10, 'Speaker 1'), turn(10, 20, 'Speaker 1')];
    const sampleOf = async (name: string) => {
      const samples = await sampler.sample(join(clips, name), transcript);
      expect(samples).toHaveLength(1);
      expect(samples[0]!.label).toBe('Speaker 1');
      expect(samples[0]!.voicedSeconds).toBe(20);
      expect(samples[0]!.embedding).toHaveLength(VOICE_EMBEDDING_DIM);
      expect(Math.hypot(...samples[0]!.embedding)).toBeCloseTo(1, 5);
      return samples[0]!.embedding;
    };

    const milenaA = await sampleOf('ru_milena_a.wav');
    const milenaB = await sampleOf('ru_milena_b.wav');
    const chulskyA = await sampleOf('ru_chulsky_a.wav');
    const same = cosineSimilarity(milenaA, milenaB);
    const different = cosineSimilarity(milenaA, chulskyA);
    const otherDifferent = cosineSimilarity(milenaB, chulskyA);
    console.log(
      `#1561 cosines: milena_a×milena_b ${same.toFixed(4)}, milena_a×chulsky_a ${different.toFixed(4)}, milena_b×chulsky_a ${otherDifferent.toFixed(4)}`,
    );
    expect(same).toBeGreaterThan(different);
    expect(same).toBeGreaterThan(otherDifferent);
  }, 180_000);
});
