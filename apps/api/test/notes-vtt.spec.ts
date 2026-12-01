import { describe, expect, it } from 'vitest';
import { parseVtt } from '../src/notes/notes-vtt.js';

/**
 * The shared WebVTT reader (#1491, moved out of `zoom/zoom-events.ts` by
 * #1493): both the Zoom `TRANSCRIPT` file and a `.vtt` shared in Slack parse
 * through this one function, so the cases live here rather than beside either
 * adapter.
 */

const VTT = [
  'WEBVTT',
  'Kind: captions',
  '',
  'NOTE a comment block is not a cue',
  '',
  '00:00:00.000 --> 00:00:02.500 align:start position:0%',
  '<v Host>Welcome everyone.',
  '',
  '00:00:03.000 --> 00:00:05.250',
  'Second line',
  'continues here.',
  '',
].join('\n');

describe('parseVtt (#1493)', () => {
  it('keeps cue boundaries in seconds and the voice, and drops headers, settings and empty cues', () => {
    expect(parseVtt(VTT)).toEqual([
      { i: 0, start: 0, end: 2.5, text: 'Welcome everyone.', speaker: 'Host' },
      { i: 1, start: 3, end: 5.25, text: 'Second line continues here.' },
    ]);
  });

  it('accepts the MM:SS clock and an empty cue leaves no hole in the indexes', () => {
    const vtt = ['WEBVTT', '', '00:05.000 --> 00:07.000', 'first', '', '00:08.000 --> 00:09.000', '   ', '', '00:10.000 --> 00:12.000', 'third', ''].join('\n');
    expect(parseVtt(vtt)).toEqual([
      { i: 0, start: 5, end: 7, text: 'first' },
      { i: 1, start: 10, end: 12, text: 'third' },
    ]);
  });

  it('answers nothing for a file that is not a transcript', () => {
    expect(parseVtt('WEBVTT\n\nNOTE no cues here\n')).toEqual([]);
    expect(parseVtt('')).toEqual([]);
  });
});
