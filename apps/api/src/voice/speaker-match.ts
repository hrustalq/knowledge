import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SpeakerMatch } from '@knowledge/contracts';
import { AiUsageService } from '../ai/ai-usage.service.js';
import { AuditService } from '../auth/audit.service.js';
import type { Env } from '../config/env.js';
import { GraphService } from '../graph/graph.service.js';
import { memberNames } from '../common/speakers.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SpeakerSamplingService, type SpeakerSegment } from './speaker-sampling.js';
import { VOICE_CONSENT_VERSION, VOICE_EMBEDDING_DIM, VOICE_EMBEDDING_MODEL } from './voice.constants.js';
import { voiceGateOpen } from './voice-gate.js';

/** One profile's score for a label; `score` is the cosine (`1 - distance`). */
export interface VoiceCandidate {
  profileId: string;
  userId: string;
  score: number;
}

/**
 * The best candidate and its lead over the next distinct user. Returns null for
 * an empty list; `margin` is null when there is no second distinct user — one
 * profile measures no lead, so it is never auto.
 *
 * Deduped by `userId` (the highest score wins), because a person may hold more
 * than one profile in a workspace and a second profile of the same person is
 * not a competitor: counting it would shrink the margin for a candidate nobody
 * else is close to, which is exactly the reading the read's `auto` rule (3.3)
 * must not get wrong.
 */
export function bestVoiceMatch(
  candidates: readonly VoiceCandidate[],
): { userId: string; confidence: number; margin: number | null } | null {
  const byUser = new Map<string, number>();
  for (const candidate of candidates) {
    const best = byUser.get(candidate.userId);
    if (best === undefined || candidate.score > best) byUser.set(candidate.userId, candidate.score);
  }
  const ranked = [...byUser].sort((a, b) => b[1] - a[1]);
  const [winner, runnerUp] = ranked;
  if (!winner) return null;
  return { userId: winner[0], confidence: winner[1], margin: runnerUp ? winner[1] - runnerUp[1] : null };
}

/** How many profiles one label's query asks the index for — the doc's 1–3 candidates. */
const VOICE_MATCH_CANDIDATES = 3;

/**
 * A mixed recording's diarized labels as `voice` rows (#1404, 3.2,
 * docs/features/89 § Matches, § Voice profiles).
 *
 * **The order is the contract.** The gates first — `workspaceId === null`, then
 * `voiceGateOpen` read at execution: with the feature off a memo or note
 * behaves exactly as today, no profile read, no sample, no query. Postgres
 * second: the active set is the rows that are current consent (`revokedAt`
 * null, the pinned model/dimension and consent version) whose owner is still a
 * member, and an empty set ends the run without touching the sampler or the
 * graph. The graph answers third, and its answer is re-filtered against that
 * PG set: an orphan vector, another workspace's profile or a person who left
 * is never served, and the `profileId → userId` mapping is PG's, not the
 * vector's own stamp.
 *
 * **Sampling is one recording.** `SpeakerSamplingService` cuts a label's turns
 * out of `file`, so this only makes sense where one file holds the whole call —
 * a mixed memo and an audio note. A tracks memo's audio is N files and its
 * labels are exact, so it never reaches here.
 *
 * **A below-threshold candidate is still a row.** `confidence` and `margin` are
 * stored raw; the read (3.3) is what compares them with `SPEAKER_AUTO_*` and
 * classifies `auto` vs `suggested`. A voice suggestion is not a resolved
 * `userId`, and nothing here writes `memos.speakers`.
 *
 * Errors from the sampler and the graph propagate: the processors catch them
 * and keep the transcript, so matching is best-effort at the call site rather
 * than silently partial here. `decidedAt` is one timestamp per run, shared by
 * every row it emits. The run is billed once per call (#1565): one usage row
 * carrying what the sampler actually embedded, whether or not the graph then
 * answered. It is also audited once (#1577): one `voice.matched` row with
 * counts only — `labels` compared, `matched` rows written and `auto` rows that
 * cleared both `SPEAKER_AUTO_*` lines — never an embedding, a sample or a label
 * text. A run that returns before sampling writes neither.
 */
