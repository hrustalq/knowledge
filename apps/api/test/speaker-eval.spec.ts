import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigService } from '@nestjs/config';
import type { SpeakerMatch } from '@knowledge/contracts';
import { describe, expect, it, vi } from 'vitest';
import { resolveSpeakers, type SpeakerThresholds } from '../src/common/speakers.js';
import type { Env } from '../src/config/env.js';
import { bestVoiceMatch } from '../src/voice/speaker-match.js';
import { SpeakerSamplingService, type SpeakerSegment } from '../src/voice/speaker-sampling.js';
import { cosineSimilarity, splitHalves, VoiceEmbeddingService } from '../src/voice/voice.embedding.js';
import { VOICE_EMBEDDING_MODEL, VOICE_SINGLE_VOICE_MIN } from '../src/voice/voice.constants.js';
import type { EvalOutcome, EvalSummary } from './speaker-eval-metrics.js';
import { reconcile, summarise, wilsonUpper } from './speaker-eval-metrics.js';

/**
 * The speaker-evaluation harness (#1575, docs/features/89 § Thresholds). Two
 * blocks: the always-on metric cases, which run under `make verify` with no
 * corpus, and the gated corpus run, which is skipped unless `SPEAKER_EVAL_DIR`
 * points at a built `scripts/speaker-eval/corpus`.
 *
 * **The corpus run measures the shipped path, it does not re-implement it.**
 * Profiles come from `VoiceEmbeddingService` exactly as `VoiceProcessor` builds
 * them (whole clip, one-voice check first); samples come from
 * `SpeakerSamplingService.sample`; the ladder is `resolveSpeakers`. The only
 * thing this file adds is the sweep over `SPEAKER_AUTO_*` and the counting.
 */
const dir = process.env.SPEAKER_EVAL_DIR;
const modelDir = process.env.VOICE_MODEL_DIR ?? join(process.cwd(), 'models');

interface CorpusSpeaker {
  id: string;
  language: string;
  displayName: string;
  enrolled: boolean;
  enrollment: string | null;
}

interface CorpusCall {
  id: string;
  language: string;
  file: string;
  meta: string;
  sha256: string;
}

interface CorpusIndex {
  version: number;
  sampleRate: number;
  speakers: CorpusSpeaker[];
  calls: CorpusCall[];
  enrollments: Record<string, string>;
}

interface CallConditions {
  codec: number;
  noiseDb: number | null;
  echo: boolean;
  overlap: boolean;
  metadata: boolean;
  shortTurns: boolean;
  twoSource: boolean;
}

interface TruthTurn {
  start: number;
  end: number;
  label: string;
  trueSpeaker: string;
}

interface CallTruth {
  id: string;
  language: string;
  duration: number;
  conditions: CallConditions;
  noiseSnr: number | null;
  roster: Array<{ label: string; userId: string }> | null;
  turns: TruthTurn[];
}

interface ScoredCall {
  truth: CallTruth;
  labels: string[];
  truthByLabel: Map<string, TruthTurn>;
  metadataRows: SpeakerMatch[];
  voiceRows: SpeakerMatch[];
  sampled: Set<string>;
}

interface TableEntry extends EvalSummary {
  key: string;
  calls: number;
}

interface SweepEntry {
  auto: number;
  margin: number;
  coverage: number;
  falseIdRate: number | null;
  falseIdUpper: number | null;
  autoCount: number;
  wrong: number;
}

const CONDITION_KEYS: Array<keyof CallConditions> = ['codec', 'noiseDb', 'echo', 'overlap', 'metadata', 'shortTurns', 'twoSource'];

const pct = (value: number | null): string => (value === null ? '—' : `${(value * 100).toFixed(1)}%`);

/** A fixed-width table; the report is also JSON, so this is only for the run's log. */
function printTable(title: string, rows: TableEntry[]): void {
  console.log(`\n${title}`);
  console.log(
    ['name', 'calls', 'eligible', 'auto', 'correct', 'falseID', 'rate', '95% upper', 'coverage', 'precision', 'recall']
      .map((heading, index) => heading.padEnd(index === 0 ? 20 : 11))
      .join(''),
  );
  for (const row of rows) {
    console.log(
      [
        row.key,
        row.calls,
        row.eligible,
        row.auto,
        row.correct,
        row.wrong,
        pct(row.falseIdRate),
        pct(row.falseIdUpper),
        pct(row.coverage),
        pct(row.precision),
        pct(row.recall),
      ]
        .map((value, index) => String(value).padEnd(index === 0 ? 20 : 11))
        .join(''),
    );
  }
}

