import { AgentScriptRequestDto } from '../skill-packages/skill-script.dto.js';
import { SKILL_TASK_ROLES, type SkillTaskRole } from '@knowledge/contracts/ai/skills';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsObject, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import { REASONING_EFFORTS, type ReasoningEffort, ASSISTANT_SHARE_MODES, type AssistantShareMode, ASSISTANT_DRAFT_MAX_CHARS, ASSISTANT_MESSAGE_MAX_CHARS, FLOW_KEYS, FLOW_TEXT_MAX_CHARS } from '@knowledge/contracts';
import type { FlowAnswer, FlowKey } from '@knowledge/contracts';
import type { A2uiActionMessage } from '@knowledge/a2ui';
import { vmsg } from '../common/validation.js';

export class AssistantReviewDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(300, { message: vmsg('maxLength') })
  title!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100_000, { message: vmsg('maxLength') })
  markdown!: string;
}

export class AssistantLintDto extends AssistantReviewDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: "The project the text belongs to: its styleguide applies, else the workspace's (#74)",
  })
  @IsOptional()
  @IsUUID()
  projectId?: string;
}

export class AssistantSuggestDto extends AssistantReviewDto {
  @ApiProperty({ example: 'Draft an outline for the missing sections' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(2_000, { message: vmsg('maxLength') })
  instruction!: string;
}

export class AssistantRelatedDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ description: 'Draft text (an excerpt is used as the search query)' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(50_000, { message: vmsg('maxLength') })
  text!: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 20, description: 'Default: 5.' })
  @IsOptional()
  @IsInt()
  @Min(1, { message: vmsg('min') })
  @Max(20, { message: vmsg('max') })
  limit?: number;
}

export class AssistantAskTurnDto {
  @ApiProperty({ enum: ['user', 'assistant'] })
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  // Must track the live message cap, or a turn long enough to send becomes too
  // long to replay as history on the next one.
  @ApiProperty({ maxLength: ASSISTANT_MESSAGE_MAX_CHARS })
  @IsString()
  @IsNotEmpty()
  @MaxLength(ASSISTANT_MESSAGE_MAX_CHARS, { message: vmsg('maxLength') })
  content!: string;
}

export class AssistantRecallQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;
}

export class SetAssistantRecallDto extends AssistantRecallQueryDto {
  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;
}

export class CreateAssistantThreadDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Page the pane was opened from — default chat grounding' })
  @IsOptional()
  @IsUUID()
  documentId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: vmsg('maxLength') })
  title?: string;
}

export class ForkAssistantThreadDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Copy through this message, inclusive. Omit for the entire thread.' })
  @IsOptional()
  @IsUUID()
  messageId?: string;
}

export class AssistantMessagesQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100, description: 'Newest messages to return, default 12.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ format: 'uuid', description: 'Read messages before this message in the same thread.' })
  @IsOptional()
  @IsUUID()
  cursor?: string;
}

export class AssistantThreadShareDto {
  @ApiProperty({ type: String, enum: ASSISTANT_SHARE_MODES, nullable: true, description: 'Set to null to revoke access.' })
  @IsIn([...ASSISTANT_SHARE_MODES, null])
  mode!: AssistantShareMode | null;
}

export class UpdateAssistantThreadDto {
  @ApiPropertyOptional()
  @ValidateIf((o: UpdateAssistantThreadDto) => o.archived !== undefined)
  @IsBoolean()
  archived?: boolean;

  @ApiPropertyOptional({ description: 'Exclude this chat from future agent history searches and reads.' })
  @ValidateIf((o: UpdateAssistantThreadDto) => o.excludedFromAgentSearch !== undefined)
  @IsBoolean()
  excludedFromAgentSearch?: boolean;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'null clears the manual title so the auto-derived one shows again',
  })
  @IsOptional()
  @ValidateIf((o: UpdateAssistantThreadDto) => o.title !== null)
  @IsString()
  @MaxLength(300, { message: vmsg('maxLength') })
  title?: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Provider profile to run this thread on; null returns it to the workspace default',
  })
  @IsOptional()
  @ValidateIf((o: UpdateAssistantThreadDto) => o.modelId !== null)
  @IsUUID()
  modelId?: string | null;
}

export class ListAssistantThreadsQueryDto {
  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'Show only archived threads. Omitted shows active threads.' })
  @IsOptional()
  @IsIn(['true', 'false'])
  archived?: 'true' | 'false';

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiPropertyOptional({ description: 'Case-insensitive substring over the title and the messages' })
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: vmsg('maxLength') })
  search?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, description: 'Default: 50.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1, { message: vmsg('min') })
  @Max(100, { message: vmsg('max') })
  limit?: number;

  @ApiPropertyOptional({ description: 'updatedAt of the last row of the previous page (keyset cursor)' })
  @IsOptional()
  @IsString()
  cursor?: string;
}

