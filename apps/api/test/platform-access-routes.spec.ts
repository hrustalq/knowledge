import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { AccessService } from '../src/auth/access.service.js';
import { AclGuard } from '../src/auth/acl.guard.js';
import { ApiKeysService } from '../src/auth/api-keys.service.js';
import { AuditService } from '../src/auth/audit.service.js';
import { AuthFlowController } from '../src/auth/auth-flow.controller.js';
import { AuthFlowService } from '../src/auth/auth-flow.service.js';
import { AuthController } from '../src/auth/auth.controller.js';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { EditingPolicyService } from '../src/auth/editing-policy.service.js';
import { FeaturesService } from '../src/auth/features.service.js';
import { MeController } from '../src/auth/me.controller.js';
import { PlatformAccessPolicyService } from '../src/auth/platform-access-policy.service.js';
import { FRESH_PLATFORM_ACCESS_POLICY, type PlatformAccessPolicy } from '../src/auth/platform-access-policy.js';
import { SessionsService } from '../src/auth/sessions.service.js';
import { SsoProvidersController } from '../src/auth/sso/sso.controller.js';
import { SsoFlowService } from '../src/auth/sso/sso-flow.service.js';
import { TokenAuthService } from '../src/auth/token-auth.service.js';
import { UrlTicketsService } from '../src/auth/url-tickets.service.js';
import { ApiExceptionFilter } from '../src/common/api-exception.filter.js';
import { NoteSettingsService } from '../src/notes/note-settings.service.js';
import { AccessPolicyRegistry } from '../src/permissions/access-policy.js';
import { AclEventsService } from '../src/permissions/acl-events.service.js';
import { PermissionService } from '../src/permissions/permission.service.js';
import { PermissionsResolver } from '../src/permissions/permissions.resolver.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { PublicRateLimiter } from '../src/public/public-rate-limit.js';
import { WorkspacesController } from '../src/workspaces/workspaces.controller.js';
import { WorkspacesService } from '../src/workspaces/workspaces.service.js';
import { noAuthPolicy } from './auth-policy-fakes.js';

const credentials = { email: 'person@example.test', displayName: 'Person', password: 'correct horse' };

/** Real guards, controllers, stored-policy reader and session resolver, no external services. */
async function routes() {
  const policy: PlatformAccessPolicy = { ...FRESH_PLATFORM_ACCESS_POLICY };
  const config = new ConfigService({
    AUTH_MODE: 'api-key', AUTH_SSO_ENABLED: false, AUTH_PASSWORD_LOGIN_ENABLED: true,
    AUTH_SIGNUP_ENABLED: true, AUTH_REQUIRE_VERIFIED_EMAIL: false, AUTH_SESSION_TTL_HOURS: 1,
    WEB_BASE_URL: 'http://localhost', AUTH_VERIFY_TTL_HOURS: 1,
  });
  const user = { id: 'u', disabledAt: null, emailVerifiedAt: null, isAdmin: false, ...credentials };
  const prisma = {
    onboardingRequest: { findFirst: async () => null },
    platformAccessPolicy: { findUniqueOrThrow: async () => ({ revision: 1, policy }) },
    $queryRaw: async () => [{ id: user.id, policy }],
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string } }) => where.id === user.id ? user : null),
      create: vi.fn(async ({ data }: { data: { passwordHash: string } }) => Object.assign(user, data)),
      update: vi.fn(),
    },
    workspace: { create: vi.fn(async () => ({ id: 'w', name: 'Team' })) },
    workspaceMember: { findMany: async () => [], create: vi.fn() },
    emailVerificationToken: { create: vi.fn() },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
    withTransaction: async (fn: () => unknown) => fn(),
    onCommit: vi.fn(),
  };
  const sessions = {
    create: async () => ({ token: 'ks_test', session: { id: 's', expiresAt: new Date(Date.now() + 60_000) } }),
    resolve: async () => ({ user, id: 's', createdAt: new Date() }), touch: vi.fn(),
  };
  const audit = { record: vi.fn() };
  const platform = new PlatformAccessPolicyService(prisma as never, config as never, {} as never);
  const flow = new AuthFlowService(prisma as never, config as never, sessions as never, {} as never, audit as never, noAuthPolicy, platform);
  const sso = new SsoFlowService(prisma as never, config as never, {} as never, {} as never, flow, audit as never, noAuthPolicy, {} as never, {} as never);
  const workspaces = new WorkspacesService(prisma as never, audit as never, {} as never, {} as never, platform, {} as never, {} as never);
  const mod = await Test.createTestingModule({
    controllers: [AuthFlowController, AuthController, MeController, WorkspacesController, SsoProvidersController],
    providers: [
      TokenAuthService,
      { provide: ConfigService, useValue: config },
      { provide: PrismaService, useValue: prisma },
      { provide: SessionsService, useValue: sessions },
      { provide: AuditService, useValue: audit },
      { provide: PlatformAccessPolicyService, useValue: platform },
      { provide: AuthFlowService, useValue: flow },
      { provide: SsoFlowService, useValue: sso },
      { provide: WorkspacesService, useValue: workspaces },
      { provide: PublicRateLimiter, useValue: { hit: async () => true } },
      { provide: AccessService, useValue: { memberships: async () => [] } },
      { provide: NoteSettingsService, useValue: { availableFor: async () => false } },
      ...[AccessPolicyRegistry, AclEventsService, ApiKeysService, EditingPolicyService, FeaturesService, PermissionService,
        PermissionsResolver, UrlTicketsService].map(provide => ({ provide, useValue: {} })),
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: AclGuard },
    ],
  }).compile();
  const app = mod.createNestApplication({ logger: false });
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  return { app, http: request(app.getHttpServer()), policy, prisma, config };
}

