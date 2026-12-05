import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { SPEAKER_SAMPLE_MAX_TURNS, SPEAKER_SAMPLE_SECONDS } from './voice.constants.js';
import { levelRefusal } from './voice-quality.js';
import { VOICE_SAMPLE_RATE, VoiceEmbeddingService } from './voice.embedding.js';

const run = promisify(execFile);

/** The part of a `MemoSegment` or `NoteSegment` sampling reads; the text and index are not its business. */
export interface SpeakerSegment {
  start: number;
  end: number;
  speaker?: string;
}

/** One label's planned sample: the ranges to cut, and what a usage row would bill for them (#1561, 3.4). */
export interface SpeakerSamplePlan {
  label: string;
  /** Ordered, non-overlapping ranges in seconds, each inside its segment. */
  ranges: Array<{ start: number; end: number }>;
  /** The planned ranges' total duration — what a usage row would bill (3.4). */
  voicedSeconds: number;
}

/** One embedded label, as 3.2 consumes it. */
export interface SpeakerSample {
  label: string;
  embedding: Float32Array;
  voicedSeconds: number;
}

/** Whole milliseconds: the unit the planner compares, trims and floors in, so no float drift decides a range. */
const ms = (seconds: number): number => Math.round(seconds * 1000);

/**
 * The cleanest speech per diarized label, as ranges to cut (#1561, docs/features/89 § Matches): "clean speech"
 * here is a label's longest turns — the doc's own words — because the diarizer already separated the labels, so
 * there is no VAD and no overlap detector to second-guess it.
 *
 * Pure, with three rules that are easy to get subtly wrong. A label under `minSeconds` of voiced audio — the sum
 * of its segments' positive durations, never the span from its first word to its last — gets **no plan**: too
 * little speech is never compared at all. Overlapping segments are made disjoint in time order, the first keeping
 * its seconds and the next losing the shared head, so one label can never yield two cuts over one second. And the
 * chosen turns come back in **time order**, although they were chosen longest-first: concatenating them in length
 * order is what would splice the model's clip at its least natural points. Labels themselves come in the order they
 * first speak — their earliest start, not the order the array happens to list them in.
 */
export function planSpeakerSamples(
  segments: readonly SpeakerSegment[],
  options: { minSeconds: number; maxSeconds?: number; maxTurns?: number },
): SpeakerSamplePlan[] {
  const maxMs = ms(options.maxSeconds ?? SPEAKER_SAMPLE_SECONDS);
  const maxTurns = options.maxTurns ?? SPEAKER_SAMPLE_MAX_TURNS;
  const minMs = ms(options.minSeconds);

  // Group by label, remembering each label's earliest start: a transcript is normally chronological, but the rule
  // is "the order they first speak", so an array that lists a later turn first must not reorder the labels.
  // A segment without a speaker is nobody here — diarization did not attribute it — and a zero, negative or
  // non-finite duration is not speech either (`end > start` rejects NaN too).
  const byLabel = new Map<string, Array<{ start: number; end: number }>>();
  const firstSpoke = new Map<string, number>();
  for (const segment of segments) {
    if (!segment.speaker) continue;
    const start = ms(segment.start);
    const end = ms(segment.end);
    if (!(end > start)) continue;
    const turns = byLabel.get(segment.speaker);
    if (turns) turns.push({ start, end });
    else byLabel.set(segment.speaker, [{ start, end }]);
    const first = firstSpoke.get(segment.speaker);
    if (first === undefined || start < first) firstSpoke.set(segment.speaker, start);
  }

  const plans: SpeakerSamplePlan[] = [];
  for (const [label, turns] of [...byLabel].sort((a, b) => firstSpoke.get(a[0])! - firstSpoke.get(b[0])!)) {
    const voiced = turns.reduce((sum, turn) => sum + (turn.end - turn.start), 0);
    if (voiced < minMs) continue;

    // Adjacent turns stay two ranges; an overlap is clipped, never emitted twice.
    const disjoint: Array<{ start: number; end: number }> = [];
    let cursor = Number.NEGATIVE_INFINITY;
    for (const turn of [...turns].sort((a, b) => a.start - b.start || a.end - b.end)) {
      const start = Math.max(turn.start, cursor);
      if (turn.end <= start) continue;
      disjoint.push({ start, end: turn.end });
      cursor = turn.end;
    }

    // Longest turns first until the audio cap or the turn bound; the turn that reaches the cap is trimmed, so one
    // long monologue cannot overrun the 20 s the model was measured on.
    let remaining = maxMs;
    const chosen: Array<{ start: number; end: number }> = [];
    for (const turn of [...disjoint].sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start)) {
      if (chosen.length >= maxTurns || remaining <= 0) break;
      const length = Math.min(turn.end - turn.start, remaining);
      chosen.push({ start: turn.start, end: turn.start + length });
      remaining -= length;
    }
    chosen.sort((a, b) => a.start - b.start);
    plans.push({
      label,
      ranges: chosen.map((range) => ({ start: range.start / 1000, end: range.end / 1000 })),
      voicedSeconds: chosen.reduce((sum, range) => sum + (range.end - range.start), 0) / 1000,
    });
  }
  return plans;
}

