/**
 * Bank ids the runtime derives for itself (`agent:<key>:user:<userId>`, `project:<projectId>`).
 * No caller may create a bank under one: the runtime finds its banks by
 * these names, so a squatted name would receive another person's memory.
 */
export const isReservedBankId = (bankId: string): boolean => /^(agent:[^:]+:user:|project:)/.test(bankId);
