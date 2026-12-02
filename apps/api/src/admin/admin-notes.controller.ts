import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import type { AdminNotesResponse } from '@knowledge/contracts';
import { PlatformAdmin } from '../auth/access.decorator.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { AdminNotesService } from './admin-notes.service.js';

/**
 * The window the notes read covers (#1506). Any whole number of hours 1–720,
 * unlike the errors list's fixed `ADMIN_ERROR_PERIODS`: this is a free window an
 * operator picks, not a period the console offers.
 */
export class AdminNotesQueryDto {
  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 720, description: 'Hours back from now, 1–720. Omitted: 24' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(720)
  hours?: number;
}

/** The admin console's notes view (#1506), over the notes tables. Read-only, aggregates only. */
@ApiTags('admin')
@PlatformAdmin()
@Controller('v1/admin')
export class AdminNotesController {
  constructor(private readonly notes: AdminNotesService) {}

  @Get('notes')
  @CachePolicy('no-store')
  @Returns('AdminNotesResponse')
  @ApiOperation({
    summary:
      'Notes by status, audit runs with the empty-audit rate and p95, failed jobs by stage and model spend over a window (platform admin)',
  })
  read(@Query() q: AdminNotesQueryDto): Promise<AdminNotesResponse> {
    return this.notes.read(q.hours ?? 24);
  }
}
