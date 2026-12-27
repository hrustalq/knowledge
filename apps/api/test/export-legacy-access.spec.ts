import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('exports only validated legacy settings with process, API and root precedence (#2064)', () => {
  const root = mkdtempSync(join(tmpdir(), 'legacy-access-'));
  const cwd = join(root, 'apps/api');
  const input = readFileSync(new URL('../../../scripts/export-legacy-access.mjs', import.meta.url));
  try {
    mkdirSync(join(cwd, 'dist/config'), { recursive: true });
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(cwd, 'node_modules'), 'junction');
    // Exercise real Nest env resolution with an isolated stand-in for the
    // previous binary. The current validator no longer has a signup flag.
    writeFileSync(join(cwd, 'dist/config/env.js'), `
      export function validateEnv(config) {
        return {
          ...config,
          AUTH_SIGNUP_ENABLED: config.AUTH_SIGNUP_ENABLED !== 'false',
          AUTH_REQUIRE_VERIFIED_EMAIL: config.AUTH_REQUIRE_VERIFIED_EMAIL === 'true',
          AUTH_DEFAULT_WORKSPACE_ID: config.AUTH_DEFAULT_WORKSPACE_ID ?? '',
          AUTH_DEFAULT_ROLE: config.AUTH_DEFAULT_ROLE ?? 'viewer',
        };
      }
    `);
    const run = (env = {}) => JSON.parse(execFileSync(process.execPath, ['--input-type=module'], {
      cwd, env, input, encoding: 'utf8',
    }));
    writeFileSync(join(root, '.env'), 'AUTH_SIGNUP_ENABLED=false\nAUTH_REQUIRE_VERIFIED_EMAIL=true\nPRIVATE=ignored\n');
    writeFileSync(join(cwd, '.env'), 'AUTH_DEFAULT_ROLE=editor\n');
    expect(run()).toEqual({ signupEnabled: false, requireVerifiedEmail: true, workspaceId: '', role: 'editor' });
    writeFileSync(join(cwd, '.env'), 'AUTH_SIGNUP_ENABLED=true\n');
    expect(run().signupEnabled).toBe(true);
    expect(run({ AUTH_SIGNUP_ENABLED: 'false' }).signupEnabled).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
