import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { emptyConfig, writeConfig, type Profile } from '../src/config.js';
import { hookSessionId, parsePayload, runHook } from '../src/hooks.js';
import { configPath } from '../src/paths.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempHome(): NodeJS.ProcessEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-cli-hook-'));
  tempDirs.push(dir);
  return { HOME: dir };
}

describe('hook runtime', () => {
  it('is a silent no-op for an event with no handler', async () => {
    const env = tempHome();
    const outcome = await runHook('stop', '{"session_id":"abc"}', { env });
    expect(outcome).toEqual({ stdout: '', exitCode: 0 });
  });

  it('never throws on malformed input or an unreadable config', async () => {
    const env = tempHome();
    fs.mkdirSync(path.dirname(configPath(env)), { recursive: true });
    fs.writeFileSync(configPath(env), '{ not json');
    expect(await runHook('session-start', 'not json at all', { env })).toEqual({ stdout: '', exitCode: 0 });
  });

  it('gives a handler the parsed payload and the resolved profile', async () => {
    const env = tempHome();
    const cfg = emptyConfig();
    cfg.profiles.default = { url: 'https://kb.test', apiKey: 'kn_x' };
    writeConfig(cfg, configPath(env));
    const seen: { payload: Record<string, unknown>; profile: Profile | null }[] = [];
    const outcome = await runHook(
      'session-start',
      '{"session_id":"s-1","cwd":"/repo"}',
      {
        env,
        handlers: {
          'session-start': ({ payload, profile }) => {
            seen.push({ payload, profile });
            return 'remember this';
          },
        },
      },
    );
    expect(outcome).toEqual({ stdout: 'remember this\n', exitCode: 0 });
    expect(seen[0]!.payload.session_id).toBe('s-1');
    expect(seen[0]!.profile!.url).toBe('https://kb.test');
  });

  it('swallows a handler that throws', async () => {
    const outcome = await runHook(
      'stop',
      '{}',
      {
        handlers: {
          stop: () => {
            throw new Error('boom');
          },
        },
      },
    );
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toBe('');
  });

  it('reads the session id from either harness protocol, refusing anything unsafe', () => {
    expect(hookSessionId({ session_id: 'abc-1' })).toBe('abc-1');
    expect(hookSessionId({ conversation_id: 'conv_2' })).toBe('conv_2');
    expect(hookSessionId({ session_id: '../etc/passwd' })).toBeNull();
    expect(hookSessionId({})).toBeNull();
    expect(parsePayload('[1,2]')).toEqual({});
  });
});