/**
 * A joined sample's level as the enrollment gate measures it (#1576,
 * docs/features/89 § Thresholds): RMS mean and peak, in dBFS.
 *
 * `mean` is the RMS — `20 * log10(sqrt(mean(x²)))` — because
 * `VOICE_SILENT_MEAN_DB` was calibrated on `ffmpeg volumedetect`, whose
 * `mean_volume` is RMS and not the mean absolute value (a 1 kHz sine at 0.0625
 * prints −27.1 dB, where the absolute mean would read −28.0). `max` is
 * `20 * log10(max|x|)`. An empty, all-zero or non-finite sample answers `null`
 * — the same "nothing to read is silent" shape `parseVolume` has — and
 * `levelRefusal` reads that as `sample-silent` rather than handing the model a
 * signature of room noise.
 */
export function pcmLevel(pcm: Float32Array): { mean: number; max: number } | null {
  if (pcm.length === 0) return null;
  let sum = 0;
  let peak = 0;
  for (const value of pcm) {
    if (!Number.isFinite(value)) return null;
    const magnitude = Math.abs(value);
    if (magnitude > peak) peak = magnitude;
    sum += value * value;
  }
  if (peak === 0) return null;
  return { mean: 20 * Math.log10(Math.sqrt(sum / pcm.length)), max: 20 * Math.log10(peak) };
}

/**
 * A diarized label's speech as one embedding, for the matcher 3.2 owns (#1561, docs/features/89 § Matches): plan
 * the label's cleanest turns, cut each out of the recording with `ffmpeg`, concatenate them, embed the result.
 *
 * **Ranges are cut one at a time, never the whole file decoded.** A `MEMO_MAX_MINUTES` recording is 120 minutes,
 * which would be 460 MB of float32 in memory and a worker that times out; the plan bounds the work at 20 s and
 * eight cuts per label.
 *
 * **A skip is not a failure; a missing model is.** A label whose cut fails, whose audio comes back shorter
 * than the transcript claimed, or whose joined sample is silent or clipped (`pcmLevel` against the enrollment
 * gate's own lines, #1576) is left out of the result — the label stays unknown, the doc's fallback, and one bad
 * label never costs the others. But a missing artifact or a failing graph is thrown: a zero vector would count
 * as a match, and a wrong name is worse than "Speaker 2".
 *
 * Nothing here loads `onnxruntime-node` at import: the constructor only holds the embedding service, whose own
 * `embed()` is where the native runtime is imported. Every temp directory is removed on every path.
 */
@Injectable()
export class SpeakerSamplingService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly embedding: VoiceEmbeddingService,
  ) {}

  async sample(file: string, segments: readonly SpeakerSegment[]): Promise<SpeakerSample[]> {
    if (!this.embedding.available()) throw new Error('the voice embedding artifact is not available');
    const minSeconds = this.config.get('SPEAKER_MIN_SECONDS', { infer: true });
    const floor = minSeconds * VOICE_SAMPLE_RATE;
    const samples: SpeakerSample[] = [];
    for (const plan of planSpeakerSamples(segments, { minSeconds })) {
      const pcm = await this.decode(file, plan.ranges).catch(() => null);
      if (!pcm || pcm.length < floor) continue;
      // A silent or clipped sample is not embedded, compared or billed: the
      // label keeps no row and stays unknown (docs/features/89 § Fallback).
      if (levelRefusal(pcmLevel(pcm))) continue;
      // `voicedSeconds` is the planned total — the number 3.4 bills and the floor was checked against — never the
      // count of samples a cut happened to return.
      samples.push({ label: plan.label, embedding: await this.embedding.embed(pcm), voicedSeconds: plan.voicedSeconds });
    }
    return samples;
  }

  /** One label's ranges, decoded and joined in time order. Any failing cut rejects, and `sample` skips that label. */
  private async decode(file: string, ranges: ReadonlyArray<{ start: number; end: number }>): Promise<Float32Array> {
    const chunks: Float32Array[] = [];
    let total = 0;
    for (const range of ranges) {
      const chunk = await this.decodeRange(file, range.start, range.end);
      chunks.push(chunk);
      total += chunk.length;
    }
    const pcm = new Float32Array(total);
    let at = 0;
    for (const chunk of chunks) {
      pcm.set(chunk, at);
      at += chunk.length;
    }
    return pcm;
  }

  /**
   * One planned range as 16 kHz mono float32 PCM, through a throwaway file (`decodeSample`'s shape: `execFile`'s
   * 1 MB default `maxBuffer` would fail a 20 s cut on stdout). Protected so the unit suite can hand in a fake cut
   * and never spawn ffmpeg; the real one is the gated artifact case.
   */
  protected async decodeRange(file: string, start: number, end: number): Promise<Float32Array> {
    const dir = await mkdtemp(join(tmpdir(), 'speaker-cut-'));
    const out = join(dir, 'range.f32');
    try {
      await run(
        'ffmpeg',
        ['-v', 'error', '-ss', String(start), '-t', String(end - start), '-i', file, '-vn', '-ac', '1', '-ar', String(VOICE_SAMPLE_RATE), '-f', 'f32le', out],
        { maxBuffer: 8 * 1024 * 1024 },
      );
      const bytes = await readFile(out);
      if (bytes.byteLength % 4 !== 0) {
        throw new Error(`the cut decoded to ${bytes.byteLength} bytes, not whole float32 samples`);
      }
      const pcm = new Float32Array(bytes.byteLength / 4);
      for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readFloatLE(i * 4);
      return pcm;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
