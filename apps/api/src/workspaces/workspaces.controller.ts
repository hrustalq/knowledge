import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ParseUuidPipe as ParseUUIDPipe } from '../common/validation.js';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type {
  CreateWorkspaceResponse,
  DeleteWorkspaceResponse,
  EditingPolicyResponse,
  ListWorkspaceCandidatesResponse,
  ListWorkspaceMembersResponse,
  ListWorkspacesResponse,
  UpdateWorkspaceResponse,
  WorkspaceDeletionPreviewResponse,
  WorkspaceFeaturesResponse,
  WorkspacePurposeResponse,
} from '@knowledge/contracts';
import { Access, CurrentPrincipal } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { FeaturesService } from '../auth/features.service.js';
import { EditingPolicyService } from '../auth/editing-policy.service.js';
import { AclEventsService } from '../permissions/acl-events.service.js';
import {
  AddMemberDto,
  CreateWorkspaceDto,
  DeleteWorkspaceQueryDto,
  ListCandidatesQueryDto,
  UpdateEditingPolicyDto,
  UpdateMemberDto,
  UpdateWorkspaceDto,
  UpdateWorkspaceFeaturesDto,
  UpdateWorkspacePurposeDto,
} from './workspaces.dto.js';
import { WorkspacesService } from './workspaces.service.js';
import { Returns } from '../common/returns.decorator.js';

/**
 * Access-control management. Listing your workspaces / creating one needs
 * authentication only; the members surface is workspace-scoped RBAC:
 * viewers can see the roster, only workspace admins can change it (403).
 */
@ApiTags('workspaces')
@Controller('v1/workspaces')
export class WorkspacesController {
  constructor(
    private readonly workspaces: WorkspacesService,
    private readonly features: FeaturesService,
    private readonly editing: EditingPolicyService,
    private readonly events: AclEventsService,
  ) {}

  @Get()
  @Returns('ListWorkspacesResponse')
  @ApiOperation({ summary: "Caller's workspaces (platform admins see all)" })
  list(@CurrentPrincipal() principal: Principal): Promise<ListWorkspacesResponse> {
    return this.workspaces.list(principal);
  }

  @Post()
  @Returns('CreateWorkspaceResponse')
  @ApiOperation({ summary: 'Create a workspace — the creator becomes its admin + trusted operator (platform admins only while AUTH_SIGNUP_ENABLED=false)' })
  create(@CurrentPrincipal() principal: Principal, @Body() dto: CreateWorkspaceDto): Promise<CreateWorkspaceResponse> {
    return this.workspaces.create(principal, dto.name);
  }

  @Get(':id/deletion-preview')
  @Returns('WorkspaceDeletionPreviewResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'What deleting the workspace would destroy, counted (workspace admin)' })
  deletionPreview(@Param('id', ParseUUIDPipe) id: string): Promise<WorkspaceDeletionPreviewResponse> {
    return this.workspaces.deletionPreview(id);
  }

  // Feature toggles (#604). Every member and guest reads them — the app hides
  // what is off — and only a workspace admin changes them.
  @Get(':id/features')
  @Returns('WorkspaceFeaturesResponse')
  @Access('viewer', 'workspace', { guests: true })
  @ApiOperation({ summary: 'The sections switched off in this workspace' })
  async getFeatures(@Param('id', ParseUUIDPipe) id: string): Promise<WorkspaceFeaturesResponse> {
    return { workspaceId: id, ...(await this.features.state(id)), unavailable: this.features.unavailable() };
  }

  @Put(':id/features')
  @Returns('WorkspaceFeaturesResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Switch sections off or back on (workspace admin): hides them in the app, 404s their routes and MCP tools' })
  async setFeatures(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWorkspaceFeaturesDto,
  ): Promise<WorkspaceFeaturesResponse> {
    await this.features.set(id, dto.disabled, principal.userId);
    // After the write, before this handler's own re-read: every other process
    // drops its copy of the features cache from this frame (#1653).
    await this.events.policyChanged(id, 'features');
    return this.getFeatures(id);
  }

