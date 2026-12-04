import { describe, expect, it } from 'vitest';
import type { SpeakerMatch } from '@knowledge/contracts';
import { identifiedSpeakers, isNumberedVoice, resolveSpeakers, speakerLabels, speakerRoster, type SpeakerRoster } from '../src/memos/speakers.js';
import { memoPrompt } from '../src/agents/memo.js';

const members = new Map([
  ['u-eldar', 'Eldar Khrustalev'],
  ['u-anna', 'Anna Petrova'],
  ['u-anna2', 'Anna Sidorova'],
  // A display name equal to a numbered label: the label is a number, not a name.
  ['u-speaker', 'Speaker 1'],
]);

/**
 * The shipped `SPEAKER_AUTO_*` defaults are `1.0`/`1.0` — auto off — and phase 5
 * is what moves them. These cases probe the line at 0.85 cosmos and a 0.1 lead,
 * a plausible real-call pair, so a row may sit on either side of it.
 */
const thresholds = { auto: 0.85, margin: 0.1 };
const at = '2026-12-03T12:00:00.000Z';
const row = (
  label: string,
  userId: string,
  evidence: SpeakerMatch['evidence'],
  confidence: number | null = null,
  margin: number | null = null,
): SpeakerMatch => ({
  label,
  userId,
  confidence,
  margin,
  model: evidence === 'voice' ? 'speechbrain/spkrec-ecapa-voxceleb' : null,
  evidence,
  decidedAt: at,
});
const resolve = (labels: string[], chosen = {}, earlier: object[] = [], matches: SpeakerMatch[] = [], roster?: SpeakerRoster) =>
  Object.fromEntries(
    resolveSpeakers({ labels, chosen, earlier: earlier as never, members, matches, roster, thresholds }).map((s) => [s.label, s]),
  );

describe('memo speakers (#880)', () => {
  it('lists labels in the order they first speak', () => {
    const seg = (i: number, speaker?: string) => ({ i, start: i, end: i + 1, text: 'x', ...(speaker ? { speaker } : {}) });
    expect(speakerLabels([seg(0, 'B'), seg(1), seg(2, 'A'), seg(3, 'B')])).toEqual(['B', 'A']);
  });

  it('holds a match the uploader chose, and one remembered from their newest earlier memo', () => {
    const got = resolve(['Eldar', 'Boss'], { Eldar: 'u-eldar' }, [{ Boss: 'u-anna' }, { Boss: 'u-eldar' }]);
    expect(got.Eldar).toMatchObject({ userId: 'u-eldar', source: 'confirmed' });
    expect(got.Boss).toMatchObject({ userId: 'u-anna', source: 'remembered' });
  });

  it('lets "nobody here" on this memo silence what was remembered', () => {
    expect(resolve(['Boss'], { Boss: null }, [{ Boss: 'u-anna' }]).Boss).toMatchObject({ userId: null, source: 'confirmed', suggestedUserId: null });
  });

  it('only suggests from a name, and suggests nobody when the name is ambiguous', () => {
    expect(resolve(['eldar']).eldar).toMatchObject({ userId: null, source: null, suggestedUserId: 'u-eldar' });
    expect(resolve(['Anna Petrova'])['Anna Petrova']!.suggestedUserId).toBe('u-anna');
    expect(resolve(['Anna']).Anna!.suggestedUserId).toBeNull();
  });

  it('never remembers or guesses a numbered voice: Speaker 1 is someone else in the next recording', () => {
    expect(isNumberedVoice('Speaker 2') && isNumberedVoice('Участник 12')).toBe(true);
    expect(isNumberedVoice('Speaker Phone')).toBe(false);
    expect(resolve(['Speaker 1'], {}, [{ 'Speaker 1': 'u-anna' }])['Speaker 1']).toMatchObject({ userId: null, suggestedUserId: null });
    // Chosen on this memo, it holds like any other.
    expect(resolve(['Speaker 1'], { 'Speaker 1': 'u-anna' })['Speaker 1']!.userId).toBe('u-anna');
  });

  it('offers what triage heard as a guess, numbered voices included, and never as a match', () => {
    const got = Object.fromEntries(
      resolveSpeakers({ labels: ['Speaker 1', 'Boss', 'eldar'], chosen: {}, earlier: [], members, thresholds, guessed: { 'Speaker 1': 'u-anna', Boss: 'u-gone', eldar: 'u-anna' } }).map((s) => [s.label, s]),
    );
    expect(got['Speaker 1']).toMatchObject({ userId: null, suggestedUserId: 'u-anna' });
    expect(got.Boss).toMatchObject({ userId: null, suggestedUserId: null });
    // The label's own name wins over what was heard.
    expect(got.eldar!.suggestedUserId).toBe('u-eldar');
  });

  it('drops someone who is no longer a member, wherever they came from', () => {
    expect(resolve(['A'], { A: 'u-gone' }).A!.userId).toBeNull();
    expect(resolve(['B'], {}, [{ B: 'u-gone' }]).B!.userId).toBeNull();
  });

  it('tells the secretary only matches that hold, outside the untrusted wrapper', () => {
    const speakers = resolveSpeakers({ labels: ['Eldar', 'anna petrova'], chosen: { Eldar: 'u-eldar' }, earlier: [], members, thresholds });
    const told = identifiedSpeakers(speakers, members);
    expect(told).toEqual([{ label: 'Eldar', name: 'Eldar Khrustalev' }]);
    const prompt = memoPrompt('Sync', [{ i: 0, start: 0, end: 1, text: 'hello', speaker: 'Eldar' }], told);
    expect(prompt.indexOf('"Eldar" is "Eldar Khrustalev"')).toBeGreaterThan(-1);
    expect(prompt.indexOf('"Eldar" is "Eldar Khrustalev"')).toBeLessThan(prompt.indexOf('hello'));
    expect(memoPrompt('Sync', [{ i: 0, start: 0, end: 1, text: 'hello' }])).not.toContain('identified');
  });
});

