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
 */
@Module({
  imports: [NotesCoreModule, AiModule, AuthCoreModule, PermissionsCoreModule, RedisModule],
  controllers: [NotesController, NoteIngestKeysController, NoteIngestController],
  providers: [NoteProposalSweeper, NoteIngestKeysService, PublicRateLimiter],
})
export class NotesModule {}
