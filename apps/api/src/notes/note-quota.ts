import { HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.js';
import { t } from '../i18n/t.js';
import type { PrismaService } from '../prisma/prisma.service.js';

/**
 * What one person may spend through notes (#1504, docs/features/88 § Auth):
 * creates per rolling day, recorded minutes per rolling month, and
 * `note-auditor` runs per rolling day.
 *
 * **Rolling windows, never calendar** — the `CaptureService.assertWithinRate`
 * shape: a count over the rows themselves, so there is no timezone to agree on
 * and no counter row that can drift from what it counts. Every refusal is
 * answered **before** the work starts, so a refused call writes no `notes`, no
 * `note_jobs`, no `agent_runs` and no `ai_usage` row.
 *
 * **Per owner, never per workspace.** A note is the person's even when filed,
 * so a workspace cannot be spent down or topped up by its admins.
 *
 * The limit is enforced only when it is a **positive** number: `0` is the
 * documented off switch, as `NOTE_AUDIO_RETENTION_DAYS` has one, and the env
 * schema defaults all three to a positive value — a deployment can therefore
 * only ever turn a bucket off deliberately.
 */
export const NOTE_QUOTA_DAY_MS = 24 * 60 * 60_000;

/** The audio bucket's window: 30 rolling days, not a calendar month. */
export const NOTE_QUOTA_MONTH_MS = 30 * NOTE_QUOTA_DAY_MS;

/**
 * The agent key the audit bucket counts — and the one the fan-out writes. Named
 * once so a `COUNT` and the `INSERT` it budgets can never disagree about which
 * runs are the person's auditor passes.
 */
export const NOTE_AUDITOR_AGENT_KEY = 'note-auditor';

/** The `reason` a refused note call answers with. */
export const NOTE_QUOTA_REASONS = ['note-quota-notes', 'note-quota-audio', 'note-quota-audit'] as const;
export type NoteQuotaReason = (typeof NOTE_QUOTA_REASONS)[number];

/** The catalogue key each reason answers in, kept beside the reason it belongs to. */
const MESSAGE_KEY: Record<NoteQuotaReason, string> = {
  'note-quota-notes': 'error.note.quotaNotes',
  'note-quota-audio': 'error.note.quotaAudio',
  'note-quota-audit': 'error.note.quotaAudit',
};

export interface NoteQuotaLimits {
  /** Notes one person may create in a rolling day; `0` disables the bucket. */
  notesPerDay: number;
  /** Recorded minutes summed over a rolling 30 days; `0` disables the bucket. */
  audioMinutesPerMonth: number;
  /** `note-auditor` runs one person may start in a rolling day; `0` disables the bucket. */
  auditRunsPerDay: number;
}

/** The two tables the buckets count: `notes` for creates and audio, `agent_runs` for audits. */
type NoteQuotaDb = Pick<PrismaService, 'note' | 'agentRun'>;

export interface NoteQuotaDeps {
  prisma: NoteQuotaDb;
  limits: NoteQuotaLimits;
}

/** The three env constants, beside their `NOTE_*` block; no schema, no settings surface. */
export function readNoteQuotaLimits(config: ConfigService<Env, true>): NoteQuotaLimits {
  return {
    notesPerDay: config.get('NOTE_QUOTA_NOTES_PER_DAY', { infer: true }),
    audioMinutesPerMonth: config.get('NOTE_QUOTA_AUDIO_MINUTES_PER_MONTH', { infer: true }),
    auditRunsPerDay: config.get('NOTE_QUOTA_AUDIT_RUNS_PER_DAY', { infer: true }),
  };
}

/** A bucket is live only when its limit is positive; `0` (or an unset key) caps nothing. */
function bucketOn(limit: number): boolean {
  return limit > 0;
}

/**
 * When the oldest counted row leaves the window, in whole seconds — never 0.
 * The clock starts when that row ages out, because that is the first moment the
 * same call could succeed; a `Retry-After` of zero would invite it straight back.
 */
export function retryAfterSecOf(oldestCreatedAt: Date | null, windowMs: number, nowMs: number): number {
  const leaveAt = (oldestCreatedAt?.getTime() ?? nowMs) + windowMs;
  return Math.max(1, Math.ceil((leaveAt - nowMs) / 1_000));
}

/**
 * The 429 body the capture rate limit answers with (`capture.service.ts`): one
 * envelope, so a client that reads `reason`/`limit`/`retryAfterSec` once reads
 * every refusal this API makes. The message names the limit and the wait.
 */
export function quotaRefusal(reason: NoteQuotaReason, limit: number, retryAfterSec: number): HttpException {
  return new HttpException(
    {
      statusCode: HttpStatus.TOO_MANY_REQUESTS,
      message: t(MESSAGE_KEY[reason], { limit, retryAfterSec }),
      reason,
      limit,
      retryAfterSec,
    },
    HttpStatus.TOO_MANY_REQUESTS,
  );
}

/**
 * The notes/day bucket, read before a create writes anything. The count is over
 * `notes` rows by `ownerId` — a deleted note frees its slot, because the rows
 * are what the budget is — and `used >= limit` refuses the next one.
 */
export async function assertNotesPerDay(deps: NoteQuotaDeps, ownerId: string, now = new Date()): Promise<void> {
  const limit = deps.limits.notesPerDay;
  if (!bucketOn(limit)) return;
  const where = { ownerId, createdAt: { gt: new Date(now.getTime() - NOTE_QUOTA_DAY_MS) } };
  const used = await deps.prisma.note.count({ where });
  if (used < limit) return;
  const oldest = await deps.prisma.note.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
  throw quotaRefusal('note-quota-notes', limit, retryAfterSecOf(oldest?.createdAt ?? null, NOTE_QUOTA_DAY_MS, now.getTime()));
}

/**
 * The audio bucket: the owner's recorded seconds over a rolling 30 days, plus
 * the length a request declares, since the actual length is only written once
 * the processor probes the file.
 *
 * A request that brings the month exactly to the cap fits; the one after it
 * refuses — the notes bucket's `used < limit`, counted in seconds instead of
 * rows. A note whose actual length came out larger than its declared one is
 * **never failed retroactively** (it is already transcribed): the next request
 * counts the larger total, so the cap gates new work only.
 */
export async function assertAudioMinutes(
  deps: NoteQuotaDeps,
  ownerId: string,
  declaredSeconds: number,
  now = new Date(),
): Promise<void> {
  const limit = deps.limits.audioMinutesPerMonth;
  if (!bucketOn(limit)) return;
  const since = new Date(now.getTime() - NOTE_QUOTA_MONTH_MS);
  const sum = await deps.prisma.note.aggregate({
    _sum: { durationSeconds: true },
    where: { ownerId, createdAt: { gt: since } },
  });
  const used = sum._sum.durationSeconds ?? 0;
  if (used + Math.max(0, declaredSeconds) <= limit * 60) return;
  // The oldest row that actually counted: one with no measured length leaves the
  // window without freeing a second of the budget.
  const oldest = await deps.prisma.note.findFirst({
    where: { ownerId, createdAt: { gt: since }, durationSeconds: { gt: 0 } },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  throw quotaRefusal('note-quota-audio', limit, retryAfterSecOf(oldest?.createdAt ?? null, NOTE_QUOTA_MONTH_MS, now.getTime()));
}

/** The `note-auditor` runs one person started in the rolling day — a run, not a model round. */
async function auditRunsInDay(db: NoteQuotaDb, ownerId: string, now: Date): Promise<number> {
  return db.agentRun.count({
    where: {
      agentKey: NOTE_AUDITOR_AGENT_KEY,
      createdBy: ownerId,
      createdAt: { gt: new Date(now.getTime() - NOTE_QUOTA_DAY_MS) },
    },
  });
}

/**
 * The re-audit's guard: a spent budget is a 429 before the lease is touched, so
 * a refusal queues no job either. A create never calls this — an automatic pass
 * over the cap is truncated instead ({@link truncateAuditTargets}), because a
 * note must not fail to exist because its audit budget is gone.
 */
export async function assertAuditRuns(deps: NoteQuotaDeps, ownerId: string, now = new Date()): Promise<void> {
  const limit = deps.limits.auditRunsPerDay;
  if (!bucketOn(limit)) return;
  const used = await auditRunsInDay(deps.prisma, ownerId, now);
  if (used < limit) return;
  const oldest = await deps.prisma.agentRun.findFirst({
    where: {
      agentKey: NOTE_AUDITOR_AGENT_KEY,
      createdBy: ownerId,
      createdAt: { gt: new Date(now.getTime() - NOTE_QUOTA_DAY_MS) },
    },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  throw quotaRefusal('note-quota-audit', limit, retryAfterSecOf(oldest?.createdAt ?? null, NOTE_QUOTA_DAY_MS, now.getTime()));
}

/** The runs one automatic pass may still start; `Infinity` when the bucket is off. */
export async function remainingAuditRuns(deps: NoteQuotaDeps, ownerId: string, now = new Date()): Promise<number> {
  const limit = deps.limits.auditRunsPerDay;
  if (!bucketOn(limit)) return Number.POSITIVE_INFINITY;
  return Math.max(0, limit - (await auditRunsInDay(deps.prisma, ownerId, now)));
}

/**
 * Split a pass's targets at the remaining budget, folding the workspaces the
 * budget did not cover into the plan's own skipped ids. Pure: the caller writes
 * the result to the job's payload, and the sweeper stamps `notes.audit_skipped`
 * from it, so a partial pass says which part it skipped (#1439). The budget
 * takes the plan's order — the filed workspace first — never a subset it chose.
 */
export function truncateAuditTargets<T extends { workspaceId: string }>(
  targets: readonly T[],
  skipped: readonly string[],
  remaining: number,
): { targets: T[]; skipped: string[] } {
  const keep = Math.max(0, remaining);
  if (targets.length <= keep) return { targets: [...targets], skipped: [...skipped] };
  return {
    targets: targets.slice(0, keep),
    skipped: [...skipped, ...targets.slice(keep).map((target) => target.workspaceId)],
  };
}
