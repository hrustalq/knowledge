import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Ten minutes of 16 kHz mono mp3 at 32 kbit/s is ≈ 2.4 MB, far under any server's upload cap. */
export const CHUNK_SECONDS = 600;

/**
 * The longest piece for a server that returns text without timestamps
 * (gen-api's `gen-stt`, #584): each piece is one segment, so this is how
 * finely a proposal can point into the recording.
 */
export const SHORT_CHUNK_SECONDS = 60;
/**
 * A piece for a server that tells speakers apart (#878): its labels mean
 * something only inside one request, so a recording goes whole as far as the
 * server allows. gen-api's `speech-to-text` refuses any request over 1200 s —
 * measured on #1428: a 29 m 17 s recording answered HTTP 200 with a duration
 * refusal and `cost` 0 — so pieces are cut 60 s under that cap (#1433), and
 * with the overlap below no later piece is over 1170 s. 19 minutes at
 * 32 kbit/s is about 4.4 MiB.
 */
export const SPEAKER_CHUNK_SECONDS = 1140;
/**
 * How far each later speaker piece reaches back into the one before (#893):
 * both transcribe these seconds, which is how `stitchTranscript` tells which
 * of the new piece's voices is which of the old one's.
 */
export const SPEAKER_OVERLAP_SECONDS = 30;

/** The recording's length, from its container — what the length ceiling is enforced on. */
export async function probeSeconds(path: string): Promise<number> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    path,
  ]);
  const seconds = Number(stdout.trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('ffprobe found no audio duration');
  return seconds;
}

/** Cut every `CHUNK_SECONDS`: for a server that times its own segments. */
export function fixedCuts(seconds: number, every = CHUNK_SECONDS): number[] {
  const cuts: number[] = [];
  for (let at = every; at < seconds; at += every) cuts.push(at);
  return cuts;
}

/** The middle of every pause ffmpeg's `silencedetect` hears, in order. */
export async function detectPauses(path: string): Promise<number[]> {
  const { stderr } = await run(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', path, '-af', 'silencedetect=noise=-30dB:d=0.3', '-f', 'null', '-'],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  return parsePauses(stderr);
}

export function parsePauses(log: string): number[] {
  const pauses: number[] = [];
  let start: number | null = null;
  for (const [, kind, value] of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    if (kind === 'start') start = Math.max(0, Number(value));
    else if (start !== null) {
      pauses.push((start + Number(value)) / 2);
      start = null;
    }
  }
  return pauses;
}

/**
 * Cut points no more than `max` apart, each at the latest pause in the second
 * half of its window, so a piece ends between words; a window with no pause
 * is cut hard at `max`.
 */
export function pauseCuts(pauses: number[], seconds: number, max = SHORT_CHUNK_SECONDS): number[] {
  const cuts: number[] = [];
  let from = 0;
  while (seconds - from > max) {
    const [half, end] = [from + max / 2, from + max];
    from = pauses.filter((p) => p > half && p <= end).at(-1) ?? end;
    cuts.push(from);
  }
  return cuts;
}

/**
 * Normalise to 16 kHz mono mp3 and cut at `cuts`, in order, with each piece's
 * offset into the recording and its length. Any input ffmpeg reads works, so
 * the speech server only ever sees one format. With an `overlap`, every piece
 * after the first starts that many seconds before its cut (#893).
 */
export async function splitAudio(
  input: string,
  dir: string,
  cuts: number[],
  seconds: number,
  overlap = 0,
): Promise<Array<{ path: string; offset: number; duration: number }>> {
  const normalise = ['-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k'];
  if (overlap > 0 && cuts.length) {
    // The segment muxer cannot overlap, so each piece is its own read: a long recording has few of them.
    const pieces = [0, ...cuts].map((cut, index) => {
      const offset = index ? Math.max(0, cut - overlap) : 0;
      return { path: join(dir, `chunk-${String(index).padStart(4, '0')}.mp3`), offset, duration: (cuts[index] ?? seconds) - offset };
    });
    for (const piece of pieces) {
      await run('ffmpeg', ['-v', 'error', '-ss', String(piece.offset), '-t', String(piece.duration), '-i', input, ...normalise, piece.path]);
    }
    return pieces;
  }
  await run(
    'ffmpeg',
    [
      '-v', 'error',
      '-i', input,
      ...normalise,
      '-f', 'segment',
      // With neither flag the segment muxer cuts every 2 s.
      ...(cuts.length ? ['-segment_times', cuts.join(',')] : ['-segment_time', String(Math.ceil(seconds) + 1)]),
      '-reset_timestamps', '1',
      join(dir, 'chunk-%04d.mp3'),
    ],
  );
  const offsets = [0, ...cuts];
  const names = (await readdir(dir)).filter((n) => /^chunk-\d{4}\.mp3$/.test(n)).sort();
  return names.map((name, index) => ({
    path: join(dir, name),
    offset: offsets[index]!,
    duration: (offsets[index + 1] ?? seconds) - offsets[index]!,
  }));
}