/** The corpus block: score once, sweep the two knobs, write `scripts/speaker-eval/report.json`. */
describe.skipIf(!dir)('speaker evaluation corpus', () => {
  vi.setConfig({ testTimeout: 900_000, hookTimeout: 900_000 });

  it('scores the shipped matcher and writes the report', async () => {
    const corpus = dir!;
    const index = JSON.parse(readFileSync(join(corpus, 'build.json'), 'utf8')) as CorpusIndex;
    // The shipped path: `VoiceEmbeddingService` reads VOICE_MODEL_DIR and
    // imports onnxruntime-node lazily inside embed(); the sampler reads
    // SPEAKER_MIN_SECONDS. Nothing here opens the graph a second way.
    const config = {
      get: (key: string) =>
        key === 'VOICE_MODEL_DIR' ? modelDir : key === 'SPEAKER_MIN_SECONDS' ? 3 : undefined,
    } as unknown as ConfigService<Env, true>;
    const embedding = new VoiceEmbeddingService(config);
    const sampling = new SpeakerSamplingService(config, embedding);

    const profiles = new Map<string, { language: string; vector: Float32Array }>();
    const members = new Map<string, string>();
    for (const speaker of index.speakers.filter((entry) => entry.enrolled)) {
      if (!speaker.enrollment) throw new Error(`the corpus index lists ${speaker.id} as enrolled without an enrollment file`);
      const pcm = await embedding.decode(join(corpus, speaker.enrollment));
      const [first, second] = splitHalves(pcm);
      const halves = cosineSimilarity(await embedding.embed(first), await embedding.embed(second));
      if (halves < VOICE_SINGLE_VOICE_MIN) {
        throw new Error(`the enrollment clip for ${speaker.id} fails the one-voice check: halves cosine ${halves.toFixed(3)} < ${VOICE_SINGLE_VOICE_MIN}`);
      }
      profiles.set(speaker.id, { language: speaker.language, vector: await embedding.embed(pcm) });
      members.set(speaker.id, speaker.displayName);
      console.log(`profile ${speaker.id}: halves ${halves.toFixed(3)}`);
    }

    const decidedAt = new Date().toISOString();
    const scoredCalls: ScoredCall[] = [];
    for (const call of index.calls) {
      const truth = JSON.parse(readFileSync(join(corpus, call.meta), 'utf8')) as CallTruth;
      const labels = [...new Set(truth.turns.map((turn) => turn.label))];
      const truthByLabel = new Map(truth.turns.map((turn) => [turn.label, turn]));
      const segments: SpeakerSegment[] = truth.turns.map((turn) => ({ start: turn.start, end: turn.end, speaker: turn.label }));
      const samples = await sampling.sample(join(corpus, call.file), segments);
      const sampled = new Set(samples.map((sample) => sample.label));
      const voiceRows: SpeakerMatch[] = [];
      for (const sample of samples) {
        const candidates = [...profiles]
          .filter(([, profile]) => profile.language === truth.language)
          .map(([id, profile]) => ({ profileId: id, userId: id, score: cosineSimilarity(sample.embedding, profile.vector) }));
        const best = bestVoiceMatch(candidates);
        if (!best) continue;
        voiceRows.push({
          label: sample.label,
          userId: best.userId,
          confidence: best.confidence,
          margin: best.margin,
          model: VOICE_EMBEDDING_MODEL,
          evidence: 'voice',
          decidedAt,
        });
      }
      const metadataRows: SpeakerMatch[] = (truth.roster ?? [])
        .filter((entry) => labels.includes(entry.label))
        .map((entry) => ({
          label: entry.label,
          userId: entry.userId,
          confidence: null,
          margin: null,
          model: null,
          evidence: 'metadata',
          decidedAt,
        }));
      scoredCalls.push({ truth, labels, truthByLabel, metadataRows, voiceRows, sampled });
    }

    /** One pass of the shipped ladder at one threshold pair, as metric rows. */
    const evaluate = (thresholds: SpeakerThresholds): EvalOutcome[] => {
      const outcomes: EvalOutcome[] = [];
      for (const scored of scoredCalls) {
        const classified = resolveSpeakers({
          labels: scored.labels,
          chosen: {},
          earlier: [],
          members,
          matches: [...scored.metadataRows, ...scored.voiceRows],
          thresholds,
        });
        const byLabel = new Map(classified.map((speaker) => [speaker.label, speaker]));
        for (const label of scored.labels) {
          const answer = byLabel.get(label);
          const truth = scored.truthByLabel.get(label);
          if (!answer || !truth) throw new Error(`${scored.truth.id}: resolveSpeakers did not answer ${label}`);
          outcomes.push({
            callId: scored.truth.id,
            language: scored.truth.language,
            label,
            trueSpeaker: truth.trueSpeaker,
            enrolled: profiles.has(truth.trueSpeaker),
            exact: scored.metadataRows.some((row) => row.label === label),
            sampled: scored.sampled.has(label),
            source: answer.source,
            userId: answer.userId,
            suggestedUserId: answer.suggestedUserId,
          });
        }
      }
      return outcomes;
    };

    const sweep: SweepEntry[] = [];
    for (let step = 0; step < 40; step++) {
      const auto = Number((0.6 + step * 0.01).toFixed(2));
      for (let stepMargin = 0; stepMargin <= 30; stepMargin++) {
        const margin = Number((stepMargin * 0.01).toFixed(2));
        const summary = summarise(evaluate({ auto, margin }));
        sweep.push({
          auto,
          margin,
          coverage: summary.coverage,
          falseIdRate: summary.falseIdRate,
          falseIdUpper: summary.falseIdUpper,
          autoCount: summary.auto,
          wrong: summary.wrong,
        });
      }
    }
    const fired = sweep.filter((entry) => entry.autoCount > 0);
    const lowestFalseIdAtCoverage50 =
      [...fired]
        .filter((entry) => entry.coverage >= 0.5)
        .sort(
          (a, b) =>
            (a.falseIdRate ?? 1) - (b.falseIdRate ?? 1) ||
            b.coverage - a.coverage ||
            a.auto - b.auto ||
            a.margin - b.margin,
        )[0] ?? null;
    const largestCoverageUnder1pct =
      [...fired]
        .filter((entry) => entry.falseIdRate !== null && entry.falseIdRate <= 0.01)
        .sort(
          (a, b) =>
            b.coverage - a.coverage ||
            (a.falseIdRate ?? 1) - (b.falseIdRate ?? 1) ||
            a.auto - b.auto ||
            a.margin - b.margin,
        )[0] ?? null;
    const chosen = largestCoverageUnder1pct;
    const thresholds: SpeakerThresholds = chosen ? { auto: chosen.auto, margin: chosen.margin } : { auto: 1, margin: 1 };

    const outcomes = evaluate(thresholds);
    const overall = summarise(outcomes);
    const callsOf = (rows: readonly EvalOutcome[]): number => new Set(rows.map((row) => row.callId)).size;
    const byLanguage: TableEntry[] = [...new Set(outcomes.map((row) => row.language))].sort().map((language) => {
      const rows = outcomes.filter((row) => row.language === language);
      return { key: language, calls: callsOf(rows), ...summarise(rows) };
    });
    const bySpeaker: TableEntry[] = [...new Set(outcomes.map((row) => row.trueSpeaker))].sort().map((speaker) => {
      const rows = outcomes.filter((row) => row.trueSpeaker === speaker);
      return { key: speaker, calls: callsOf(rows), ...summarise(rows) };
    });
    const byCondition: Array<{ condition: string; value: string; calls: number; summary: EvalSummary }> = [];
    for (const condition of CONDITION_KEYS) {
      const buckets = new Map<string, EvalOutcome[]>();
      for (const scored of scoredCalls) {
        const value = String(scored.truth.conditions[condition]);
        const rows = outcomes.filter((row) => row.callId === scored.truth.id);
        const bucket = buckets.get(value);
        if (bucket) bucket.push(...rows);
        else buckets.set(value, [...rows]);
      }
      for (const [value, rows] of buckets) {
        byCondition.push({ condition, value, calls: callsOf(rows), summary: summarise(rows) });
      }
    }

    const errors = [overall, ...byLanguage, ...bySpeaker].flatMap((entry) => reconcile(entry));
    expect(errors, 'the metric totals do not reconcile').toEqual([]);
    expect(overall.eligible).toBeGreaterThanOrEqual(120);
    expect(overall.enrolledLabels).toBeGreaterThanOrEqual(120);
    expect(scoredCalls.length).toBeGreaterThanOrEqual(24);

    const modelHash = (file: string): string => createHash('sha256').update(readFileSync(join(modelDir, file))).digest('hex');
    const report = {
      generatedAt: new Date().toISOString(),
      model: {
        name: VOICE_EMBEDDING_MODEL,
        files: { 'ecapa.onnx': modelHash('ecapa.onnx'), 'ecapa.onnx.data': modelHash('ecapa.onnx.data') },
      },
      corpus: {
        calls: scoredCalls.length,
        turns: scoredCalls.reduce((sum, scored) => sum + scored.truth.turns.length, 0),
        enrolledLabels: overall.enrolledLabels,
        eligible: overall.eligible,
        perLanguage: Object.fromEntries(
          byLanguage.map((entry) => [
            entry.key,
            { calls: entry.calls, turns: scoredCalls.filter((scored) => scored.truth.language === entry.key).reduce((sum, scored) => sum + scored.truth.turns.length, 0) },
          ]),
        ),
        hashes: index.calls.map((call) => ({ id: call.id, sha256: call.sha256 })),
        enrollments: index.enrollments,
      },
      thresholds,
      overall,
      perLanguage: byLanguage,
      perSpeaker: bySpeaker,
      perCondition: byCondition,
      sweep: {
        grid: { auto: [0.6, 0.99, 0.01], margin: [0, 0.3, 0.01], pairs: sweep.length },
        lowestFalseIdAtCoverage50,
        largestCoverageUnder1pct,
        chosen,
        none: chosen === null,
      },
    };
    writeFileSync(join(corpus, '..', 'report.json'), `${JSON.stringify(report, null, 2)}\n`);

    printTable('per language', byLanguage);
    printTable('per speaker', bySpeaker);
    console.log(`\nthresholds under test: auto ${thresholds.auto}, margin ${thresholds.margin}`);
    console.log(`sweep: ${sweep.length} pairs; lowest false-ID at coverage >= 50%: ${JSON.stringify(lowestFalseIdAtCoverage50)}`);
    console.log(`sweep: largest coverage under <= 1%: ${JSON.stringify(largestCoverageUnder1pct)}; chosen: ${chosen ? `${chosen.auto}/${chosen.margin}` : 'none'}`);
    console.log(
      `overall: eligible ${overall.eligible}, comparable ${overall.comparable}, auto ${overall.auto}, correct ${overall.correct}, false ID ${overall.wrong}, rate ${pct(overall.falseIdRate)} (95% upper ${pct(overall.falseIdUpper)}), coverage ${pct(overall.coverage)}, precision ${pct(overall.precision)}, recall ${pct(overall.recall)}`,
    );
  });
});

