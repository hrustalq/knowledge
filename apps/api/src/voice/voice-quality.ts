import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { probeSeconds } from '../speech/audio.js';
import { VOICE_SINGLE_VOICE_MIN } from './voice.constants.js';

const run = promisify(execFile);

/** A sample shorter than this is not enough speech to build one signature from. */
export const VOICE_MIN_SECONDS = 30;
/** A longer one is more than the model needs, and more than the person agreed to hand over. */
export const VOICE_MAX_SECONDS = 60;
/** The upload ceiling the route declares to multer; a minute of any codec is far under it. */
export const VOICE_SAMPLE_MAX_BYTES = 25 * 1024 * 1024;
/** Below this mean level the file holds no speech. */
export const VOICE_SILENT_MEAN_DB = -45;
/** Above this peak the sample is clipped (the rule is `max > -0.1`; exactly −0.1 dB passes). */
export const VOICE_CLIPPED_PEAK_DB = -0.1;

/**
 * Why a sample was refused (#1403, docs/features/89 § Fallback). A stable kebab
 * string rather than prose: the consent screen branches on it and renders
 * `error.voice.*` itself, so the two never have to agree on wording.
 * `consent-version` and `sample-missing` belong to the same vocabulary and are
 * thrown by the service, before these checks run.
 */
export type VoiceRefusalReason =
  | 'sample-too-short'
  | 'sample-too-long'
  | 'sample-silent'
  | 'sample-clipped'
  | 'sample-unreadable';

/**
 * The sample's extension, from the client's filename: lower-cased, `bin` when
 * there is none. Both the object key's last segment and the temp copy's name
 * come from this one rule, and the guard is the point — an extension is a path
 * segment, so anything that is not a short alphanumeric run (`wav`, `mp3`) is
 * replaced rather than sanitised into something that could contain a slash.
 */
export function sampleExtension(filename: string): string {
  const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  return filename.includes('.') && /^[a-z0-9]{1,10}$/.test(ext) ? ext : 'bin';
}

/** The refusal a length earns: 30–60 s inclusive, shorter or longer outside it. */
export function durationRefusal(seconds: number): VoiceRefusalReason | null {
  if (seconds < VOICE_MIN_SECONDS) return 'sample-too-short';
  if (seconds > VOICE_MAX_SECONDS) return 'sample-too-long';
  return null;
}

/**
 * The refusal only the worker can observe (#1557): it needs the embedding, so
 * the route — which never loads the model — can never answer it.
 */
export type VoiceEmbedRefusalReason = 'multiple-voices';

/**
 * The one-voice check's verdict for the cosine between a sample's two halves.
 * One recording of one person keeps its timbre across them; a recording that
 * changes speaker (or splices two) does not. The floor is
 * `VOICE_SINGLE_VOICE_MIN`, measured on the probe's nine clips rather than
 * guessed: the same-speaker floor and the different-speaker ceiling are quoted
 * beside it.
 *
 * A refusal leaves nothing — the caller deletes the row and the sample — so
 * erring this way is safe. The threshold is deliberately not tuned to accept a
 * doubtful sample: the doc's fallback prefers no check to one that refuses real
 * people, which is why it was measured before it shipped.
 */
export function oneVoiceRefusal(score: number): VoiceEmbedRefusalReason | null {
  return score >= VOICE_SINGLE_VOICE_MIN ? null : 'multiple-voices';
}

/**
 * The refusal a measured level earns. Nothing to read is `sample-silent`: a
 * file whose levels ffmpeg cannot print is one it heard nothing in, and the
 * honest answer is a refusal rather than a stored signature of room noise.
 */
export function levelRefusal(level: { mean: number; max: number } | null): VoiceRefusalReason | null {
  if (!level || level.mean < VOICE_SILENT_MEAN_DB) return 'sample-silent';
  if (level.max > VOICE_CLIPPED_PEAK_DB) return 'sample-clipped';
  return null;
}

/**
 * `mean_volume` and `max_volume` out of one `volumedetect` pass — the pure half
 * of the check, in the `speech/audio.ts` `parsePauses` shape: ffmpeg writes its
 * report to stderr and the spec drives the parse without ffmpeg installed. A
 * level it prints as `-inf` (digital silence) is not a number, so the pair is
 * absent and `levelRefusal` reads the file as silent.
 */
export function parseVolume(stderr: string): { mean: number; max: number } | null {
  const read = (field: string) => {
    const match = new RegExp(`${field}:\\s*(-?\\d+(?:\\.\\d+)?)\\s*dB`).exec(stderr);
    return match ? Number(match[1]) : null;
  };
  const mean = read('mean_volume');
  const max = read('max_volume');
  return mean === null || max === null ? null : { mean, max };
}

/** One ffmpeg run, resolved to its stderr: what `volumedetect` reports there. */
export async function volumeDetect(path: string): Promise<string> {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-af', 'volumedetect', '-f', 'null', '-'], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return stderr;
}

/**
 * The recording's length and the refusal it earns. `probe` is `probeSeconds`
 * unless a spec hands its own — the same seam as `measureVolume`'s, so the unit
 * suite proves the unreadable mapping without ffprobe on the runner.
 */
export async function measureDuration(
  path: string,
  probe: (path: string) => Promise<number> = probeSeconds,
): Promise<{ seconds: number | null; reason: VoiceRefusalReason | null }> {
  let seconds: number;
  try {
    seconds = await probe(path);
  } catch {
    return { seconds: null, reason: 'sample-unreadable' };
  }
  return { seconds, reason: durationRefusal(seconds) };
}

/** The sample's level, or null when the pass prints no parsable line. */
export async function measureVolume(
  path: string,
  detect: (path: string) => Promise<string> = volumeDetect,
): Promise<{ mean: number; max: number } | null> {
  return parseVolume(await detect(path));
}

/** The two measurements an upload passes, as one seam: a spec hands its own and never runs ffmpeg. */
export interface VoiceMeasures {
  duration(path: string): Promise<{ seconds: number | null; reason: VoiceRefusalReason | null }>;
  volume(path: string): Promise<{ mean: number; max: number } | null>;
}

/**
 * The quality gate an enrollment passes before anything is written (#1403):
 * duration first, then level, over one throwaway copy of the uploaded bytes —
 * and a refused sample leaves no biometric bytes behind either. The copy exists
 * only because ffprobe and ffmpeg read files, not buffers; the `finally`
 * removes it on every path out.
 *
 * The one-voice check is not here: it compares two halves of the embedding and
 * runs in the worker (#1557), where the model is loaded — `oneVoiceRefusal` is
 * its verdict.
 */
export async function inspectSample(
  sample: { buffer: Uint8Array; filename: string },
  measures: VoiceMeasures = { duration: measureDuration, volume: measureVolume },
): Promise<VoiceRefusalReason | null> {
  const dir = await mkdtemp(join(tmpdir(), 'voice-'));
  const path = join(dir, `sample.${sampleExtension(sample.filename)}`);
  try {
    await writeFile(path, sample.buffer);
    const duration = await measures.duration(path);
    if (duration.reason) return duration.reason;
    return levelRefusal(await measures.volume(path));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The gate the enrollment route injects; it is `inspectSample` and nothing else. */
@Injectable()
export class VoiceQualityService {
  inspect(sample: { buffer: Uint8Array; filename: string }): Promise<VoiceRefusalReason | null> {
    return inspectSample(sample);
  }
}