describe('resolveSpeakers precedence (3.3)', () => {
  it('prefers a choice on this memo over one remembered from an earlier one', () => {
    expect(resolve(['Boss'], { Boss: 'u-eldar' }, [{ Boss: 'u-anna' }]).Boss).toMatchObject({ userId: 'u-eldar', source: 'confirmed' });
  });

  it('keeps "not them" over a machine answer, metadata and above-line voice alike', () => {
    const metadata = row('Boss', 'u-anna', 'metadata');
    const voice = row('Boss', 'u-anna', 'voice', 0.99, 0.5);
    for (const matches of [[metadata], [voice], [metadata, voice]]) {
      expect(resolve(['Boss'], { Boss: null }, [], matches).Boss).toMatchObject({ userId: null, source: 'confirmed', suggestedUserId: null });
    }
  });

  it('prefers a remembered answer over a metadata row', () => {
    expect(resolve(['Boss'], {}, [{ Boss: 'u-anna' }], [row('Boss', 'u-eldar', 'metadata')]).Boss).toMatchObject({
      userId: 'u-anna',
      source: 'remembered',
      suggestedUserId: null,
    });
  });

  it('lets a track or metadata row beat a 0.99 voice row, and a track beat a metadata row', () => {
    const voice = row('Boss', 'u-anna', 'voice', 0.99, 0.5);
    for (const evidence of ['track', 'metadata'] as const) {
      expect(resolve(['Boss'], {}, [], [row('Boss', 'u-eldar', evidence), voice]).Boss).toMatchObject({
        userId: 'u-eldar',
        source: 'metadata',
        suggestedUserId: null,
      });
    }
    const meta = row('Boss', 'u-anna', 'metadata');
    const track = row('Boss', 'u-eldar', 'track');
    // The manifest said who spoke; a name is a reading. The first row of a kind wins.
    expect(resolve(['Boss'], {}, [], [meta, track]).Boss.userId).toBe('u-eldar');
    expect(resolve(['Boss'], {}, [], [track, meta]).Boss.userId).toBe('u-eldar');
    expect(resolve(['Boss'], {}, [], [track, row('Boss', 'u-anna2', 'track')]).Boss.userId).toBe('u-eldar');
  });

  it('lets an above-line voice row beat the label’s own name', () => {
    // `eldar` folds to a member's name, so `byName` alone would suggest u-eldar.
    expect(resolve(['eldar'], {}, [], [row('eldar', 'u-anna', 'voice', 0.9, 0.2)]).eldar).toMatchObject({
      userId: 'u-anna',
      source: 'auto',
      suggestedUserId: null,
    });
  });

  it('makes a voice row auto only above both lines, and a question below either', () => {
    const label = 'Vera'; // no member has that name: whatever the suggestion is came from the row
    // Each line is inclusive: the value on the line clears it.
    expect(resolve([label], {}, [], [row(label, 'u-anna', 'voice', 0.85, 0.1)])[label]).toMatchObject({ userId: 'u-anna', source: 'auto' });
    expect(resolve([label], {}, [], [row(label, 'u-anna', 'voice', 0.9, 0.2)])[label]).toMatchObject({ userId: 'u-anna', source: 'auto', suggestedUserId: null });
    for (const [confidence, margin] of [
      [0.84, 0.2],
      [0.9, 0.09],
      [0.9, null],
      [null, 0.2],
    ] as const) {
      expect(resolve([label], {}, [], [row(label, 'u-anna', 'voice', confidence, margin)])[label], `${confidence}/${margin}`).toMatchObject({
        userId: null,
        source: null,
        suggestedUserId: 'u-anna',
      });
    }
  });

  it('lets a numbered voice take metadata, auto and a suggestion, but never remembers or reads its name', () => {
    expect(resolve(['Speaker 1'], {}, [], [row('Speaker 1', 'u-eldar', 'metadata')])['Speaker 1']).toMatchObject({
      userId: 'u-eldar',
      source: 'metadata',
    });
    expect(resolve(['Speaker 1'], {}, [], [row('Speaker 1', 'u-anna', 'voice', 0.99, 0.5)])['Speaker 1']).toMatchObject({
      userId: 'u-anna',
      source: 'auto',
    });
    expect(resolve(['Speaker 1'], {}, [], [row('Speaker 1', 'u-anna', 'voice', 0.5, 0.5)])['Speaker 1']).toMatchObject({
      userId: null,
      source: null,
      suggestedUserId: 'u-anna',
    });
    // u-speaker's display name is "Speaker 1", and a numbered label never reads a name.
    expect(resolve(['Speaker 1'], {}, [{ 'Speaker 1': 'u-anna' }], [])['Speaker 1']).toMatchObject({ userId: null, source: null, suggestedUserId: null });
  });

  it('drops someone who has left from every rung', () => {
    const gone = 'u-gone';
    // A choice is final even when the person left: it answers nobody, not a machine row.
    expect(resolve(['A'], { A: gone }).A).toMatchObject({ userId: null, source: 'confirmed', suggestedUserId: null });
    expect(resolve(['B'], {}, [{ B: gone }]).B).toMatchObject({ userId: null, source: null, suggestedUserId: null });
    expect(resolve(['C'], {}, [], [row('C', gone, 'metadata')]).C).toMatchObject({ userId: null, source: null, suggestedUserId: null });
    expect(resolve(['D'], {}, [], [row('D', gone, 'voice', 0.99, 0.5)]).D).toMatchObject({ userId: null, source: null, suggestedUserId: null });
    expect(resolve(['E'], {}, [], [row('E', gone, 'voice', 0.5, 0.5)]).E).toMatchObject({ userId: null, source: null, suggestedUserId: null });
  });

  it('reads a stale exact row as no evidence, so an above-line voice row still answers', () => {
    expect(resolve(['Boss'], {}, [], [row('Boss', 'u-gone', 'track'), row('Boss', 'u-anna', 'voice', 0.99, 0.5)]).Boss).toMatchObject({
      userId: 'u-anna',
      source: 'auto',
    });
  });

  it('suggests in the voice > byName > triage order', () => {
    // Below the line, the row still beats a member whose own name is the label.
    expect(resolve(['eldar'], {}, [], [row('eldar', 'u-anna', 'voice', 0.5, 0.5)]).eldar).toMatchObject({
      userId: null,
      source: null,
      suggestedUserId: 'u-anna',
    });
    // byName beats what triage heard — the #880 case above asserts it.
    expect(resolve(['eldar'], {}, [], []).eldar!.suggestedUserId).toBe('u-eldar');
  });
});

