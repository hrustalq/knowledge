import { withSubjectLock } from '../common/subject-lock.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { activeTransaction } from '../prisma/transaction.js';

interface Reservation {
  workspaceId: string;
  runId: string;
  invocationId: string;
  timeoutMs: number;
  outputBytes: number;
}

/** Charge requested maxima, including interrupted jobs. Never release or reuse an ID. */
export function reserveScript(prisma: PrismaService, reservation: Reservation) {
  // A caller's later rollback must never undo a claim after a frame has left.
  if (activeTransaction()) throw new Error();
  const { workspaceId, runId, invocationId: id, timeoutMs, outputBytes } = reservation;
  return withSubjectLock(prisma, 'skill-script-budget:' + workspaceId, async () => {
    const claims = prisma.skillScriptInvocation;
    if (await claims.findUnique({ where: { id }, select: { id: true } })) return 'duplicate';
    // Use the database clock after the lock wait, even across API replicas.
    const [{ now }] = await prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
    const since = new Date(now.getTime() - 60_000);
    const recent = await claims.findMany({
      where: { workspaceId, OR: [{ runId }, { reservedAt: { gte: since } }] },
      select: { runId: true, reservedAt: true, timeoutMs: true, outputBytes: true },
    });
    function exceeds(rows: typeof recent, factor: number) {
      return rows.length >= 4 * factor ||
        rows.reduce((sum, row) => sum + row.timeoutMs, timeoutMs) > 15_000 * factor ||
        rows.reduce((sum, row) => sum + row.outputBytes, outputBytes) > 49_152 * factor;
    }
    if (exceeds(recent.filter(row => row.runId === runId), 1) ||
        exceeds(recent.filter(row => row.reservedAt >= since), 2)) return 'budget';
    await claims.create({ data: { id, workspaceId, runId, reservedAt: now, timeoutMs, outputBytes } });
    return 'reserved';
  });
}
