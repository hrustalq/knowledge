import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import type { ConfirmedActionsResponse } from '@knowledge/contracts';
import { canonical } from '../blueprints/methodology-materializer.service.js';
import { parseBlueprint } from '../blueprints/blueprint.schema.js';
import { t } from '../i18n/t.js';
import type { Confirmation } from './confirmed-actions.dto.js';

export type Outcome = Omit<ConfirmedActionsResponse['actions'][number], 'result'> & { resultId?: string; revision?: string };
export const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');

// Keep only the fingerprint of shared content in a private attempt. Resolve
// and compare the entire current blueprint again in the write transaction.
export function application(input: Confirmation) {
  const { workspaceId, workspace, personal, project, connections } = input;
  const contents = project?.contents;
  if (contents) parseBlueprint(contents.reviewedBlueprint);
  const actions: Outcome[] = [];
  if (workspace) actions.push({ action: 'workspace', status: 'pending' });
  if (personal) actions.push({ action: 'personal', status: 'pending' });
  if (project) actions.push({ action: 'project', status: 'pending' });
  for (const action of connections ?? []) {
    const interest = personal?.interests?.find(item => item.capabilityId === action)?.interest;
    if (interest === 'later' || interest === 'not-relevant') throw new BadRequestException(t('error.validationFailed'));
    actions.push({ action, status: 'pending' });
  }
  return {
    fingerprint: digest(input), workspaceId, workspace, personal, actions,
    project: project && {
      name: project.name, start: project.start,
      contents: contents && { key: contents.key, locale: contents.locale, hash: digest(contents.reviewedBlueprint) },
    },
  };
}
export type Application = ReturnType<typeof application> & {
  /** Account settings outlive the pending selection and workspace membership. */
  display?: ConfirmedActionsResponse['display'];
};