const outcome = (overrides: Partial<EvalOutcome>): EvalOutcome => ({
  callId: 'call-1',
  language: 'ru',
  label: 'Speaker 1',
  trueSpeaker: 'a',
  enrolled: true,
  exact: false,
  sampled: true,
  source: null,
  userId: null,
  suggestedUserId: null,
  ...overrides,
});

/**
 * The always-on cases: no corpus, no audio, no model. They pin the counting
 * rules the gated run depends on — a wrong auto and a guest's auto are false
 * identifications, a below-floor label is a miss, a suggestion is neither —
 * and the two reconciliation identities.
 */
describe('speaker-eval metrics', () => {
  it('counts a correct auto', () => {
    const summary = summarise([outcome({ source: 'auto', userId: 'a' })]);
    expect(summary).toMatchObject({ eligible: 1, comparable: 1, auto: 1, correct: 1, wrong: 0, missed: 0, coverage: 1, precision: 1, recall: 1, falseIdRate: 0 });
    expect(summary.falseIdUpper).toBe(wilsonUpper(0, 1));
    expect(reconcile(summary)).toEqual([]);
  });

  it('counts a wrong auto as a false identification', () => {
    const summary = summarise([outcome({ source: 'auto', userId: 'b' })]);
    expect(summary).toMatchObject({ eligible: 1, auto: 1, correct: 0, wrong: 1, wrongEligible: 1, missed: 0, precision: 0, recall: 0, falseIdRate: 1 });
    expect(summary.falseIdUpper).toBe(1);
    expect(reconcile(summary)).toEqual([]);
  });

  it("counts a guest's auto label as a false identification, not a miss", () => {
    const summary = summarise([outcome({ trueSpeaker: 'guest', enrolled: false, source: 'auto', userId: 'a' })]);
    expect(summary).toMatchObject({ enrolledLabels: 0, eligible: 0, auto: 1, correct: 0, wrong: 1, wrongEligible: 0, guestAuto: 1, missed: 0, falseIdRate: 1 });
    expect(summary.precision).toBe(0);
    expect(reconcile(summary)).toEqual([]);
  });

  it('excludes a below-floor label from comparable and never calls it a false ID', () => {
    const summary = summarise([outcome({ sampled: false })]);
    expect(summary).toMatchObject({ eligible: 1, comparable: 0, auto: 0, correct: 0, wrong: 0, missed: 1, falseIdRate: null, falseIdUpper: null });
    expect(reconcile(summary)).toEqual([]);
  });

  it('counts a suggestion as a miss, not an auto', () => {
    const summary = summarise([outcome({ suggestedUserId: 'a' })]);
    expect(summary).toMatchObject({ eligible: 1, auto: 0, missed: 1, suggestions: 1, suggestionCoverage: 1 });
    expect(reconcile(summary)).toEqual([]);
  });

  it('reconciles a mixed table and rejects a broken one', () => {
    const rows = [
      outcome({ label: 'Speaker 1', source: 'auto', userId: 'a' }),
      outcome({ label: 'Speaker 2', source: 'auto', userId: 'b', trueSpeaker: 'c' }),
      outcome({ label: 'Speaker 3', sampled: false }),
      outcome({ label: 'Speaker 4', trueSpeaker: 'guest', enrolled: false, source: 'auto', userId: 'a' }),
      outcome({ label: 'Speaker 5', suggestedUserId: 'a' }),
    ];
    const summary = summarise(rows);
    expect(summary).toMatchObject({ enrolledLabels: 4, eligible: 4, auto: 3, correct: 1, wrong: 2, wrongEligible: 1, guestAuto: 1, missed: 2 });
    expect(reconcile(summary)).toEqual([]);
    expect(reconcile({ ...summary, missed: summary.missed + 1 })).not.toEqual([]);
    expect(reconcile({ ...summary, auto: summary.auto + 1 })).not.toEqual([]);
  });

  it('keeps the identities when an exact row carries an auto source', () => {
    // The ladder answers metadata/track before voice, so this row cannot come
    // from resolveSpeakers; the pure function must still not count it.
    const rows = [
      outcome({ label: 'Speaker 1', exact: true, source: 'auto', userId: 'a' }),
      outcome({ label: 'Speaker 2', source: 'auto', userId: 'b', trueSpeaker: 'c' }),
      outcome({ label: 'Speaker 3', sampled: false }),
    ];
    const summary = summarise(rows);
    expect(summary).toMatchObject({ enrolledLabels: 3, eligible: 2, auto: 1, correct: 0, wrong: 1, wrongEligible: 1, guestAuto: 0, missed: 1 });
    expect(reconcile(summary)).toEqual([]);
  });

  it('bounds the false-ID rate with Wilson and reports null without autos', () => {
    expect(wilsonUpper(0, 100)).toBeCloseTo(0.037, 3);
    expect(wilsonUpper(0, 0)).toBeNull();
    const clean = summarise(Array.from({ length: 100 }, (_, index) => outcome({ callId: `c${index}`, label: `Speaker ${index + 1}`, source: 'auto', userId: 'a' })));
    expect(clean.falseIdUpper).toBeCloseTo(0.037, 3);
  });
});