describe('speakerRoster (#1576)', () => {
  it('counts the rows and folds only the rows that are not workspace members as guests', () => {
    const value = [
      { name: 'Eldar Khrustalev', userId: 'u-eldar', source: 'manual' },
      // Absent and empty ids are guests; `external` is derived the same way on read.
      { name: '  Vera  ', userId: null, source: 'metadata' },
      { name: 'Vera', source: 'manual' },
      { name: 'Anna Petrova', userId: 'u-gone', source: 'manual' },
      { name: 'Speaker 1', userId: '', source: 'metadata' },
    ];
    expect(speakerRoster(value, members)).toEqual({
      named: 5,
      // Deduped by fold, in first-seen order; a member who left is a guest here exactly as in `readParticipants`.
      guests: ['vera', 'anna petrova', 'speaker 1'],
    });
  });

  it('refuses a malformed roster whole: no count and no guests, never a partial list', () => {
    for (const value of [
      null,
      'Eldar',
      { name: 'Eldar' },
      [{ name: 'Vera' }, { name: '' }],
      [{ name: 3 }],
      [{ name: 'Vera' }, 'Eldar'],
    ]) {
      expect(speakerRoster(value, members), JSON.stringify(value)).toEqual({ named: 0, guests: [] });
    }
  });
});

