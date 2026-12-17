import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

/**
 * The published `@hrustalq/knowledge-cli` is one bundled file (`dist/index.js`, run by
 * `bin.knowledge`): the buildless workspace packages (`@knowledge/setup`,
 * `@knowledge/contracts`) are inlined from source, and the two runtime
 * dependencies (`smol-toml`, `@clack/prompts`) stay external so npm installs
 * them. `CLI_VERSION` is stamped from this package's version, which tracks the
 * product tag (`docs/versioning.md`).
 */
export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  outDir: 'dist',
  clean: true,
  splitting: false,
  sourcemap: false,
  minify: false,
  banner: { js: '#!/usr/bin/env node' },
  define: { __CLI_VERSION__: JSON.stringify(pkg.version) },
  external: ['smol-toml', '@clack/prompts'],
});
