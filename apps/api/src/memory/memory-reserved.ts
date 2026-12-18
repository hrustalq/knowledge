/**
 * Bank ids the runtime derives for itself (`agent:<key>:user:<userId>`, `project:<projectId>`).
 * No caller may create a bank under one: the runtime finds its banks by
 * these names, so a squatted name would receive another person's memory.
 */
export const isReservedBankId = (bankId: string): boolean => /^(agent:[^:]+:user:|project:)/.test(bankId);

export const personalMemoryBankId = (
  agentKey: string,
  userId: string,
): string => `agent:${agentKey}:user:${userId}`;
export const projectMemoryBankId = (projectId: string): string =>
  `project:${projectId}`;
