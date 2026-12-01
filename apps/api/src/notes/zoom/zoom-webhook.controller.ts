import { Controller, Headers, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../../auth/access.decorator.js';
import { ZoomWebhookService } from './zoom-webhook.service.js';

/**
 * Zoom's app-level event subscription (#1491, docs/features/88 § Ingestion).
 *
 * **The route is not a notes route.** It lives at `POST /v1/zoom/webhook`,
 * outside `/v1/notes`, so the doc's "the one notes route outside the bearer
 * model" stays literally true. `@Public()` on purpose: Zoom holds no session
 * of ours, and the app Secret Token's signature over the raw body is the whole
 * authentication — the handler is the door, exactly as the signed ingest route
 * is.
 *
 * The body is read from `req.rawBody` because the signature covers the bytes
 * Zoom sent, not a re-serialisation of them (`main.ts` already ships
 * `rawBody: true`). `@ApiExcludeEndpoint()` keeps it out of the OpenAPI
 * document and the generated client: this is a machine caller's route, and
 * `docs/features/88` § *Ingestion* is its contract.
 *
 * The status is written explicitly — the handshake is the one 200, every event
 * is a 202 — so this handler uses `@Res()` rather than Nest's default 201. A
 * refusal is thrown and answered by the repo's exception filter: one 401 with
 * one message for every failure of the credential.
 */
@ApiTags('notes')
@Controller('v1/zoom')
export class ZoomWebhookController {
  constructor(private readonly webhooks: ZoomWebhookService) {}

  @Post('webhook')
  @Public()
  @ApiExcludeEndpoint() // a machine caller's route, like the connector webhooks and the signed ingest
  async receive(
    @Headers() headers: Record<string, string | undefined>,
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
  ): Promise<void> {
    const { status, body } = await this.webhooks.receive(headers, req.rawBody ?? Buffer.alloc(0));
    res.status(status).json(body);
  }
}