export class ChatAttachmentDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200, { message: vmsg('maxLength') })
  filename!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(20_000, { message: vmsg('maxLength') })
  content!: string;
}

/** The template a new page was started from (issue #69). */
export class AssistantDraftTemplateDto {
  @ApiProperty({ description: 'A template id or builtin:<key>', example: 'builtin:adr' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(100, { message: vmsg('maxLength') })
  ref!: string;

  @ApiProperty({ minimum: 1 })
  @IsInt()
  @Min(1)
  version!: number;
}

/** The page as it stands in the author's editor (docs/features/34). */
export class AssistantDraftDto {
  @ApiProperty({ description: 'The title field as typed, which may differ from the published title' })
  @IsString()
  @MaxLength(300, { message: vmsg('maxLength') })
  title!: string;

  @ApiProperty({ maxLength: ASSISTANT_DRAFT_MAX_CHARS, description: 'The body markdown, unstaged edits included' })
  @IsString()
  @MaxLength(ASSISTANT_DRAFT_MAX_CHARS, { message: vmsg('maxLength') })
  markdown!: string;

  @ApiPropertyOptional({
    type: AssistantDraftTemplateDto,
    description:
      'The template this new page started from. The turn is told the draft is a skeleton to fill in; a ref ' +
      'the workspace cannot resolve is ignored.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => AssistantDraftTemplateDto)
  template?: AssistantDraftTemplateDto;
}

/**
 * One answered step of a question flow (#425). Shape only: whether the value
 * is one of the question's options is decided against the rebuilt flow, which
 * is the only place the options exist.
 */
export class AssistantFlowAnswerDto {
  @ApiProperty({ enum: FLOW_KEYS })
  @IsIn(FLOW_KEYS)
  flow!: FlowKey;

  @ApiProperty({ example: 'project' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(60, { message: vmsg('maxLength') })
  questionId!: string;

  @ApiProperty({
    nullable: true,
    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
    description: 'An option value, the ticked values of a checklist, free text, or null to skip an optional question',
  })
  // A string, or an array of them: `each` validates the elements of an array
  // and the value itself otherwise.
  @ValidateIf((_, value) => value !== null)
  @IsString({ each: true })
  @MaxLength(FLOW_TEXT_MAX_CHARS, { each: true, message: vmsg('maxLength') })
  value!: FlowAnswer;
}

/**
 * An A2UI action (docs/features/92): what a component in a surface sent back
 * when the person clicked it — the event name plus its context, already
 * resolved against the surface's data model by the renderer.
 */
export class A2uiActionBodyDto {
  @ApiProperty({ example: 'confirm' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: vmsg('maxLength') })
  name!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: vmsg('maxLength') })
  surfaceId!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: vmsg('maxLength') })
  sourceComponentId!: string;

  @ApiProperty({ description: 'ISO 8601, stamped by the renderer' })
  @IsString()
  @MaxLength(40, { message: vmsg('maxLength') })
  timestamp!: string;

  @ApiProperty({ type: 'object', additionalProperties: true, description: 'The event context, bindings resolved' })
  @IsObject()
  context!: Record<string, unknown>;
}

export class A2uiActionDto implements A2uiActionMessage {
  @ApiProperty({ enum: ['1.0'] })
  @IsIn(['1.0'])
  version!: '1.0';

  @ApiProperty({ type: A2uiActionBodyDto })
  @ValidateNested()
  @Type(() => A2uiActionBodyDto)
  action!: A2uiActionBodyDto;
}

export class PostAssistantMessageDto {
  @ApiPropertyOptional({ description: 'Allow one earlier message on this private turn if the saved preference is on.' })
  @IsOptional()
  @IsBoolean()
  proactiveRecall?: boolean;

  @ApiPropertyOptional({ enum: REASONING_EFFORTS, description: 'Effort for this private streamed reply. Takes precedence over reasoning.' })
  @IsOptional()
  @IsIn(REASONING_EFFORTS)
  effort?: ReasoningEffort;

  @ApiPropertyOptional({ type: AgentScriptRequestDto, description: 'Request a single approved script for this task role.' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsObject()
  @ValidateNested()
  @Type(() => AgentScriptRequestDto)
  skillScript?: AgentScriptRequestDto;

  @ApiPropertyOptional({ description: 'Request extra reasoning for this streamed private reply on supported models.' })
  @IsOptional()
  @IsBoolean()
  reasoning?: boolean;

  @ApiProperty({
    example: 'Draft a short onboarding page for new hires',
    maxLength: ASSISTANT_MESSAGE_MAX_CHARS,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(ASSISTANT_MESSAGE_MAX_CHARS, { message: vmsg('maxLength') })
  content!: string;

  @ApiPropertyOptional({ format: 'uuid', description: "Overrides the thread's default grounding document for this turn" })
  @IsOptional()
  @IsUUID()
  documentId?: string;

  @ApiPropertyOptional({
    enum: ['ask', 'agent'],
    description: "'ask' (default) excludes write tools this turn regardless of role; 'agent' allows them (still gated by editor role)",
  })
  @IsOptional()
  @IsIn(['ask', 'agent'])
  mode?: 'ask' | 'agent';

  @ApiPropertyOptional({
    description:
      "Agent to run this turn (docs/features/20). 'auto' asks the router to choose. " +
      'Omitted, the mode picks: researcher for ask, author for agent. The mode is still the ceiling — ' +
      'an agent can never gain write tools in ask mode.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60, { message: vmsg('maxLength') })
  agentKey?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      "The methodology level to work at (#1121), a key GET /v1/projects/{id}/levels lists for the grounding page's project. " +
      "Kept on the thread; null clears it, omitted keeps the thread's. Its agent is the default when `agentKey` names none, " +
      'and its guidance joins the prompt. A key the grounding page\'s methodology does not declare, or no grounding page, is a 400.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60, { message: vmsg('maxLength') })
  level?: string | null;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The assistant message whose mode-switch prompt offered this handoff (#1478). With it (and `agentKey` naming ' +
      'that prompt\'s target, in Agent mode) the turn continues from what that agent gathered; anything else is a ' +
      '400 `error.assistant.handoffStale` and nothing is stored.',
  })
  @IsOptional()
  @IsUUID()
  handoffFrom?: string;

  @ApiPropertyOptional({
    type: [ChatAttachmentDto],
    description: 'Ephemeral file content for this turn only — not persisted verbatim into thread history',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(3, { message: vmsg('arrayMaxSize') })
  @ValidateNested({ each: true })
  @Type(() => ChatAttachmentDto)
  attachments?: ChatAttachmentDto[];

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description: 'Existing workspace documents manually picked to ground this turn in ("Apply documents" widget)',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5, { message: vmsg('arrayMaxSize') })
  @IsUUID(undefined, { each: true })
  documentRefs?: string[];

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description: 'Skills (docs/features/12) explicitly applied to this turn; enabled skills also join on trigger match',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5, { message: vmsg('arrayMaxSize') })
  @IsUUID(undefined, { each: true })
  skillIds?: string[];

  @ApiPropertyOptional({ enum: SKILL_TASK_ROLES, description: 'Required to apply installed packages on this turn.' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(SKILL_TASK_ROLES)
  taskRole?: SkillTaskRole;

  @ApiPropertyOptional({ format: 'uuid', description: 'Active project for skills when no page grounds this turn' })
  @IsOptional()
  @IsUUID()
  skillProjectId?: string;

  @ApiPropertyOptional({
    type: AssistantDraftDto,
    description:
      "The author's working copy, sent from the editor. Grounds the turn in it instead of the published page " +
      'and offers edit_draft, whose edits stream back as draft-edit frames and are never saved server-side.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => AssistantDraftDto)
  draft?: AssistantDraftDto;

  @ApiPropertyOptional({
    type: AssistantFlowAnswerDto,
    description:
      "Set when this message answers the open step of a question flow (#425); `content` is the readable " +
      'form the transcript shows. An answer to anything but the open question (or the one answered last) is a 409.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => AssistantFlowAnswerDto)
  answer?: AssistantFlowAnswerDto;

  @ApiPropertyOptional({
    type: A2uiActionDto,
    description:
      'Set when a component inside an A2UI surface was clicked (docs/features/92); `content` is the readable ' +
      "form the transcript shows. The action's name and resolved context reach the model as wrapped data.",
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => A2uiActionDto)
  a2uiAction?: A2uiActionDto;
}

export class AssistantAskDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  documentId!: string;

  @ApiProperty({
    example: 'Why do sessions get revoked on password reset?',
    maxLength: ASSISTANT_MESSAGE_MAX_CHARS,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(ASSISTANT_MESSAGE_MAX_CHARS, { message: vmsg('maxLength') })
  question!: string;

  @ApiPropertyOptional({ type: [AssistantAskTurnDto], description: 'Prior turns, most recent last' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20, { message: vmsg('arrayMaxSize') })
  @ValidateNested({ each: true })
  @Type(() => AssistantAskTurnDto)
  history?: AssistantAskTurnDto[];
}
