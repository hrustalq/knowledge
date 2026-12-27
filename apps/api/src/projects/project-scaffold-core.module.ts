import { Injectable, Module, type OnModuleInit } from '@nestjs/common';
import { AiCoreModule } from '../ai/ai-core.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { BlueprintsService } from '../blueprints/blueprints.service.js';
import { MethodologyMaterializerService } from '../blueprints/methodology-materializer.service.js';
import { WorkflowCoreModule } from '../workflows/workflow-core.module.js';
import { AgentCoreModule } from '../agents/agent-core.module.js';
import { DocumentsCoreModule } from '../documents/documents-core.module.js';
import { AccessPolicyRegistry } from '../permissions/access-policy.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { TemplatesCoreModule } from '../templates/templates-core.module.js';
import { ProjectsCoreModule } from './projects-core.module.js';
import { ProjectScaffoldService } from './project-scaffold.service.js';
import { ProjectMethodologyService } from './project-methodology.service.js';
import type { ScaffoldProjectDto } from './projects.dto.js';

/**
 * `project-scaffold-admin` (#1651): a scaffold that copies a styleguide writes
 * trusted prompt text only a workspace admin may author, so that case needs
 * admin; a linked methodology copies no conventions and a `parentId` adds a
 * tree to an existing project, so both stay `editor`.
 *
 * The registration lives here, in a provider, because a Nest module class has
 * no lifecycle hook and the question needs `ProjectScaffoldService` to resolve
 * the blueprint — `PermissionsCoreModule` cannot import this module without a
 * cycle. The handler repeats both reads: the guard has to decide before it.
 */
@Injectable()
export class ProjectScaffoldAccessPolicies implements OnModuleInit {
  constructor(
    private readonly registry: AccessPolicyRegistry,
    private readonly scaffolder: ProjectScaffoldService,
  ) {}

  onModuleInit(): void {
    this.registry.register('project-scaffold-admin', async ({ principal, body, workspaceId, access }) => {
      const dto = body as unknown as ScaffoldProjectDto;
      const blueprint = await this.scaffolder.resolve(dto);
      const methodology = await this.scaffolder.methodologyFor(dto, blueprint);
      if (!methodology && blueprint.conventions?.styleguide && !dto.parentId) {
        await access.requireRole(principal, workspaceId, 'admin');
      }
    });
  }
}

/**
 * Blueprints and the scaffold write (#716), controller-free: they back
 * knowledge_list_blueprints / knowledge_scaffold_project in the stdio MCP
 * process too (#822). Derive and Describe it stay in ProjectsModule.
 */
@Module({
  imports: [AuthCoreModule, ProjectsCoreModule, DocumentsCoreModule, TemplatesCoreModule, AiCoreModule, PermissionsCoreModule, WorkflowCoreModule, AgentCoreModule],
  providers: [BlueprintsService, MethodologyMaterializerService, ProjectScaffoldService, ProjectMethodologyService, ProjectScaffoldAccessPolicies],
  exports: [BlueprintsService, MethodologyMaterializerService, ProjectScaffoldService, ProjectMethodologyService],
})
export class ProjectScaffoldCoreModule {}
