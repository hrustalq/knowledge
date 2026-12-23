import { Module } from '@nestjs/common';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { AuthTokensModule } from '../auth/auth-tokens.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SkillImportsCoreModule } from './skill-imports-core.module.js';
import { SkillRunnerClient } from './skill-runner-client.js';
import { SkillScriptBroker } from './skill-script-broker.service.js';
import { SkillScriptService } from './skill-script.service.js';

// Only the API and agent worker opt in. The shipped client has no runner peer.
@Module({
  imports: [AuthCoreModule, AuthTokensModule, PrismaModule, SkillImportsCoreModule],
  providers: [SkillScriptService, SkillScriptBroker, { provide: SkillRunnerClient, useValue: new SkillRunnerClient(null) }],
  exports: [SkillScriptService, SkillScriptBroker],
})
export class SkillScriptsCoreModule {}
