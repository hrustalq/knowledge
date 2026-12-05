import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VOICE_EMBEDDING_DIM, VOICE_MODEL_DATA_FILE, VOICE_MODEL_FILE, VOICE_SINGLE_VOICE_MIN } from '../src/voice/voice.constants.js';
import { cosineSimilarity, l2Normalise, splitHalves, VoiceEmbeddingService } from '../src/voice/voice.embedding.js';
import { oneVoiceRefusal } from '../src/voice/voice-quality.js';

/**
 * #1557: the embedding's pure parts, and the artifact gate.
 *
 * Nothing here needs `onnxruntime-node` or ffmpeg: normalise, cosine, the half
 * split, the one-voice threshold and `available()` are all file-and-arithmetic
 * work. The real graph is one case at the bottom, skipped unless the exported
 * artifact is on disk — CI has no `apps/api/models`, and only the deployment
 * image does.
 */

const service = (dir = '') => new VoiceEmbeddingService({ get: () => dir } as never);

describe('l2Normalise', () => {
  it('keeps the direction and makes the length exactly one', () => {
    const out = l2Normalise([3, 4]);
    expect(out[0]).toBeCloseTo(0.6, 6);
    expect(out[1]).toBeCloseTo(0.8, 6);
    expect(Math.hypot(...out)).toBeCloseTo(1, 5);
    // Scale is irrelevant to cosine, and this is what keeps a re-export from
    // silently changing every stored vector's magnitude.
    expect(Array.from(l2Normalise([30, 40]))).toEqual(Array.from(out));
  });

  it('refuses a vector with no magnitude, and one that is not finite', () => {
    expect(() => l2Normalise([0, 0, 0])).toThrow(/no magnitude/);
    expect(() => l2Normalise([Number.NaN, 1])).toThrow(/no magnitude/);
  });
});

describe('cosineSimilarity', () => {
  it('is 1 for one direction, 0 for orthogonal ones and symmetric', () => {
    expect(cosineSimilarity(Float32Array.from([1, 2, 3]), Float32Array.from([2, 4, 6]))).toBeCloseTo(1, 12);
    expect(cosineSimilarity(Float32Array.from([1, 0]), Float32Array.from([0, 1]))).toBeCloseTo(0, 12);
    expect(cosineSimilarity(Float32Array.from([1, 0, 0]), Float32Array.from([-1, 0, 0]))).toBeCloseTo(-1, 12);
  });

  it('refuses vectors of different lengths and answers 0 for a zero one', () => {
    expect(() => cosineSimilarity(Float32Array.from([1]), Float32Array.from([1, 2]))).toThrow(/dimensions/);
    expect(cosineSimilarity(Float32Array.from([0, 0]), Float32Array.from([1, 1]))).toBe(0);
  });
});

describe('splitHalves', () => {
  it('splits in order, so the two halves are the recording as it played', () => {
    const [first, second] = splitHalves(Float32Array.from([1, 2, 3, 4]));
    expect(Array.from(first)).toEqual([1, 2]);
    expect(Array.from(second)).toEqual([3, 4]);
  });

  it('gives an odd sample its extra frame to the second half, and loses nothing', () => {
    const pcm = Float32Array.from([1, 2, 3, 4, 5]);
    const [first, second] = splitHalves(pcm);
    expect(Array.from(first)).toEqual([1, 2]);
    expect(Array.from(second)).toEqual([3, 4, 5]);
    expect(Array.from(first).concat(Array.from(second))).toEqual(Array.from(pcm));
  });

  it('returns copies, not views: embedding a half cannot touch the whole', () => {
    const pcm = Float32Array.from([1, 2, 3, 4]);
    const [first] = splitHalves(pcm);
    first[0] = 99;
    expect(pcm[0]).toBe(1);
  });
});

describe('the one-voice check (#1557)', () => {
  it('sits inside the gap the probe measured, not at one of its edges', () => {
    // The measurement, quoted: the lowest same-speaker half-cosine and the
    // highest different-speaker one across the nine clips and their splices.
    const lowestSame = 0.7835;
    const highestDifferent = 0.2842;
    expect(VOICE_SINGLE_VOICE_MIN).toBeGreaterThan(highestDifferent);
    expect(VOICE_SINGLE_VOICE_MIN).toBeLessThan(lowestSame);
    // The middle of that gap, so neither population is a coin flip.
    expect(Math.abs(VOICE_SINGLE_VOICE_MIN - (lowestSame + highestDifferent) / 2)).toBeLessThan(0.05);
  });

  it('accepts a score at the floor and refuses anything below it', () => {
    expect(oneVoiceRefusal(VOICE_SINGLE_VOICE_MIN)).toBeNull();
    expect(oneVoiceRefusal(0.99)).toBeNull();
    expect(oneVoiceRefusal(VOICE_SINGLE_VOICE_MIN - 1e-9)).toBe('multiple-voices');
    expect(oneVoiceRefusal(0.2842)).toBe('multiple-voices');
  });
});

describe('available(): the artifact, and nothing else', () => {
  let dir: string | null = null;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = null;
  });

  it('is false for a directory with nothing in it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'voice-model-'));
    expect(service(dir).available()).toBe(false);
    expect(existsSync(join(dir, VOICE_MODEL_FILE))).toBe(false);
  });

  it('needs both files: the graph alone cannot load, because ORT resolves the weights beside it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'voice-model-'));
    await writeFile(join(dir, VOICE_MODEL_FILE), 'graph');
    expect(service(dir).available()).toBe(false);
    await writeFile(join(dir, VOICE_MODEL_DATA_FILE), 'weights');
    expect(service(dir).available()).toBe(true);
  });

  it('reads VOICE_MODEL_DIR, so a build stage output can be pointed at without moving it', async () => {
    dir = await mkdtemp(join(tmpdir(), 'voice-model-'));
    await writeFile(join(dir, VOICE_MODEL_FILE), 'graph');
    await writeFile(join(dir, VOICE_MODEL_DATA_FILE), 'weights');
    // The default directory has no such pair on a CI runner; the configured one does.
    expect(service(dir).available()).toBe(true);
    expect(service(join(dir, 'missing')).available()).toBe(false);
  });
});

/**
 * The real graph, over a synthetic tone: it proves the module's contract — the
 * `[1, T]` input, the `[1, 192]` output, the normalisation — without clips or
 * ffmpeg. Skipped wherever `apps/api/models` does not exist (CI), and the
 * deployment image builds the pair in.
 */
const modelDir = join(import.meta.dirname, '..', 'models');
const modelPresent = existsSync(join(modelDir, VOICE_MODEL_FILE)) && existsSync(join(modelDir, VOICE_MODEL_DATA_FILE));

describe.skipIf(!modelPresent)('the real graph', () => {
  it('turns a 3 s tone into 192 unit-length floats, deterministically', async () => {
    const real = service();
    expect(real.available()).toBe(true);
    const pcm = Float32Array.from({ length: 48_000 }, (_, i) => Math.sin((2 * Math.PI * 220 * i) / 16_000) * 0.1);
    const first = await real.embed(pcm);
    expect(first).toHaveLength(VOICE_EMBEDDING_DIM);
    expect(Math.hypot(...first)).toBeCloseTo(1, 5);
    // The same input is the same vector: nothing in the module is random.
    expect(cosineSimilarity(first, await real.embed(pcm))).toBeCloseTo(1, 6);
  }, 120_000);
});
