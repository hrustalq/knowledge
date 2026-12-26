import { Body, Controller, ForbiddenException, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import type { AdminSetupPreview, SessionCookieResponse } from '@knowledge/contracts';
import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import type { Request, Response } from 'express';
import { requestMeta } from '../common/client-ip.js';
import { CachePolicy } from '../common/http-cache.js';
import { Returns } from '../common/returns.decorator.js';
import { t } from '../i18n/t.js';
import { Public } from './access.decorator.js';
import { AdminSetupService } from './admin-setup.service.js';
import { AuthRateLimit, AuthRateLimitGuard } from './auth-rate-limit.guard.js';
import { cookieCsrfOk, setSessionCookie } from './session-cookie.js';

class AdminLinkDto {
  @ApiProperty({ description: 'One-time credential from the operator link fragment' })
  @IsString()
  @Matches(/^ka_[0-9a-f]{64}$/)
  token!: string;
}

class RedeemAdminLinkDto extends AdminLinkDto {
  @ApiProperty()
  @IsEmail()
  confirmedEmail!: string;

  @ApiProperty({ minLength: 8, maxLength: 200 })
  @IsString()
  @MinLength(8)
  @MaxLength(200)
  password!: string;
}

@ApiTags('auth')
@CachePolicy('no-store')
@Controller('v1/auth/admin-setup')
@UseGuards(AuthRateLimitGuard)
export class AdminSetupController {
  constructor(private readonly setup: AdminSetupService, private readonly config: ConfigService) {}

  @Public()
  @Post('inspect')
  @HttpCode(200)
  @AuthRateLimit('verify')
  @Returns('AdminSetupPreview')
  @ApiOperation({ summary: 'Check an operator link and display the target without spending it' })
  inspect(@Body() body: AdminLinkDto): Promise<AdminSetupPreview> {
    return this.setup.inspect(body.token);
  }

  @Public()
  @Post('redeem')
  @HttpCode(200)
  @AuthRateLimit('reset')
  @Returns('SessionCookieResponse')
  @ApiOperation({ summary: 'Confirm the administrator, set a password and open an HttpOnly session. 410 for unavailable links' })
  async redeem(
    @Body() body: RedeemAdminLinkDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionCookieResponse> {
    if (!cookieCsrfOk(req)) throw new ForbiddenException(t('error.auth.csrf'));
    const issued = await this.setup.redeem(body.token, body.confirmedEmail, body.password, requestMeta(req));
    const { ok } = setSessionCookie(res, issued, this.config.getOrThrow<string>('WEB_BASE_URL'));
    return { ok };
  }
}