describe('resolveSpeakers roster guardrails (#1576)', () => {
  const roster = (named: number, guests: string[] = []): SpeakerRoster => ({ named, guests });
  const voiceRows = (labels: string[]): SpeakerMatch[] => labels.map((label) => row(label, 'u-anna', 'voice', 0.99, 0.5));

  it('never auto-labels or suggests a guest, even with a 0.99 row and a member named by triage', () => {
    const guest = roster(2, ['vera']);
    const hint = row('Vera', 'u-anna', 'voice', 0.99, 0.5);
    expect(resolve(['Vera'], {}, [], [hint], guest).Vera).toEqual({ label: 'Vera', userId: null, source: null, suggestedUserId: null });
    // Triage naming a member is not an escape either.
    const guessed = resolveSpeakers({
      labels: ['Vera'],
      chosen: {},
      earlier: [],
      members,
      matches: [hint],
      guessed: { Vera: 'u-eldar' },
      roster: guest,
      thresholds,
    });
    expect(guessed[0]).toEqual({ label: 'Vera', userId: null, source: null, suggestedUserId: null });
    // The same row on a label the roster does not name as a guest is still auto.
    expect(resolve(['Vera'], {}, [], [hint], roster(2, ['Boris'])).Vera).toMatchObject({
      userId: 'u-anna',
      source: 'auto',
      suggestedUserId: null,
    });
  });

  it('suppresses auto for the whole recording only past one extra label; suggestions stay', () => {
    const three = ['Vera', 'Nina', 'Oleg'];
    const four = [...three, 'Polina'];
    const held = resolve(three, {}, [], voiceRows(three), roster(2));
    expect(Object.keys(held)).toEqual(three);
    for (const label of three) {
      expect(held[label]).toEqual({ label, userId: 'u-anna', source: 'auto', suggestedUserId: null });
    }

    const suppressed = resolve(four, {}, [], voiceRows(four), roster(2));
    for (const label of four) {
      expect(suppressed[label]).toEqual({ label, userId: null, source: null, suggestedUserId: 'u-anna' });
    }

    // No roster is no statement: the same four labels are all auto, as today.
    const unguarded = resolve(four, {}, [], voiceRows(four));
    expect(Object.keys(unguarded)).toEqual(four);
    for (const label of four) {
      expect(unguarded[label]).toEqual({ label, userId: 'u-anna', source: 'auto', suggestedUserId: null });
    }
  });

  it('keeps a human or exact answer above the guest rule', () => {
    const guest = roster(2, ['vera']);
    expect(resolve(['Vera'], { Vera: 'u-anna' }, [], [], guest).Vera).toMatchObject({ userId: 'u-anna', source: 'confirmed' });
    expect(resolve(['Vera'], {}, [{ Vera: 'u-anna' }], [], guest).Vera).toMatchObject({ userId: 'u-anna', source: 'remembered' });
    expect(resolve(['Vera'], {}, [], [row('Vera', 'u-anna', 'metadata')], guest).Vera).toMatchObject({
      userId: 'u-anna',
      source: 'metadata',
    });
  });
});
