import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AGENT_SCHEDULE_TICK_MINUTES, isMaintenanceAgent, isScheduleDue, RUNNABLE_AGENTS } from '@knowledge/contracts';
import { requeueStale, staleFailure } from '../common/requeue-stale.js';
import { withSubjectLock } from '../common/subject-lock.js';
import type { Env } from '../config/env.js';
import { asLocale } from '../i18n/locale.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { runFrameAddress, RESTRICTED_RUN_PREFIX } from '../ai/run-privacy.js';
import { EventsPublisher } from '../events/events.publisher.js';
import { transitionRun } from './run-activity.js';
import { AgentProducer } from './agent.producer.js';
import { AGENT_MAX_ATTEMPTS, agentRunLockKey } from './agent.constants.js';
import { scheduleOf } from './agent-schedule.js';
import { Ticker } from '../common/ticker.js';

/** One tick; a schedule's own interval or slot is checked inside it. */
const SWEEP_INTERVAL_MS = AGENT_SCHEDULE_TICK_MINUTES * 60_000;
/** Schedules started per sweep. The next sweep continues — the StaleSweeper rule. */
const BATCH = 10;
/** A run still 'running' after this is presumed dead and re-queued. */
const STALE_RUN_MS = 30 * 60_000;
/** A run still 'pending' after this has probably lost its job (#657) and is enqueued again. */
const STALE_PENDING_MS = 10 * 60_000;

/**
 * Starts scheduled agent runs, and recovers ones that died mid-flight
 * (docs/features/20).
 *
 * Copied in shape from `ConnectorScheduleSweeper`, deliberately: this repo has
 * no `@nestjs/schedule`, no `@Cron` and no BullMQ repeatables, and its one
 * user-configurable schedule — `Connector.syncIntervalMinutes` — is a due check
 * inside a fixed tick. Adding a second, different scheduling mechanism for the
 * same shape of problem would be the wrong kind of novelty.
 *
 * Its back-pressure rule carries over too: a run is refused while one is
 * already in flight for that agent, so an agent slower than its interval falls
 * behind rather than piling up.
 *
 * The recovery half runs whether or not schedules are on (#657): every run —
 * manual, trigger, lint, drift, memo — is a row committed before its job, and
 * this is the one relay that re-enqueues a row whose job was lost or whose
 * worker died. Only `startDue` is behind `AGENT_SCHEDULE_ENABLED`.
 */
