declare const __CLI_VERSION__: string | undefined;

/**
 * The CLI's own version, stamped from `packages/cli/package.json` at build time
 * (tsup `define`). It tracks the product tag (`vX.Y.Z`, docs/versioning.md);
 * the fallback is what an unbundled test sees.
 */
export const CLI_VERSION: string = typeof __CLI_VERSION__ === 'string' ? __CLI_VERSION__ : '0.0.0-dev';
