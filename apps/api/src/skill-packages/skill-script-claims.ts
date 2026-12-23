import { createHash } from 'node:crypto';
import { withSubjectLock } from '../common/subject-lock.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { activeTransaction } from '../prisma/transaction.js';

// UUIDv8. Namespace the retry key on the server, independently of transport and model call IDs.
export function scriptId(...parts: string[]) {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex', 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

interface Reservation {
  workspaceId: string;
  runId: string;
  invocationId: string;
  timeoutMs: number;
  outputBytes: number;
}

/** Charge requested maxima, including interrupted jobs. Never release or reuse an ID. */
export function reserveScript(prisma: PrismaService, reservation: Reservation): Promise<'reserved' | 'duplicate' | 'budget'> {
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
