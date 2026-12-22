import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { currentAccess } from '../auth/access-context.js';
import type { Env } from '../config/env.js';

/** Who one entry answers for, carried beside its value so a drop never parses a key string. */
export interface AccessCacheOwner {
  workspaceId: string;
  userId: string;
}

interface AccessCacheEntry extends AccessCacheOwner {
  value: unknown;
  /** `Date.now()` when the value was stored; the TTL is counted from here. */
  at: number;
}

/**
 * Stores between sweeps of the expired entries. An expired entry is otherwise
 * only noticed when its own key is read again, so a process that met a person
 * once would keep both of their entries for its whole life.
 */
const SWEEP_EVERY = 256;

/**
 * The process-local cache for the two facts every guard reads (#1652,
 * docs/features/90 phase 2): a workspace's membership row and one caller's
 * `AccessScope`.
 *
 * A `Map` on this process and nothing else. An answer that depends on who asks
 * may not be shared between people or processes (docs/architecture/10), so no
 * part of it goes to Redis; the key carries the workspace and the person, and
 * the scope key also carries the API-key identity, because `readOnly` comes
 * from the key rather than the user.
 *
 * Invalidation is the events the app already publishes: `AclEventsService`
 * drops the writing process's entries before it publishes, and
 * `AccessCacheInvalidator` drops them from the frame on every other process.
 * `ACCESS_CACHE_TTL_MS` is the backstop for a frame that never arrives, and it
 * bounds a read that was already in flight when the drop ran.
 *
 * A `null` membership row is a fact and is cached like any other value; a
 * rejected load is not, so a transient PostgreSQL failure costs one call
 * instead of the whole TTL.
 *
 * A drop bumps a generation. A load that started before the drop returns its
 * value to the caller that asked, but is not stored: the next call loads again
 * instead of inheriting an answer the drop was meant to retire.
 */
@Injectable()
export class AccessCacheService {
  private readonly entries = new Map<string, AccessCacheEntry>();
  private readonly ttlMs: number;
  /** Stores since the last sweep — see `SWEEP_EVERY` and `sweepExpired`. */
  private stores = 0;
  /** Bumped by every drop; a load spanning one must not store its value. */
  private generation = 0;

  constructor(config: ConfigService<Env, true>) {
    this.ttlMs = config.get('ACCESS_CACHE_TTL_MS', { infer: true });
  }

  /**
   * The cached value for `key`, or `load()`'s, which is stored for the next
   * caller until the TTL runs out.
   *
   * `owner` is what a drop matches on; it is never derived from `key`. A
   * rejected `load()` propagates and stores nothing — not even the expired
   * entry it replaced. With `ACCESS_CACHE_TTL_MS=0` every call loads and
   * nothing is stored, so the cache is invisible when disabled. A value whose
   * load overlapped a drop is returned but not stored.
   */
  async get<T>(key: string, owner: AccessCacheOwner, load: () => Promise<T>): Promise<T> {
    if (this.ttlMs === 0 || currentAccess()?.fresh) return load();
    const cached = this.entries.get(key);
    if (cached) {
      if (Date.now() - cached.at < this.ttlMs) return cached.value as T;
      // Dropped now rather than left for the write below: a load that rejects
      // must leave no entry behind at all.
      this.entries.delete(key);
    }
    // Read before the await: a drop that lands while the load is in flight is
    // exactly the answer the drop was retiring, so it must not be stored.
    const generation = this.generation;
    const value = await load();
    if (generation !== this.generation) return value;
    this.entries.set(key, {
      workspaceId: owner.workspaceId.toLowerCase(),
      userId: owner.userId.toLowerCase(),
      value,
      at: Date.now(),
    });
    if (++this.stores >= SWEEP_EVERY) {
      this.stores = 0;
      this.sweepExpired();
    }
    return value;
  }

  /** Every entry of one workspace, both kinds — what `acl.changed` invalidates. */
  dropWorkspace(workspaceId: string): void {
    this.generation += 1;
    const id = workspaceId.toLowerCase();
    for (const [key, entry] of this.entries) {
      if (entry.workspaceId === id) this.entries.delete(key);
    }
  }

  /**
   * The named people's entries in one workspace only — what
   * `permissions.changed` invalidates. Another person's entry in the same
   * workspace, and the same person's entry in another workspace, survive.
   */
  dropUsers(workspaceId: string, userIds: readonly string[]): void {
    this.generation += 1;
    const workspace = workspaceId.toLowerCase();
    const users = new Set(userIds.map((id) => id.toLowerCase()));
    for (const [key, entry] of this.entries) {
      if (entry.workspaceId === workspace && users.has(entry.userId)) this.entries.delete(key);
    }
  }

  /**
   * Every workspace's entries for one person — a person-wide change, such as a
   * platform-admin flag, has no workspace to name. Cross-process invalidation
   * has no frame for this shape, so another process is bounded by the TTL;
   * `AclEventsService.platformAdminChanged` owns that call.
   */
  dropUser(userId: string): void {
    this.generation += 1;
    const id = userId.toLowerCase();
    for (const [key, entry] of this.entries) {
      if (entry.userId === id) this.entries.delete(key);
    }
  }

  /**
   * Drops every entry past its TTL. Called on the store counter, never on a
   * read: `get` notices an expired entry only for the key it was asked about,
   * so without this the map would keep everyone this process ever answered for,
   * long after their values stopped being usable.
   */
  private sweepExpired(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, entry] of this.entries) {
      if (entry.at <= cutoff) this.entries.delete(key);
    }
  }
}

/**
 * `member:{workspaceId}:{userId}` — the membership row the workspace gate reads.
 *
 * Exported so no caller spells the key differently. A drop matches on the
 * owner stored beside the value, so the format is not parsed anywhere. Both ids
 * are lower-cased: a UUID reaches a route in any casing, while PostgreSQL and
 * the event frames spell it canonical lower-case, and an entry keyed on the
 * caller's casing could never be dropped by an event.
 */
export function memberCacheKey(workspaceId: string, userId: string): string {
  return `member:${workspaceId.toLowerCase()}:${userId.toLowerCase()}`;
}

/**
 * `scope:{workspaceId}:{userId}:{apiKeyId|session}` — one caller's `AccessScope`.
 *
 * The key identity is part of the key because `readOnly` comes from the key
 * rather than the user: a read-only key and a write key of one person hold
 * different scopes and must not answer for each other. A session has no key
 * id, so the literal `session` stands in its place. The ids are lower-cased for
 * the reason `memberCacheKey` gives.
 */
export function scopeCacheKey(workspaceId: string, userId: string, apiKeyId: string | null): string {
  return `scope:${workspaceId.toLowerCase()}:${userId.toLowerCase()}:${apiKeyId?.toLowerCase() ?? 'session'}`;
}
