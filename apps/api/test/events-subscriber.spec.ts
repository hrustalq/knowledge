import { describe, expect, it } from 'vitest';
import { EventsSubscriber } from '../src/events/events.subscriber.js';

/**
 * The subscriber's boot contract (#1652). `PermissionsCoreModule` loads it in
 * every ACL-checking process, including the stdio MCP entrypoint, which is
 * designed to run with no Redis at all. Awaiting the first subscribe there held
 * Nest's init for as long as ioredis retried (~74 s against a refused port), so
 * the MCP client's `initialize` timed out before the server answered.
 */
describe('EventsSubscriber boot', () => {
  it('returns from onModuleInit without waiting for an unreachable Redis', async () => {
    const subscriber = new EventsSubscriber({ get: () => 'redis://127.0.0.1:1' } as never);
    try {
      const started = Date.now();
      await subscriber.onModuleInit();
      // A blocking attach spends at least the 2 s connect timeout (and in the
      // old code ~74 s); the fire-and-forget path returns in single digits.
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      subscriber.onModuleDestroy();
    }
  });
});
