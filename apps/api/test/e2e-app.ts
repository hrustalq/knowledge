import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { SCIM_CONTENT_TYPE } from '../src/common/scim-error-body.js';
import { validationExceptionFactory } from '../src/common/validation.js';
import type { Env } from '../src/config/env.js';

/**
 * The HTTP app the way `src/main.ts` builds it: the `ws` adapter (without it
 * `init()` exits the process looking for socket.io), the global validation
 * pipe and the error filter. `extraImports` lets a spec add a worker-side
 * module — an ingestion consumer, say — so a write can be followed to
 * `indexed` without depending on whether `make dev`'s worker is up.
 *
 * Two options are `main.ts`'s rather than Express's defaults, because a spec
 * that needs them cannot be written without:
 *
 * - `rawBody` — the signed routes (connector webhooks, `POST /v1/notes/ingest`)
 *   verify an HMAC over the exact bytes sent. Without it `req.rawBody` is
 *   `undefined`, the signature is checked against an empty string and every
 *   delivery is a 401 that reads as a wrong secret.
 * - the `HTTP_BODY_LIMIT` parser — Express's own default is 100 kB, below
 *   `NOTE_INGEST_MAX_BYTES` (1 MiB), so the ingest's own 413 would be answered
 *   by body-parser's untranslated one and its cap could never be observed. It
 *   also keeps `rawBody` working: `useBodyParser` forwards the app's option
 *   and reattaches the verify hook. Registered before `init()`, as in `main.ts`
 *   — the framework skips a parser already applied, so the order is the point.
 *
 * e2e specs run against live infra (`make infra-up`, apps/api/.env) and are
 * not part of `make verify` or CI: `bun run --filter @knowledge/api test:e2e`.
 */
export async function createE2eApp(extraImports: unknown[] = []): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule, ...(extraImports as never[])],
  }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true, logger: false });
  app.useWebSocketAdapter(new WsAdapter(app));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, exceptionFactory: validationExceptionFactory }));
  app.useGlobalFilters(new ApiExceptionFilter());
  // main.ts's parser, before init(): the raw body is the signed routes' input, and
  // the 2 MB ceiling keeps the ingest's own 1 MiB refusal reachable.
  const bodyLimit = app.get<ConfigService<Env, true>>(ConfigService).get('HTTP_BODY_LIMIT', { infer: true });
  app.useBodyParser('json', { limit: bodyLimit, type: ['application/json', SCIM_CONTENT_TYPE] });
  app.useBodyParser('urlencoded', { limit: bodyLimit, extended: true });
  await app.get(PlatformAccessPolicyService).initialize();
  await app.init();
  return app;
}
