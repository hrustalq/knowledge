import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsDateString, IsIn, IsInt, IsNotEmpty, IsString, IsUUID, MaxLength, Min } from 'class-validator';
import {
  AI_SKILL_INSTRUCTIONS_MAX, SKILL_CURATION_ACTIONS, type SkillCurationAction, type ListSkillProposalsResponse, type SkillHistoryResponse, type SkillProposalSummary,
} from '@knowledge/contracts';
import { Access, CurrentPrincipal, Policy } from '../auth/access.decorator.js';
import type { Principal } from '../auth/principal.js';
import { Returns } from '../common/returns.decorator.js';
import { ParseUuidPipe, vmsg } from '../common/validation.js';
import { SkillProposalsService } from './skill-proposals.service.js';

class ProposalEditDto {
  @ApiProperty({ description: 'Edit number displayed to the reviewer' })
  @IsInt()
  @Min(0)
  edit!: number;
}

class EditSkillProposalDto extends ProposalEditDto {
  @ApiProperty({ maxLength: AI_SKILL_INSTRUCTIONS_MAX })
  @IsString()
  @IsNotEmpty()
  @MaxLength(AI_SKILL_INSTRUCTIONS_MAX, { message: vmsg('maxLength') })
  instructions!: string;
}

class DecideSkillProposalDto extends ProposalEditDto {
  @ApiProperty({ enum: ['approve', 'reject'] })
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';
}

class SkillBaseDto {
  @ApiProperty({ format: 'date-time', description: 'Current revision displayed to the reviewer' })
  @IsDateString()
  baseRevision!: string;
}

class RollbackSkillDto extends SkillBaseDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  revisionId!: string;
}

class CurateSkillDto extends SkillBaseDto {
  @ApiProperty({ enum: [...SKILL_CURATION_ACTIONS] })
  @IsIn(SKILL_CURATION_ACTIONS)
  action!: SkillCurationAction;
}

@ApiTags('ai')
@Controller('v1/ai')
export class SkillProposalsController {
  constructor(private readonly proposals: SkillProposalsService) {}

  @Get('skill-proposals')
  @Access('viewer', 'query')
  @Returns('ListSkillProposalsResponse')
  @ApiQuery({ name: 'workspaceId', required: true })
  @ApiOperation({ summary: 'Personal and shared proposals visible to the caller' })
  listSkillProposals(
    @Query('workspaceId', ParseUuidPipe) workspaceId: string,
    @CurrentPrincipal() principal: Principal,
  ): Promise<ListSkillProposalsResponse> {
    return this.proposals.list(principal, workspaceId);
  }

  @Patch('skill-proposals/:id')
  @Access('editor', 'skill-proposal')
  @Policy('skill-reviewer')
  @Returns('SkillProposalSummary')
  @ApiOperation({ summary: 'Edit the proposed text and require explicit review' })
  editSkillProposal(
    @Param('id', ParseUuidPipe) id: string, @Body() dto: EditSkillProposalDto, @CurrentPrincipal() principal: Principal,
  ): Promise<SkillProposalSummary> {
    return this.proposals.review(principal, id, 'edit', dto.edit, dto.instructions);
  }

  @Post('skill-proposals/:id/decision')
  @Access('editor', 'skill-proposal')
  @Policy('skill-reviewer')
  @Returns('SkillProposalSummary')
  @ApiOperation({ summary: 'Approve or reject the displayed proposal' })
  decideSkillProposal(
    @Param('id', ParseUuidPipe) id: string, @Body() dto: DecideSkillProposalDto, @CurrentPrincipal() principal: Principal,
  ): Promise<SkillProposalSummary> {
    return this.proposals.review(principal, id, dto.decision, dto.edit);
  }

  @Get('skills/:id/history')
  @Access('viewer', 'ai-skill')
  @Returns('SkillHistoryResponse')
  @ApiOperation({ summary: 'Instruction revisions and the current base for rollback' })
  skillHistory(@Param('id', ParseUuidPipe) id: string, @CurrentPrincipal() principal: Principal): Promise<SkillHistoryResponse> {
    return this.proposals.history(principal, id);
  }

  @Post('skills/:id/curation')
  @Access('editor', 'ai-skill')
  @Policy('skill-rollback')
  @Returns('SkillHistoryResponse')
  @ApiOperation({ summary: 'Review, protect, archive or reactivate a generated skill' })
  curateSkill(
    @Param('id', ParseUuidPipe) id: string, @Body() dto: CurateSkillDto, @CurrentPrincipal() principal: Principal,
  ): Promise<SkillHistoryResponse> {
    return this.proposals.curate(principal, id, dto.baseRevision, dto.action);
  }

  @Post('skills/:id/rollback')
  @Access('editor', 'ai-skill')
  @Policy('skill-rollback')
  @Returns('SkillHistoryResponse')
  @ApiOperation({ summary: 'Restore one instruction revision as a new revision' })
  rollbackSkill(
    @Param('id', ParseUuidPipe) id: string, @Body() dto: RollbackSkillDto, @CurrentPrincipal() principal: Principal,
  ): Promise<SkillHistoryResponse> {
    return this.proposals.rollback(principal, id, dto.revisionId, dto.baseRevision);
  }
}
