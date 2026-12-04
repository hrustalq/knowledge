import type { MemoSpeaker } from '@knowledge/contracts';

/**
 * The metric layer of the speaker-evaluation harness (#1575, docs/features/89
 * § Thresholds): pure arithmetic over one `resolveSpeakers` result per call
 * label, so the always-on suite can prove the counting rules without a corpus
 * and the gated run can reuse exactly those rules.
 *
 * A row is one (call, label) pair. `enrolled` is the manifest's truth — the
 * true speaker has a profile — and `exact` says an exact rung (metadata/track)
 * answered the label, which removes it from the voice metric. `sampled` is
 * whether `SpeakerSamplingService` produced a sample: a label below the 3 s
 * floor stays eligible but not comparable, so it can never be a false
 * identification.
 */
export interface EvalOutcome {
  callId: string;
  language: string;
  label: string;
  trueSpeaker: string;
  /** The true speaker is one of the enrolled speakers (has a profile). */
  enrolled: boolean;
  /** An exact row (metadata/track) resolved the label before the voice rung ran. */
  exact: boolean;
  /** The sampler produced a sample for the label. */
  sampled: boolean;
  source: MemoSpeaker['source'];
  userId: string | null;
  suggestedUserId: string | null;
}

/** The counts every table and the report header share. */
export interface EvalSummary {
  /** Labels whose true speaker is enrolled, including the exact-resolved ones. */
  enrolledLabels: number;
  /** Enrolled labels the voice rung must decide: enrolled and not exact-resolved. */
  eligible: number;
  /** Eligible labels the sampler produced a sample for. */
  comparable: number;
  /** Every auto row the voice metric counts: an eligible label's or a guest's. An exact label's auto is a contradiction and is not counted. */
  auto: number;
  correct: number;
  /** Every counted false identification: an eligible auto naming another speaker, plus every guest auto. */
  wrong: number;
  /** The eligible part of `wrong`; `wrong - wrongEligible` is a guest's auto. */
  wrongEligible: number;
  /** Auto rows on labels whose true speaker has no profile — always a false identification. */
  guestAuto: number;
  missed: number;
  suggestions: number;
  /** Eligible auto labels over eligible labels; a guest's auto cannot be part of the denominator. */
  coverage: number;
  suggestionCoverage: number;
  /** Correct auto over every auto row; null when auto never fired. */
  precision: number | null;
  recall: number;
  /** False identifications over every auto row; null when auto never fired. */
  falseIdRate: number | null;
  /** The 95% Wilson upper bound of `falseIdRate`; null when auto never fired. */
  falseIdUpper: number | null;
}

const ratio = (numerator: number, denominator: number): number => (denominator === 0 ? 0 : numerator / denominator);

/**
 * Counts one table's rows. An auto row is correct only when it names the
 * enrolled true speaker; a guest's label that becomes `auto` is a false
 * identification even though it has no eligible label to miss. A below-floor
 * label (`sampled: false`) is a miss, never a false identification. An auto row
 * on an exact-resolved label contradicts the ladder and is not counted.
 */
export function summarise(rows: readonly EvalOutcome[]): EvalSummary {
  const eligibleRows = rows.filter((row) => row.enrolled && !row.exact);
  const autoRows = rows.filter((row) => row.source === 'auto');
  // An auto row on an exact-resolved label contradicts the ladder — metadata and
  // track answer before voice — so it is not a voice answer and stays out of
  // every count rather than breaking the identities below.
  const eligibleAuto = autoRows.filter((row) => row.enrolled && !row.exact);
  const correct = eligibleAuto.filter((row) => row.userId === row.trueSpeaker).length;
  const wrongEligible = eligibleAuto.filter((row) => row.userId !== row.trueSpeaker).length;
  const guestAuto = autoRows.filter((row) => !row.enrolled).length;
  const wrong = wrongEligible + guestAuto;
  const auto = correct + wrongEligible + guestAuto;
  const eligible = eligibleRows.length;
  const suggestions = eligibleRows.filter((row) => row.source !== 'auto' && row.suggestedUserId !== null).length;
  return {
    enrolledLabels: rows.filter((row) => row.enrolled).length,
    eligible,
    comparable: eligibleRows.filter((row) => row.sampled).length,
    auto,
    correct,
    wrong,
    wrongEligible,
    guestAuto,
    missed: eligibleRows.filter((row) => row.source !== 'auto').length,
    suggestions,
    coverage: ratio(auto - guestAuto, eligible),
    suggestionCoverage: ratio(suggestions, eligible),
    precision: auto === 0 ? null : correct / auto,
    recall: ratio(correct, eligible),
    falseIdRate: auto === 0 ? null : wrong / auto,
    falseIdUpper: wilsonUpper(wrong, auto),
  };
}

/**
 * The two identities the report relies on, as error strings (empty means they
 * hold): every eligible label is a correct auto, a wrong eligible auto or a
 * miss; and every auto row is either correct or false. A guest's auto is
 * counted in `wrong`/`auto` but not in `eligible`, which is why the first
 * equation subtracts it explicitly.
 */
export function reconcile(summary: EvalSummary): string[] {
  const errors: string[] = [];
  if (summary.correct + summary.wrongEligible + summary.missed !== summary.eligible) {
    errors.push(
      `correct ${summary.correct} + wrong-eligible ${summary.wrongEligible} + missed ${summary.missed} != eligible ${summary.eligible}`,
    );
  }
  if (summary.auto !== summary.correct + summary.wrong) {
    errors.push(`auto ${summary.auto} != correct ${summary.correct} + wrong ${summary.wrong}`);
  }
  if (summary.wrong < summary.guestAuto) {
    errors.push(`wrong ${summary.wrong} is smaller than the guest autos ${summary.guestAuto}`);
  }
  return errors;
}

/**
 * The 95% Wilson score interval's upper bound for `k` false identifications in
 * `n` auto labels, or null when nothing was auto-labelled. A corpus of a few
 * hundred labels cannot prove a 1% rate on its own; this is the honest ceiling
 * the report quotes beside the point estimate.
 */
export function wilsonUpper(k: number, n: number, z = 1.96): number | null {
  if (n === 0) return null;
  const p = k / n;
  const denominator = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return Math.min(1, (centre + margin) / denominator);
}