describe('direct access policy enforcement (#2017)', () => {
  it('keeps closed or unfinished signup closed before account lookup, even with independent creation open', async () => {
    const { app, http, policy, prisma } = await routes();
    try {
      policy.workspaceCreation = 'self-service';
      for (const registration of ['invitation-only', 'approval-required'] as const) {
        policy.registration = registration;
        const options = await http.get('/v1/auth/sso/providers').expect(200);
        expect(options.body).toEqual({ enabled: false, providers: [], passwordLogin: true, signupEnabled: false, registrationRequestEnabled: registration === 'approval-required', emailVerificationRequired: true });
        await http.post('/v1/auth/signup').send({ ...credentials, via: 'sso', eligible: true }).expect(403);
      }
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('uses the current policy on signup, GET and PATCH /me and the actual creation route', async () => {
    const { app, http, policy, prisma, config } = await routes();
    try {
      policy.registration = 'open';
      config.set('AUTH_SIGNUP_ENABLED', false);
      const options = await http.get('/v1/auth/sso/providers').expect(200);
      expect(options.body).toMatchObject({ signupEnabled: true, emailVerificationRequired: true });
      const signup = await http.post('/v1/auth/signup').send(credentials).expect(201);
      const cookie = signup.headers['set-cookie'][0].split(';')[0];
      const headers = { Cookie: cookie, 'X-Requested-With': 'test' };
      const create = () => http.post('/v1/workspaces').set(headers).send({ name: 'Team' });
      expect(signup.body.me).toMatchObject({ emailVerificationRequired: true, canCreateWorkspace: false, memberships: [] });
      policy.workspaceCreation = 'self-service';
      expect((await create().expect(403)).body.details).toEqual({ reason: 'emailUnverified' });
      expect((await http.get('/v1/me').set(headers).expect(200)).body.canCreateWorkspace).toBe(false);
      policy.requireVerifiedEmail = false;
      for (const creation of ['approval-required', 'admin-only'] as const) {
        policy.workspaceCreation = creation;
        await create().expect(403);
      }
      expect(prisma.workspace.create).not.toHaveBeenCalled();
      policy.registration = 'invitation-only';
      policy.workspaceCreation = 'self-service';
      const me = await http.patch('/v1/me').set(headers).send({ locale: 'ru' }).expect(200);
      expect(me.body).toMatchObject({ emailVerificationRequired: false, canCreateWorkspace: true });
      await create().expect(201);
      expect(prisma.workspaceMember.create).toHaveBeenCalledWith({ data: { workspaceId: 'w', userId: 'u', role: 'admin', trustedOperator: true } });
    } finally {
      await app.close();
    }
  });
});