@Injectable()
export class SpeakerMatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly graph: GraphService,
    private readonly sampling: SpeakerSamplingService,
    private readonly config: ConfigService<Env, true>,
    private readonly usage: AiUsageService,
    private readonly audit: AuditService,
  ) {}

  async matches(input: {
    workspaceId: string | null;
    file: string;
    segments: readonly SpeakerSegment[];
    /** Labels the exact rungs already resolved: they are not sampled. */
    resolvedLabels?: readonly string[];
    /** Who the run is billed to: the memo's uploader or the note's owner. */
    ownerId: string;
    /** What the run read: the memo or note the rows are written to, for the audit target. */
    resource: { kind: 'memo' | 'note'; id: string };
  }): Promise<SpeakerMatch[]> {
    const { workspaceId, file, segments } = input;
    const started = Date.now();
    if (!workspaceId) return [];
    if (!(await voiceGateOpen(this.prisma, this.config, workspaceId))) return [];

    const profiles = await this.prisma.voiceProfile.findMany({
      where: {
        workspaceId,
        revokedAt: null,
        consentVersion: VOICE_CONSENT_VERSION,
        model: VOICE_EMBEDDING_MODEL,
        dimension: VOICE_EMBEDDING_DIM,
      },
      select: { id: true, userId: true },
    });
    if (profiles.length === 0) return [];
    const members = await memberNames(this.prisma, workspaceId);
    // PG owns who a profile belongs to: the map is built here, and the graph's
    // own `userId` is only compared against it below.
    const owners = new Map<string, string>();
    for (const profile of profiles) {
      if (members.has(profile.userId)) owners.set(profile.id, profile.userId);
    }
    if (owners.size === 0) return [];

    const resolved = new Set(input.resolvedLabels ?? []);
    // A label the exact rungs resolved is not compared at all: evidence order
    // is track/metadata first, voice fills only what they did not answer.
    const unresolved = segments.filter((segment) => !segment.speaker || !resolved.has(segment.speaker));
    const samples = await this.sampling.sample(file, unresolved);
    // Nothing embedded, nothing billed: the gate is open but no label cleared
    // the sampler's floor, so there is no work to record — and a zero row would
    // bill work that never ran.
    if (samples.length === 0) return [];

    // What the run bills, summed before the graph loop: an embedding is paid for
    // whether or not the comparison that follows answers.
    const audioSeconds = Math.round(samples.reduce((sum, sample) => sum + sample.voicedSeconds, 0));
    const decidedAt = new Date().toISOString();
    const rows: SpeakerMatch[] = [];
    // One row per label is this writer's rule, not the sampler's: a repeated
    // label keeps its first answer, so `readSpeakerMatches` (3.3) can never see
    // two rows for one voice even if a future sampler answers twice.
    const answered = new Set<string>();
    let ok = true;
    let error: string | undefined;
    try {
      for (const sample of samples) {
        const hits = await this.graph.nearestVoiceProfiles(
          workspaceId,
          [...owners.keys()],
          [...sample.embedding],
          Math.min(owners.size, VOICE_MATCH_CANDIDATES),
        );
        const candidates: VoiceCandidate[] = [];
        for (const hit of hits) {
          const userId = owners.get(hit.profileId);
          // A hit outside the PG set is an orphan vector, and one whose stamp
          // disagrees with the row names the wrong person: both are dropped, not
          // repaired from the vector.
          if (userId && hit.userId === userId) candidates.push({ profileId: hit.profileId, userId, score: hit.score });
        }
        const best = bestVoiceMatch(candidates);
        // A label with no candidate writes no row and stays unknown.
        if (!best || answered.has(sample.label)) continue;
        answered.add(sample.label);
        rows.push({
          label: sample.label,
          userId: best.userId,
          confidence: best.confidence,
          margin: best.margin,
          model: VOICE_EMBEDDING_MODEL,
          evidence: 'voice',
          decidedAt,
        });
      }
    } catch (e) {
      // A graph failure loses the rows but not the bill: the embeddings were
      // already paid for. The error then propagates, so the processor's catch
      // keeps the transcript.
      ok = false;
      error = (e as Error).message;
      throw e;
    } finally {
      // One row per run, never per label; fire-and-forget, and the write's own
      // catch is what keeps a logging failure from failing the transcription.
      void this.usage.recordSpeakerMatch({
        workspaceId,
        userId: input.ownerId,
        model: VOICE_EMBEDDING_MODEL,
        audioSeconds,
        durationMs: Date.now() - started,
        ok,
        ...(error ? { error } : {}),
      });
      // The audit row carries counts only (#1577): what was compared, what was
      // written and what cleared both auto lines at the time of the run. The
      // lines are read here, on execution, and a null confidence or margin is
      // never auto. A failed run keeps `ok: false` and zero writes: no row was
      // persisted, so `matched` and `auto` are zero even though labels were
      // embedded and billed.
      const autoThreshold = this.config.get('SPEAKER_AUTO_THRESHOLD', { infer: true });
      const autoMargin = this.config.get('SPEAKER_AUTO_MARGIN', { infer: true });
      const auto = rows.filter(
        (row) => row.confidence !== null && row.confidence >= autoThreshold && row.margin !== null && row.margin >= autoMargin,
      ).length;
      void this.audit.record({
        workspaceId,
        actor: input.ownerId,
        action: 'voice.matched',
        params: { labels: samples.length, matched: ok ? rows.length : 0, auto: ok ? auto : 0 },
        target: input.resource.id,
        ok,
        ...(error ? { error } : {}),
      });
    }
    return rows;
  }
}
