import { DEFAULT_MEMBERSHIP_ROLES, UUID_RE, type InvitationRole } from '@knowledge/contracts';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, Matches, MaxLength } from 'class-validator';
import { SignupDto } from '../auth/auth-flow.dto.js';

export class CreateInvitationDto {
  @ApiProperty()
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @ApiProperty({ enum: DEFAULT_MEMBERSHIP_ROLES })
  @IsIn(DEFAULT_MEMBERSHIP_ROLES)
  role!: InvitationRole;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(UUID_RE)
  projectId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(UUID_RE)
  documentId?: string;
}

export class InvitationTokenDto {
  @ApiProperty()
  @Matches(/^ki_[a-f0-9]{64}$/)
  token!: string;
}

export class AcceptInvitationDto extends InvitationTokenDto {
  @ApiPropertyOptional({ description: 'Confirmation returned by review for a closed registration' })
  @IsOptional()
  @Matches(/^[a-f0-9]{64}$/)
  reviewId?: string;
}

export class InvitationSignupDto extends SignupDto {
  @ApiProperty()
  @Matches(/^ki_[a-f0-9]{64}$/)
  token!: string;
}
