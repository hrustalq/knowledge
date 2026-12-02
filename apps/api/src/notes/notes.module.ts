import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { AuthCoreModule } from '../auth/auth-core.module.js';
import { PermissionsCoreModule } from '../permissions/permissions-core.module.js';
import { RedisModule } from '../redis/redis.module.js';
import { PublicRateLimiter } from '../public/public-rate-limit.js';
import { NoteProposalSweeper } from './note-audit.propose.js';
import { NoteIngestController } from './note-ingest.controller.js';
import { NoteIngestKeysController } from './note-ingest-keys.controller.js';
import { NoteIngestKeysService } from './note-ingest-keys.service.js';
import { NotesCoreModule } from './notes-core.module.js';
import { NotesController } from './notes.controller.js';
import { SlackController } from './slack/slack.controller.js';
import { SlackEventsController } from './slack/slack-events.controller.js';
import { SlackEventsService } from './slack/slack-events.service.js';
import { SlackOauthService } from './slack/slack-oauth.service.js';
import { ZoomController } from './zoom/zoom.controller.js';
import { ZoomOauthService } from './zoom/zoom-oauth.service.js';
import { ZoomWebhookController } from './zoom/zoom-webhook.controller.js';
import { ZoomWebhookService } from './zoom/zoom-webhook.service.js';

/**
 * Notes (#1390), API side. Controller-bearing, so never imported by the worker
 * or the MCP process. `NoteProposalSweeper` lives here because opening a merge
 * request needs `AgentFindingsService`, as `MemoPublishSweeper` does — and not
 * in `NotesCoreModule`, which the API *and* the MCP process load: a sweeper
 * there would tick twice.
 *
 * The ingestion routes (#1473) live here for the same reason: a public signed
 * route and a session-only credential route are API doors, and the sealing key
 * is the API's. `RedisModule` supplies the `PublicStore` behind
 * `PublicRateLimiter`, which the module provides itself — the `GitModule` and
 * `ApiRunnerCoreModule` shape, rather than importing the whole `PublicModule`
 * for one stateless counter.
 *
 * The Zoom grant (#1490) is the same kind of door: `ZoomController` is public
 * at its callback and session-only elsewhere, and `ZoomOauthService` seals a
 * credential with the API's key. It lives under `v1/zoom` rather than
 * `v1/notes/zoom` because `NotesController`'s `@Get(':id')` is declared first
 * and would claim the literal segment.
 *
 * The Zoom event door (#1491) is that subscription's other half:
 * `ZoomWebhookController` is `@Public` with the app Secret Token's signature as
 * its whole authentication, and `ZoomWebhookService` writes through the same
 * `NotesService.create` the signed ingest route calls, as the grant holder's
 * principal. No ingest key is minted for it, and no row is written for a
 * delivery no note can come from.
 *
 * The Slack pair (#1493) is the same shape with two callers on one route:
 * `SlackController` is the person's grant (public at its callback, session-only
 * elsewhere, also under `v1/slack`), and `SlackEventsController` is the app's
 * request URL — `@Public`, `@ApiExcludeEndpoint`, the signing secret over the
 * raw body — which takes the Events API's JSON and a `/note` command's
 * urlencoded body and writes through that same create.
 */
@Module({
  imports: [NotesCoreModule, AiModule, AuthCoreModule, PermissionsCoreModule, RedisModule],
  controllers: [
    NotesController,
    NoteIngestKeysController,
    NoteIngestController,
    ZoomController,
    ZoomWebhookController,
    SlackController,
    SlackEventsController,
  ],
  providers: [
    NoteProposalSweeper,
    NoteIngestKeysService,
    PublicRateLimiter,
    ZoomOauthService,
    ZoomWebhookService,
    SlackOauthService,
    SlackEventsService,
  ],
})
export class NotesModule {}
