// Offline bridge for an old API checkout or container. Resolve the validator
// and Nest from that installation even when running this file over stdin.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = resolve('dist/config/env.js');
const { ConfigModule } = createRequire(entry)('@nestjs/config');
const { validateEnv } = await import(pathToFileURL(entry).href);

let snapshot;
await ConfigModule.forRoot({
  // Match the old BootstrapModule exactly. Nest merges process.env last.
  envFilePath: ['.env', '../../.env'],
  validate(config) {
    const old = validateEnv(config);
    snapshot = {
      signupEnabled: old.AUTH_SIGNUP_ENABLED,
      requireVerifiedEmail: old.AUTH_REQUIRE_VERIFIED_EMAIL,
      workspaceId: old.AUTH_DEFAULT_WORKSPACE_ID,
      role: old.AUTH_DEFAULT_ROLE,
    };
    return old;
  },
});
if (typeof snapshot?.signupEnabled !== 'boolean' || typeof snapshot.requireVerifiedEmail !== 'boolean'
    || typeof snapshot.workspaceId !== 'string' || typeof snapshot.role !== 'string') {
  throw new Error('Use the running environment-controlled API and its compiled validator.');
}
console.log(JSON.stringify(snapshot));
