import type { AssistantToolCall, SkillLearningMode } from '@knowledge/contracts';
import type { SkillPackageBody } from '@knowledge/contracts/ai/skills';
import type { AiSkill } from '@prisma/client';
import type { Principal } from '../auth/principal.js';

type AppliedSkill =
  | { id: string; version: string; projectId: string | null }
  | (Omit<SkillPackageBody, 'text'> & { projectId: string | null });

/** Only applied instructions count. A legacy version is the live update time, never the pending SHA. */
export function appliedSkills(skills: Pick<AiSkill, 'id' | 'updatedAt' | 'projectId'>[]): AppliedSkill[] {
  return skills.map(({ id, updatedAt, projectId }) => ({ id, version: updatedAt.toISOString(), projectId }));
}

export type SessionSignals = {
  skills: ReturnType<typeof appliedSkills>;
  steps: number;
  failures: number;
  correctionOf: string | null;
};

export function turnSignals(skills: SessionSignals['skills'], trace: AssistantToolCall[], question: string, previousId?: string): SessionSignals {
  // A cue links the correction to the preceding reply. It proves neither reply was right.
  const correction = /^(?:no[,! ]|actually\b|correction\b|instead\b|that's wrong|нет[,! ]|не так|исправь|поправка|на самом деле)/iu.test(question.trimStart());
  return { skills, steps: trace.length, failures: trace.filter(call => !call.ok).length, correctionOf: correction && previousId ? previousId : null };
}

export type ReviewInput = {
  principal: Principal;
  agentKey: string;
  projectId: string | null;
  mode: SkillLearningMode;
  durableOnly: boolean;
  kind: 'assistant-turn' | 'agent-run' | 'session' | 'project-session';
  signals: SessionSignals;
};