  // Workspace purpose (#934): advice over the toggles above. Members read the
  // uses through `:id/features`; the description and every write are the admin's.
  @Get(':id/purpose')
  @Returns('WorkspacePurposeResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'What this workspace is used for, and the sections that suggests off (workspace admin)' })
  getPurpose(@Param('id', ParseUUIDPipe) id: string): Promise<WorkspacePurposeResponse> {
    return this.features.purpose(id);
  }

  @Put(':id/purpose')
  @Returns('WorkspacePurposeResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Save the purpose and the confirmed section list in one write (workspace admin); no uses and an untouched list is Skip' })
  async setPurpose(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWorkspacePurposeDto,
  ): Promise<WorkspacePurposeResponse> {
    const view = await this.features.setPurpose(id, dto, principal.userId);
    // The purpose writes the same disabled list the features cache holds, so
    // the frame retires that cache (#1653).
    await this.events.policyChanged(id, 'features');
    return view;
  }

  // Editing policy (#958). Every member and guest reads it: the app needs the
  // mode before the first render. Only a workspace admin changes it.
  @Get(':id/editing-policy')
  @Returns('EditingPolicyResponse')
  @Access('viewer', 'workspace', { guests: true })
  @ApiOperation({ summary: 'How edits reach a page here: publish mode, history audience, required approvals — asked and applied' })
  getEditingPolicy(@Param('id', ParseUUIDPipe) id: string): Promise<EditingPolicyResponse> {
    return this.editing.policy(id);
  }

  @Put(':id/editing-policy')
  @Returns('EditingPolicyResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Set the editing policy (workspace admin); a field left out is unchanged, null inherits' })
  async setEditingPolicy(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateEditingPolicyDto,
  ): Promise<EditingPolicyResponse> {
    const view = await this.editing.set(id, dto, principal.userId);
    await this.events.policyChanged(id, 'editing');
    return view;
  }

  @Patch(':id')
  @Returns('UpdateWorkspaceResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Rename the workspace (workspace admin)' })
  update(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateWorkspaceDto,
  ): Promise<UpdateWorkspaceResponse> {
    return this.workspaces.rename(principal, id, dto.name);
  }

  @Delete(':id')
  @Returns('DeleteWorkspaceResponse')
  @Access('admin', 'workspace')
  @ApiOperation({
    summary: 'Delete the workspace and everything in it (workspace admin). Gone at once; contents removed in the background',
  })
  remove(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: DeleteWorkspaceQueryDto,
  ): Promise<DeleteWorkspaceResponse> {
    return this.workspaces.remove(principal, id, query.confirm);
  }

  @Get(':id/members')
  @Returns('ListWorkspaceMembersResponse')
  @Access('viewer', 'workspace')
  @ApiOperation({ summary: 'Workspace member roster (any member)' })
  listMembers(@Param('id', ParseUUIDPipe) id: string): Promise<ListWorkspaceMembersResponse> {
    return this.workspaces.listMembers(id);
  }

  @Get(':id/candidates')
  @Returns('ListWorkspaceCandidatesResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Users who are not members yet, for the add-member picker (workspace admin: one full email; platform admin: any fragment)' })
  listCandidates(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: ListCandidatesQueryDto,
  ): Promise<ListWorkspaceCandidatesResponse> {
    return this.workspaces.listCandidates(principal, id, query.q, query.limit ?? 20);
  }

  @Post(':id/members')
  @Returns('ListWorkspaceMembersResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Add (or re-role) a member by email (workspace admin)' })
  addMember(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddMemberDto,
  ): Promise<ListWorkspaceMembersResponse> {
    return this.workspaces.addMember(id, dto, principal.userId);
  }

  @Patch(':id/members/:userId')
  @Returns('ListWorkspaceMembersResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Change a member role / trusted-operator flag / capabilities (workspace admin)' })
  updateMember(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body() dto: UpdateMemberDto,
  ): Promise<ListWorkspaceMembersResponse> {
    return this.workspaces.updateMember(id, userId, dto, principal.userId);
  }

  @Delete(':id/members/:userId')
  @Returns('ListWorkspaceMembersResponse')
  @Access('admin', 'workspace')
  @ApiOperation({ summary: 'Remove a member (workspace admin; last admin is protected)' })
  removeMember(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ListWorkspaceMembersResponse> {
    return this.workspaces.removeMember(id, userId, principal.userId);
  }
}
