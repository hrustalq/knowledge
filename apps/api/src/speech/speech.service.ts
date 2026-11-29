import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { SPEAKER_CHUNK_SECONDS, SPEAKER_OVERLAP_SECONDS, detectPauses, fixedCuts, pauseCuts, probeSeconds, splitAudio } from './audio.js';
import { stitchTranscript, type ChunkTranscript, type SpeechSegment } from './transcript.js';
import { TranscriptionClient } from './transcription.client.js';

export interface SpeechRequest {
  /** A local audio file; the caller owns the temp dir and removes it. */
  path: string;
  /** The probed length, seconds. Passed in so a failed attempt can still be billed. */
  seconds: number;
  /** Whether the configured server labels speakers — it changes how the file is cut. */
  speakers: boolean;
  /** Names the n-th anonymous voice, in the caller's language. */
  voice?: (n: number) => string;
  /** Awaited after each chunk lands, so the caller can show progress. */
  onProgress?: () => Promise<void>;
  /**
   * A box for the running bill: the service writes what the server has charged
   * so far into it after every chunk, so a caller whose later chunk fails still
   * records the pieces that were answered. Zero means nothing has been billed
   * (a file refused before the first chunk), null that a chunk never said.
   */
  bill?: { costMicros: number | null };
}

export interface SpeechResult {
  /** Masked, stitched, numbered from 0. */
  segments: SpeechSegment[];
  language: string | null;
  /** Sum of what the server billed when every chunk reported it; null otherwise. */
  costMicros: number | null;
}

/**
 * The speech steps both memos and notes need, and nothing about either (#1424):
 * one local audio file in, a masked and stitched transcript out. It writes no
 * row, reads no setting and never sees the caller's ceiling — the caller owns
 * the download, the minute limit, the usage row and the failure message, so a
 * notes job and a memo job can share the work and keep their own policy.
 */
@Injectable()
export class SpeechService {
  /** The configured server's provider, model and whether it labels speakers. */
  readonly provider: TranscriptionClient['provider'];
  readonly model: string;
  readonly speakers: boolean;

  constructor(private readonly stt: TranscriptionClient) {
    this.provider = this.stt.provider;
    this.model = this.stt.model;
    this.speakers = this.stt.speakers;
  }

  /**
   * A local file's length in seconds, from ffprobe. Exposed so a caller can
   * enforce its own ceiling and bill a failed attempt without importing the
   * ffprobe helper itself; a file with no readable duration throws rather than
   * reporting zero.
   */
  probeSeconds(path: string): Promise<number> {
    return probeSeconds(path);
  }

  /**
   * Cuts the file the way the configured server needs, transcribes one piece
   * per cut, and returns the pieces stitched into one transcript and masked by
   * a single masker — so a value said twice keeps one placeholder. The chunk
   * temp dir is its own, made beside the source and removed whatever happens;
   * a chunk the server rejects propagates as-is, with no partial result. A
   * `costMicros` is returned only when every piece reported a cost: a partial
   * sum would read as the whole bill.
   */
  async transcribe(request: SpeechRequest): Promise<SpeechResult> {
    const { path, seconds, speakers } = request;
    const dir = await mkdtemp(join(dirname(path), 'speech-'));
    try {
      // gen-api returns no timestamps (#584), so its pieces are short and end at pauses.
      // A server that tells speakers apart gets the recording whole when it can (#878): its labels are per request.
      const cuts = speakers
        ? fixedCuts(seconds, SPEAKER_CHUNK_SECONDS)
        : this.provider === 'gen-api'
          ? pauseCuts(await detectPauses(path), seconds)
          : fixedCuts(seconds);
      const chunks: ChunkTranscript[] = [];
      let cost: number | null = 0;
      // Speaker pieces overlap, so one person keeps one number across them (#893).
      for (const chunk of await splitAudio(path, dir, cuts, seconds, speakers ? SPEAKER_OVERLAP_SECONDS : 0)) {
        const part = await this.stt.transcribe(chunk.path, chunk.offset, chunk.duration);
        cost = cost === null || part.cost === undefined ? null : cost + part.cost;
        if (request.bill) request.bill.costMicros = micros(cost);
        chunks.push(part);
        await request.onProgress?.();
      }
      const { segments, language } = stitchTranscript(chunks, request.voice ?? ((n) => `Speaker ${n}`));
      return { segments, language, costMicros: micros(cost) };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** Rubles as the micros a usage row stores; null stays unknown. */
const micros = (cost: number | null) => (cost === null ? null : Math.round(cost * 1_000_000));
