import { Injectable } from '@nestjs/common';
import type { PersonalProfileResponse, WorkspacePersonalizationResponse } from '@knowledge/contracts';
import { PrismaService } from '../prisma/prisma.service.js';
import { answers, personalProfile, workspaceOverrides } from './personalization.dto.js';
import type { Principal } from './principal.js';

@Injectable()
export class PersonalizationService {
  constructor(private readonly prisma: PrismaService) {}

  async profile({ userId }: Principal): Promise<PersonalProfileResponse> {
    const row = await this.prisma.personalProfile.findUnique({ where: { userId } });
    return { scope: 'person', profile: personalProfile.parse(row?.answers ?? {}) };
  }

  async setProfile({ userId }: Principal, body: unknown): Promise<PersonalProfileResponse> {
    const profile = answers(personalProfile, body);
    await this.prisma.personalProfile.upsert({
      where: { userId },
      create: { userId, answers: profile },
      update: { answers: profile },
    });
    return { scope: 'person', profile };
  }

  async workspace({ userId }: Principal, workspaceId: string): Promise<WorkspacePersonalizationResponse> {
    const row = await this.prisma.workspacePersonalization.findUnique({
      where: { userId_workspaceId: { userId, workspaceId } },
    });
    return { scope: 'person-in-workspace', workspaceId, overrides: workspaceOverrides.parse(row?.overrides ?? {}) };
  }

  async setWorkspace(
    { userId }: Principal,
    workspaceId: string,
    body: unknown,
  ): Promise<WorkspacePersonalizationResponse> {
    const overrides = answers(workspaceOverrides, body);
    await this.prisma.workspacePersonalization.upsert({
      where: { userId_workspaceId: { userId, workspaceId } },
      create: { userId, workspaceId, overrides },
      update: { overrides },
    });
    return { scope: 'person-in-workspace', workspaceId, overrides };
  }
}
