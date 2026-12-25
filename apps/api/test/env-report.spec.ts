import { describe, expect, it } from 'vitest';
import { envSchema, providedEnvKeys, validateEnv } from '../src/config/env.js';
import { CREDENTIAL_NAME, envGroupOf, envReport, NOT_SECRET_ENV_KEYS, SECRET_ENV_KEYS } from '../src/config/env-report.js';

const KEYS = Object.keys(envSchema.shape);
const REQUIRED = {
  DATABASE_URL: 'postgresql://knowledge:hunter2@db:5432/knowledge',
  REDIS_URL: 'redis://:hunter2@redis:6379',
  S3_ENDPOINT: 'http://minio:9000',
  S3_ACCESS_KEY: 'AKIA-hunter2',
  S3_SECRET_KEY: 'hunter2',
  S3_BUCKET: 'knowledge',
  ARCADE_URL: 'http://root:hunter2@arcadedb:2480',
  ARCADE_DB: 'knowledge',
  ARCADE_USER: 'root',
  ARCADE_PASSWORD: 'hunter2',
};

describe('env report (#1237)', () => {
  it('classifies every key whose name looks like a credential', () => {
    const unclassified = KEYS.filter((k) => CREDENTIAL_NAME.test(k) && !SECRET_ENV_KEYS.has(k) && !NOT_SECRET_ENV_KEYS.has(k));
    expect(unclassified).toEqual([]);
    // Both lists name real keys, and never the same one.
    for (const k of [...SECRET_ENV_KEYS, ...NOT_SECRET_ENV_KEYS]) expect(KEYS).toContain(k);
    expect([...SECRET_ENV_KEYS].filter((k) => NOT_SECRET_ENV_KEYS.has(k))).toEqual([]);
  });

  it('never returns a secret, nor a URL credential under any key', () => {
    const env = validateEnv({ ...REQUIRED, OPENSEARCH_URL: 'https://admin:hunter2@search:9200', ASSISTANT_API_KEY: 'sk-hunter2', MCP_STDIO_API_KEY: 'kn_hunter2' });
    const report = envReport(env, providedEnvKeys());
    expect(report.map((e) => e.key)).toEqual(KEYS);
    expect(JSON.stringify(report)).not.toContain('hunter2');
    const byKey = new Map(report.map((e) => [e.key, e]));
    expect(byKey.get('ASSISTANT_API_KEY')).toMatchObject({ secret: true, set: true, value: null });
    expect(byKey.get('EMBEDDINGS_API_KEY')).toMatchObject({ secret: true, set: false, value: null });
    expect(byKey.get('OPENSEARCH_URL')?.value).toBe('https://search:9200/');
    expect(byKey.get('ARCADE_URL')?.value).toBe('http://arcadedb:2480/');
  });

  it('says env for a key the environment set and default for one it did not', () => {
    const env = validateEnv({ ...REQUIRED, PORT: '4000', LOG_LEVEL: undefined });
    const byKey = new Map(envReport(env, providedEnvKeys()).map((e) => [e.key, e]));
    expect(byKey.get('PORT')).toMatchObject({ source: 'env', value: 4000 });
    expect(byKey.get('HTTP_BODY_LIMIT')).toMatchObject({ source: 'default', value: '2mb' });
    expect(byKey.get('LOG_LEVEL')?.source).toBe('default');
  });

  it('files keys by their longest prefix', () => {
    expect(envGroupOf('SKILL_SCRIPTS_ENABLED')).toBe('agents');
    expect(envGroupOf('AI_READABLE_ENABLED')).toBe('publishing');
    expect(envGroupOf('AI_PLUGINS_ALLOW_PRIVATE_URLS')).toBe('ai');
    expect(envGroupOf('WEB_SOURCES_ENABLED')).toBe('connectors');
    // The group map, pinned ahead of the phases that add the two knobs: they must not land under `other`.
    expect(envGroupOf('NOTES_ENABLED')).toBe('notes');
    expect(envGroupOf('NOTE_AUDIO_RETENTION_DAYS')).toBe('notes');
    expect(envGroupOf('NOTE_AUDIT_MAX_WORKSPACES')).toBe('notes');
    // A voice profile is a memo feature (#1403): its ceiling files with the memos page.
    expect(envGroupOf('VOICE_PROFILES_ENABLED')).toBe('memos');
    // The sampling floor is the same feature's (#1561): it must not land under `other`.
    expect(envGroupOf('SPEAKER_MIN_SECONDS')).toBe('memos');
    // The Zoom grant is the notes feature's, not the connectors page's (#1490).
    expect(envGroupOf('ZOOM_OAUTH_CLIENT_ID')).toBe('notes');
    expect(envGroupOf('ZOOM_OAUTH_CLIENT_SECRET')).toBe('notes');
    // The Slack grant and its event door are the same feature's (#1493): neither
    // secret may fall under `other`, and neither is a connector's.
    expect(envGroupOf('SLACK_CLIENT_ID')).toBe('notes');
    expect(envGroupOf('SLACK_CLIENT_SECRET')).toBe('notes');
    expect(envGroupOf('SLACK_SIGNING_SECRET')).toBe('notes');
    expect(SECRET_ENV_KEYS.has('SLACK_CLIENT_SECRET')).toBe(true);
    expect(SECRET_ENV_KEYS.has('SLACK_SIGNING_SECRET')).toBe(true);
    expect(KEYS.filter((k) => envGroupOf(k) === 'other')).toEqual([]);
  });
});
