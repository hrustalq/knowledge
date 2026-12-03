import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { InferenceSession } from 'onnxruntime-node';
import type { Env } from '../config/env.js';
import { VOICE_EMBEDDING_DIM, VOICE_MODEL_DATA_FILE, VOICE_MODEL_FILE } from './voice.constants.js';

const run = promisify(execFile);

/** The graph's input rate and channels (#1412 § Chosen model): 16 kHz mono PCM. */
export const VOICE_SAMPLE_RATE = 16000;
/** One second of 16 kHz audio: below this a file is not an enrollment, whatever ffmpeg read. */
export const VOICE_MIN_DECODED_SAMPLES = VOICE_SAMPLE_RATE;

/** The graph's tensor names, as `scripts/export-voice-model.py` exports them. */
const INPUT_NAME = 'wav';
const OUTPUT_NAME = 'emb';

/**
 * L2-normalise one embedding: unit length, so a stored vector's magnitude never
 * depends on the graph's raw scale. Cosine and the `COSINE` index both ignore
 * scale, but the raw output would make a future re-export silently change every
 * stored vector's magnitude — normalising at the module's edge is what keeps
 * the store independent of the export.
 *
 * A zero (or non-finite) magnitude is an error, not a zero vector: it means the
 * graph returned nothing usable, and a zero vector would match nothing while
 * counting as enrolled.
 */
export function l2Normalise(values: ArrayLike<number>): Float32Array {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += values[i] * values[i];
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new Error('the voice model returned an embedding with no magnitude');
  }
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i] / norm;
  return out;
}

/** Cosine between two vectors of one length; 0 when either has no magnitude. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error(`cosine of vectors of ${a.length} and ${b.length} dimensions`);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * The sample's two halves, in order: the one-voice check embeds each and asks
 * how close they are, so a recording that switches speaker mid-way separates.
 * The odd sample goes to the second half, and an empty half is the caller's
 * problem — `decode` already refuses anything shorter than a second.
 */
export function splitHalves(pcm: Float32Array): [Float32Array, Float32Array] {
  const half = Math.floor(pcm.length / 2);
  return [pcm.slice(0, half), pcm.slice(half)];
}

/**
 * One sample file as 16 kHz mono float32 PCM: `ffmpeg` rewrites it into a
 * throwaway file and the file is read back — never the pipe. `execFile`'s
 * default `maxBuffer` is 1 MB and a 60 s sample is 3.8 MB, so capturing PCM on
 * stdout fails at the last second of a legitimate enrollment; a file has no
 * such ceiling.
 *
 * Everything that is not a usable recording is thrown, never returned as an
 * empty array: an unreadable file, a length that is not whole floats, and
 * fewer samples than `VOICE_MIN_DECODED_SAMPLES` all mean there is no embedding
 * to compute. The directory goes on every path out.
 */
export async function decodeSample(path: string): Promise<Float32Array> {
  const dir = await mkdtemp(join(tmpdir(), 'voice-pcm-'));
  const out = join(dir, 'sample.f32');
  try {
    await run('ffmpeg', ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', String(VOICE_SAMPLE_RATE), '-f', 'f32le', out], {
      maxBuffer: 8 * 1024 * 1024,
    });
    const bytes = await readFile(out);
    if (bytes.byteLength % 4 !== 0) {
      throw new Error(`the sample decoded to ${bytes.byteLength} bytes, not whole float32 samples`);
    }
    const pcm = new Float32Array(bytes.byteLength / 4);
    for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readFloatLE(i * 4);
    if (pcm.length < VOICE_MIN_DECODED_SAMPLES) {
      throw new Error(
        `the sample decoded to ${pcm.length} samples at ${VOICE_SAMPLE_RATE} Hz, fewer than the ${VOICE_MIN_DECODED_SAMPLES} a signature needs`,
      );
    }
    return pcm;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The voice embedding graph, in process (#1403, docs/features/89 § Chosen
 * model): `speechbrain/spkrec-ecapa-voxceleb` exported to ONNX, run through
 * `onnxruntime-node`, one 192-d L2-normalised vector per clip.
 *
 * **Nothing here loads the native runtime at import time.** The module is
 * imported by `AppModule` (through `VoiceModule`) only to answer `available()`
 * for the route's 503, and a 228 MB inference session in the API process for
 * that would be absurd; `embed()` is where `onnxruntime-node` is imported, and
 * only the worker calls it.
 *
 * One memoized `InferenceSession` per process, created on the first `embed()`
 * and kept — a load that rejects is dropped so the next job retries it, the
 * `ensureNoteChunks` shape. Every failure is thrown: a missing artifact is the
 * route's 503, a failed embed is the job's failure, and there is no fallback
 * model, no zero vector and no "best effort".
 */
@Injectable()
export class VoiceEmbeddingService {
  private readonly dir: string;
  private session: Promise<InferenceSession> | null = null;

  constructor(config: ConfigService<Env, true>) {
    // `import.meta.dirname`, not `process.cwd()`: the worker runs with a
    // different cwd than the tests, and `dist/voice/` and `src/voice/` are both
    // two levels under `apps/api`, where the image copies `models/`.
    const configured = config.get('VOICE_MODEL_DIR', { infer: true });
    this.dir = configured ? configured : join(import.meta.dirname, '..', '..', 'models');
  }

  /**
   * Whether the artifact is on disk — nothing more. Both files are required:
   * ORT resolves the external-data weights by the model path, so a graph
   * without them fails to load, and the route must answer 503 rather than
   * accept an enrollment whose job cannot compute a vector.
   */
  available(): boolean {
    return existsSync(join(this.dir, VOICE_MODEL_FILE)) && existsSync(join(this.dir, VOICE_MODEL_DATA_FILE));
  }

  /** One stored sample, decoded to 16 kHz mono PCM. */
  decode(path: string): Promise<Float32Array> {
    return decodeSample(path);
  }

  /**
   * One clip's embedding: the graph's `[1, T]` input, its `[1, 192]` output,
   * normalised before it leaves this method. The session is created on the
   * first call and memoized; a rejected creation stays rejected only until the
   * next caller, which retries it.
   */
  async embed(pcm: Float32Array): Promise<Float32Array> {
    if (pcm.length === 0) throw new Error('the voice model was handed no samples');
    const ort = await import('onnxruntime-node');
    const session = await this.getSession();
    const result = await session.run({ [INPUT_NAME]: new ort.Tensor('float32', pcm, [1, pcm.length]) });
    const output = result[OUTPUT_NAME];
    const data = output?.data;
    if (!(data instanceof Float32Array) || data.length !== VOICE_EMBEDDING_DIM || output?.dims[1] !== VOICE_EMBEDDING_DIM) {
      throw new Error(`the voice model returned ${data instanceof Float32Array ? data.length : 'no'} values, expected ${VOICE_EMBEDDING_DIM}`);
    }
    return l2Normalise(data);
  }

  private getSession(): Promise<InferenceSession> {
    if (!this.session) {
      this.session = this.loadSession();
      // A rejected promise stays rejected for every later caller; dropping it
      // from the field is what makes the next embed a retry.
      void this.session.catch(() => {
        this.session = null;
      });
    }
    return this.session;
  }

  private async loadSession(): Promise<InferenceSession> {
    const ort = await import('onnxruntime-node');
    return ort.InferenceSession.create(join(this.dir, VOICE_MODEL_FILE));
  }
}
