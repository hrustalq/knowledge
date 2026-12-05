import type { MemoSegment, MemoSpeaker } from '@knowledge/contracts';
import {
  memberNames,
  readChoices,
  readSpeakerMatches,
  resolveSpeakers,
  speakerLabels,
  speakerRoster,
  type SpeakerThresholds,
} from '../common/speakers.js';

/**
 * The memo half of the speaker read (#880): its own earlier memos in the
 * project (the `remembered` rung) and its stored choices, handed to the one
 * ladder in `common/speakers.ts`. The pure helpers are re-exported so the
 * memo's callers and specs keep their import path; notes import the common
 * module directly.
 */
export * from '../common/speakers.js';

/**
 * The reads `resolveSpeakers` needs, shared by the API's memo read and the
 * worker's secretary run: the labels, the uploader's choices and their earlier
 * memos, the member map, this memo's roster (its guest names and named count,
 * #1576), and this memo's stored machine answers compared against the
 * caller-supplied `thresholds`.
 */
export async function loadSpeakers(
  prisma: {
    memo: { findMany(args: object): Promise<Array<{ speakers: unknown }>> };
    workspaceMember: { findMany(args: object): Promise<Array<{ userId: string }>> };
    user: { findMany(args: object): Promise<Array<{ id: string; displayName: string }>> };
  },
  memo: { id: string; workspaceId: string; projectId: string; createdBy: string; speakers: unknown; speakerMatches: unknown; transcript: unknown; participants: unknown; triage?: unknown },
  thresholds: SpeakerThresholds,
): Promise<{ speakers: MemoSpeaker[]; members: Map<string, string> }> {
  const labels = speakerLabels(Array.isArray(memo.transcript) ? (memo.transcript as MemoSegment[]) : []);
  if (!labels.length) return { speakers: [], members: new Map() };
  const [earlier, members] = await Promise.all([
    prisma.memo.findMany({
      where: { workspaceId: memo.workspaceId, projectId: memo.projectId, createdBy: memo.createdBy, id: { not: memo.id }, NOT: { speakers: { equals: null } } },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: { speakers: true },
    }),
    memberNames(prisma, memo.workspaceId),
  ]);
  return {
    speakers: resolveSpeakers({
      labels,
      chosen: readChoices(memo.speakers),
      earlier: earlier.map((m) => readChoices(m.speakers)),
      members,
      guessed: readChoices((memo.triage as { speakers?: unknown } | null)?.speakers) as Record<string, string>,
      matches: readSpeakerMatches(memo.speakerMatches),
      roster: speakerRoster(memo.participants, members),
      thresholds,
    }),
    members,
  };
}
