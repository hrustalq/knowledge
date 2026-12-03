import { stat } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  durationRefusal,
  inspectSample,
  levelRefusal,
  measureDuration,
  measureVolume,
  parseVolume,
  sampleExtension,
  VOICE_CLIPPED_PEAK_DB,
  VOICE_MAX_SECONDS,
  VOICE_MIN_SECONDS,
  VOICE_SAMPLE_MAX_BYTES,
  VOICE_SILENT_MEAN_DB,
  type VoiceMeasures,
} from '../src/voice/voice-quality.js';

/**
 * The enrollment sample's two checks (#1403, docs/features/89 § Fallback), driven
 * pure: ffprobe and ffmpeg never run here, the same way `speech/audio.ts`'s
 * `parsePauses` is proven. What is pinned is the exact band (30–60 s inclusive,
 * −45 dB mean, −0.1 dB peak), that a file nothing can be read from is refused
 * rather than stored, that a refused sample short-circuits before the level pass,
 * and that the temp copy never outlives the check.
 */

/** A real ffmpeg `volumedetect` report, stderr and all — the parser's actual input. */
const REPORT = `ffmpeg version 8.0.1 Copyright (c) 2000-2025 the FFmpeg developers
Input #0, wav, from '/tmp/voice-x/sample.wav':
  Duration: 00:00:40.00, bitrate: 256 kb/s
Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 16000 Hz, mono, s16, 256 kb/s
Stream mapping:
  Stream #0:0 -> #0:0 (pcm_s16le (native) -> pcm_s16le (native))
[Parsed_volumedetect_0 @ 0x7f8a1c] mean_volume: -23.5 dB
[Parsed_volumedetect_0 @ 0x7f8a1c] max_volume: -3.0 dB
[Parsed_volumedetect_0 @ 0x7f8a1c] histogram_0db: 0
size=N/A time=00:00:40.01 bitrate=N/A speed= 800x`;

describe('parseVolume', () => {
  it('reads both levels out of an ffmpeg report', () => {
    expect(parseVolume(REPORT)).toEqual({ mean: -23.5, max: -3 });
  });

  it('reads a report that only ffmpeg could print for a silent file as no level at all', () => {
    expect(parseVolume('[Parsed_volumedetect_0 @ 0x1] mean_volume: -inf dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: -inf dB')).toBeNull();
  });

  it('needs both lines: a half report is not a measurement', () => {
    expect(parseVolume('[Parsed_volumedetect_0 @ 0x1] mean_volume: -23.5 dB')).toBeNull();
    expect(parseVolume('no parsable line at all')).toBeNull();
  });
});

describe('durationRefusal', () => {
  it('pins the band and the levels the doc fixes, so a changed constant cannot carry its cases with it', () => {
    expect(VOICE_MIN_SECONDS).toBe(30);
    expect(VOICE_MAX_SECONDS).toBe(60);
    expect(VOICE_SAMPLE_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(VOICE_SILENT_MEAN_DB).toBe(-45);
    expect(VOICE_CLIPPED_PEAK_DB).toBe(-0.1);
  });

  it.each([
    [29.9, 'sample-too-short'],
    [30, null],
    [45, null],
    [60, null],
    [60.001, 'sample-too-long'],
  ])('%s s → %s', (seconds, reason) => {
    expect(durationRefusal(seconds)).toBe(reason);
  });
});

describe('levelRefusal', () => {
  it.each([
    [{ mean: -45.1, max: -3 }, 'sample-silent'],
    [{ mean: -45, max: -3 }, null],
    [{ mean: -20, max: -0.1 }, null],
    [{ mean: -20, max: -0.09 }, 'sample-clipped'],
    [null, 'sample-silent'],
  ])('%o → %s', (level, reason) => {
    expect(levelRefusal(level as { mean: number; max: number } | null)).toBe(reason);
  });
});

describe('measureDuration', () => {
  it('maps a probe that cannot read the file to sample-unreadable, not to a length', async () => {
    await expect(measureDuration('x', async () => Promise.reject(new Error('ffprobe: invalid data')))).resolves.toEqual({
      seconds: null,
      reason: 'sample-unreadable',
    });
  });

  it('passes a length through the band', async () => {
    await expect(measureDuration('x', async () => 12)).resolves.toEqual({ seconds: 12, reason: 'sample-too-short' });
    await expect(measureDuration('x', async () => 42)).resolves.toEqual({ seconds: 42, reason: null });
  });
});

describe('measureVolume', () => {
  it('parses the stderr a detector hands back', async () => {
    await expect(measureVolume('x', async () => REPORT)).resolves.toEqual({ mean: -23.5, max: -3 });
    await expect(measureVolume('x', async () => 'nothing here')).resolves.toBeNull();
  });
});

describe('sampleExtension', () => {
  it.each([
    ['take.wav', 'wav'],
    ['TAKE.WAV', 'wav'],
    ['take', 'bin'],
    ['take.', 'bin'],
    ['../../etc/passwd', 'bin'],
    ['take.wav/../../x', 'bin'],
    ['take.superlongext', 'bin'],
  ])('%s → %s', (name, ext) => {
    expect(sampleExtension(name)).toBe(ext);
  });
});

describe('inspectSample', () => {
  const sample = { buffer: new Uint8Array([1, 2, 3]), filename: 'take.wav' };
  const seen: string[] = [];

  it('short-circuits before the level pass when the length is refused, and leaves no copy', async () => {
    const volume = vi.fn(async () => ({ mean: -20, max: -3 }));
    let path: string | undefined;
    const reason = await inspectSample(sample, {
      duration: async (p) => {
        path = p;
        return { seconds: 5, reason: 'sample-too-short' };
      },
      volume,
    });
    expect(reason).toBe('sample-too-short');
    expect(volume).not.toHaveBeenCalled();
    await expect(stat(path!)).rejects.toThrow(/ENOENT/);
  });

  it('refuses a silent file it measured and passed, and leaves no copy', async () => {
    let path: string | undefined;
    const reason = await inspectSample(sample, {
      duration: async (p) => {
        path = p;
        return { seconds: 40, reason: null };
      },
      volume: async () => ({ mean: -60, max: -20 }),
    });
    expect(reason).toBe('sample-silent');
    await expect(stat(path!)).rejects.toThrow(/ENOENT/);
  });

  it('accepts a good sample and removes the temp copy it wrote', async () => {
    const measures: VoiceMeasures = {
      duration: async (path) => {
        seen.push(path);
        // The bytes are on disk where ffprobe would look, named by the upload's extension.
        await expect(stat(path)).resolves.toMatchObject({ size: 3 });
        expect(path.endsWith('sample.wav')).toBe(true);
        return { seconds: 40, reason: null };
      },
      volume: async () => ({ mean: -20, max: -3 }),
    };
    await expect(inspectSample(sample, measures)).resolves.toBeNull();
    await expect(stat(seen[0]!)).rejects.toThrow(/ENOENT/);
  });
});
