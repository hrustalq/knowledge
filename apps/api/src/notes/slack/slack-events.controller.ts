import { Controller, Headers, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../../auth/access.decorator.js';
import { SlackEventsService } from './slack-events.service.js';

/**
 * Slack's app-level request URL (#1493, docs/features/88 § Ingestion).
 *
 * **One route, two callers.** The Events API posts JSON (`{ type }`) and a
 * slash command posts `application/x-www-form-urlencoded` (`{ command }`);
 * both reach `POST /v1/slack/events` because a Slack app has one Request URL
 * for the Events API and one for each command, and there is no reason for this
 * repo to expose two. `@nestjs/platform-express` installs the same `verify`
 * hook on the json *and* the urlencoded parser, so `req.rawBody` exists for
 * both and the signature is checked over the bytes Slack signed either way.
 *
 * **The route is not a notes route.** It lives at `POST /v1/slack/events`,
 * outside `/v1/notes`, so the doc's "the one notes route outside the bearer
 * model" stays literally true. `@Public()` on purpose: Slack holds no session
 * of ours, and the app's Signing Secret over the raw body is the whole
 * authentication — the handler is the door, exactly as the signed ingest route
 * is. A refusal is thrown and answered by the repo's exception filter: one 401
 * with one message for every failure of the credential.
 *
 * The status and the body are written explicitly, because Slack's own contract
 * needs three shapes here: the handshake's `{ challenge }`, a note's id, and an
 * **empty** 200 for an acknowledged command. `@ApiExcludeEndpoint()` keeps the
 * route out of the OpenAPI document and the generated client: this is a
 * machine caller's route, and the feature doc is its contract.
 */
@ApiTags('notes')
@Controller('v1/slack')
export class SlackEventsController {
  constructor(private readonly events: SlackEventsService) {}

  @Post('events')
  @Public()
  @ApiExcludeEndpoint() // a machine caller's route, like the connector webhooks and the signed ingest
  async receive(
    @Headers() headers: Record<string, string | undefined>,
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
  ): Promise<void> {
    const { status, body } = await this.events.receive(headers, req.rawBody ?? Buffer.alloc(0), req.body);
    if (body === null) res.status(status).end();
    else res.status(status).json(body);
  }
}