@Injectable()
export class AgentScheduleSweeper implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentScheduleSweeper.name);
  private readonly ticker = new Ticker(this.logger);
  private schedulesEnabled = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly producer: AgentProducer,
    private readonly config: ConfigService<Env, true>,
    private readonly events: EventsPublisher,
  ) {}

  onModuleInit(): void {
    this.schedulesEnabled = this.config.get('AGENT_SCHEDULE_ENABLED', { infer: true });
    if (!this.schedulesEnabled) this.logger.log('Agent schedules disabled (AGENT_SCHEDULE_ENABLED=false); run recovery stays on');
    this.ticker.every(SWEEP_INTERVAL_MS, () => this.sweep());
  }

  onModuleDestroy(): void {
    this.ticker.stop();
  }

  async sweep(): Promise<void> {
    return this.ticker.exclusive(async () => {
      await this.requeueStuck();
      await this.relayPending();
      if (this.schedulesEnabled) await this.startDue();
    });
  }

  /**
   * A worker that died mid-run leaves a row claimed forever without this. A
   * run out of attempts is failed, which frees its schedule, its trigger's
   * in-flight guard and its `AGENT_TRIGGER_MAX_ACTIVE` slot (#809).
   */
  private async requeueStuck(): Promise<void> {
    const { failed } = await requeueStale({
      staleField: 'updatedAt',
      staleMs: STALE_RUN_MS,
      maxAttempts: AGENT_MAX_ATTEMPTS,
      find: (where) => this.prisma.agentRun.findMany({ where, select: { id: true, attempt: true, workspaceId: true, subjectKey: true, createdBy: true }, take: BATCH }),
      attemptOf: (run) => run.attempt,
      requeue: (where, run) => transitionRun(this.prisma, run, 'requeued', {
        where, data: { status: 'pending', attempt: { increment: 1 }, startedAt: null, stage: null, progress: 0, warnings: [] },
      }),
      fail: (where, run) =>
        transitionRun(this.prisma, run, 'exhausted', {
          where,
          data: { status: 'failed', error: staleFailure(AGENT_MAX_ATTEMPTS + 1), stage: null, finishedAt: new Date() },
        }),
      // A retry needs a fresh jobId: the kept failed job blocks reuse.
      enqueue: async (run) => {
        await this.events.publish({ type: 'agent.run.requeued', workspaceId: run.workspaceId, subjectId: run.id, ...runFrameAddress(run) });
        await this.producer.enqueueRetry(run.id, run.attempt + 1);
      },
    });
    for (const run of failed) {
      await this.events.publish({ type: 'agent.run.failed', workspaceId: run.workspaceId, subjectId: run.id, ...runFrameAddress(run) });
    }
  }

  /**
   * The outbox relay (#657), `OutboxSweeper`'s shape: a `pending` row whose
   * enqueue was lost after its commit is enqueued again under the jobId of its
   * last enqueue, so a row whose job is merely waiting collapses into it. A
   * duplicate that slips through still loses the processor's guarded claim.
   */
  private async relayPending(): Promise<void> {
    const stale = await this.prisma.agentRun.findMany({
      where: { status: 'pending', updatedAt: { lt: new Date(Date.now() - STALE_PENDING_MS) } },
      select: { id: true, attempt: true },
      orderBy: { updatedAt: 'asc' },
      take: BATCH * 2,
    });
    for (const run of stale) {
      this.logger.log(`Re-enqueueing stale pending agent run ${run.id}`);
      // `attempt` is 0 until `requeueStuck` hands the row to a retry.
      if (run.attempt === 0) await this.producer.enqueue(run.id);
      else await this.producer.enqueueRetry(run.id, run.attempt);
    }
  }

  private async startDue(): Promise<void> {
    const candidates = await this.prisma.aiAgent.findMany({
      where: {
        scheduleEnabled: true,
        // An interval needs minutes, a daily or weekly schedule a time (#70).
        // The predicate below has the final word on either.
        OR: [{ scheduleMinutes: { not: null } }, { scheduleTime: { not: null } }],
        // No owner means nobody to run as. Skipping is the whole point: this
        // feature will not invent an identity to keep a schedule alive.
        scheduleOwner: { not: null },
        enabled: true,
      },
      // Longest-waiting first, so a workspace with many not-yet-due schedules
      // cannot keep a due one out of the window.
      orderBy: { lastRunAt: { sort: 'asc', nulls: 'first' } },
      take: BATCH * 3,
    });

    let started = 0;
    for (const agent of candidates) {
      if (started >= BATCH) break;
      // An agent whose `background` surface has no executor behind it would
      // fail every interval, on the interval. The API refuses such a run at the
      // point somebody asks for it; a schedule must be refused for the same
      // reason, rather than turning into a recurring failed job.
      if (!RUNNABLE_AGENTS.has(agent.key)) continue;
      // The same predicate the summary's "next run" reads (#70), so the
      // editor never promises a run the sweeper would not start.
      const { spec, state } = scheduleOf(agent);
      if (!isScheduleDue(spec, state, new Date())) continue;

      try {
        // A manual run freezes the principal's locale; a scheduled one has no
        // principal, so it is frozen from the owner's stored preference. Left
        // unset, the column's `"en"` default made every nightly summary
        // English in a Russian workspace.
        const owner = await this.prisma.user.findUnique({
          where: { id: agent.scheduleOwner! },
          select: { locale: true },
        });
        // The run and the stamp that says it started commit together (#657);
        // the job follows the commit, and `relayPending` covers a lost one.
        // Back-pressure under the manual start's lock (#815): never a second
        // run while one is in flight, even one a click queued mid-tick.
        const queued = await withSubjectLock(this.prisma, agentRunLockKey(agent.workspaceId, agent.key), async () => {
          const projectId = isMaintenanceAgent(agent.key) ? agent.scheduleProjectId : null;
          if (isMaintenanceAgent(agent.key) && !projectId) return false;
          const subjectKey = projectId ? RESTRICTED_RUN_PREFIX + projectId : null;
          const note = agent.scheduleNote ? { note: agent.scheduleNote } : undefined;
          const input = projectId ? { ...note, maintenanceAction: agent.scheduleAction ?? 'report' } : note;
          const inFlight = await this.prisma.agentRun.count({
            // Unscoped runs only, as the manual start counts (#1248): a page run
            // a trigger started does not skip the workspace-wide pass.
            where: { workspaceId: agent.workspaceId, agentKey: agent.key, subjectKey, status: { in: ['pending', 'running'] } },
          });
          if (inFlight > 0) return false;
          const run = await this.prisma.agentRun.create({
            data: {
              workspaceId: agent.workspaceId,
              agentKey: agent.key,
              agentId: agent.id,
              trigger: 'schedule',
              createdBy: agent.scheduleOwner!,
              locale: asLocale(owner?.locale),
              projectId, subjectKey, input,
            },
          });
          await this.prisma.aiAgent.update({ where: { id: agent.id }, data: { lastRunAt: new Date() } });
          this.prisma.onCommit(() => this.producer.enqueue(run.id));
          return true;
        });
        if (queued) started++;
      } catch (error) {
        // One bad schedule must not stop the sweep for every other workspace.
        this.logger.warn(`Could not start scheduled run for ${agent.key}: ${String(error)}`);
      }
    }
  }
}
