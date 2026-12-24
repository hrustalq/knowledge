import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { emptyConfig, isStaleBinding, matchDirectoryBinding, type DirectoryBinding } from '../src/config.js';
import { canonicalDirectory } from '../src/paths.js';
import { resolveTarget } from '../src/target.js';

function tree() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-bindings-')));
  onTestFinished(() => fs.rmSync(base, { recursive: true, force: true }));
  const shop = path.join(base, 'shop');
  const docs = path.join(shop, 'docs');
  const api = path.join(docs, 'api');
  const src = path.join(shop, 'src');
  const sibling = path.join(base, 'shop-old');
  for (const dir of [api, src, sibling]) fs.mkdirSync(dir, { recursive: true });
  const parent: DirectoryBinding = { root: shop, profile: 'work', workspaceId: 'W1', projectId: 'P1' };
  const child = { ...parent, root: docs, projectId: 'P2' };
  return { base, shop, docs, api, src, sibling, parent, child };
}

describe('directory binding lookup', () => {
  it('selects the deepest directory on a path boundary in either order', () => {
    const { shop, docs, api, src, sibling, parent, child } = tree();
    for (const bindings of [[parent, child], [child, parent]]) {
      expect(matchDirectoryBinding(bindings, shop)).toEqual({ kind: 'matched', binding: parent });
      expect(matchDirectoryBinding(bindings, src)).toEqual({ kind: 'matched', binding: parent });
      expect(matchDirectoryBinding(bindings, docs)).toEqual({ kind: 'matched', binding: child });
      expect(matchDirectoryBinding(bindings, api)).toEqual({ kind: 'matched', binding: child });
      expect(matchDirectoryBinding(bindings, sibling)).toEqual({ kind: 'unmatched' });
    }
    expect(matchDirectoryBinding([parent], api)).toEqual({ kind: 'matched', binding: parent });
  });

  it('uses the physical directory for both roots and lookups through aliases', () => {
    const { base, docs, src, sibling, parent, child } = tree();
    const alias = path.join(base, 'alias');
    const outside = path.join(src, 'outside');
    fs.symlinkSync(docs, alias, 'junction');
    fs.symlinkSync(sibling, outside, 'junction');
    expect(canonicalDirectory(alias)).toBe(docs);
    expect(matchDirectoryBinding([parent, child], path.join(alias, 'api'))).toEqual({ kind: 'matched', binding: child });
    expect(matchDirectoryBinding([parent], outside)).toEqual({ kind: 'unmatched' });
  });

  it('blocks a moved child even when a replacement link points back inside the parent', () => {
    const { base, shop, src, docs, api, parent, child } = tree();
    const alias = path.join(base, 'alias');
    const nestedAlias = path.join(base, 'docs-alias');
    fs.symlinkSync(shop, alias, 'junction');
    fs.symlinkSync(docs, nestedAlias, 'junction');
    fs.renameSync(docs, path.join(base, 'moved'));
    const bindings = [parent, child];
    const stale = { kind: 'stale', binding: child };
    expect(matchDirectoryBinding(bindings, api)).toEqual(stale);
    expect(matchDirectoryBinding(bindings, path.join(alias, 'docs', 'api'))).toEqual(stale);
    fs.mkdirSync(path.join(src, 'api'));
    fs.symlinkSync(src, docs, 'junction');
    expect(matchDirectoryBinding(bindings, api)).toEqual(stale);
    expect(matchDirectoryBinding(bindings, path.join(alias, 'docs', 'api'))).toEqual(stale);
    expect(matchDirectoryBinding(bindings, path.join(nestedAlias, 'api'))).toEqual(stale);
    expect(matchDirectoryBinding(bindings, src)).toEqual({ kind: 'matched', binding: parent });
    expect(bindings.filter(isStaleBinding)).toEqual([child]);
    expect(child.root).toBe(docs);
  });

  it('distinguishes unusable lookups from existing unbound directories', () => {
    const { shop, parent } = tree();
    const file = path.join(shop, 'file');
    fs.writeFileSync(file, 'text');
    for (const dir of ['', 'relative', file, path.join(shop, 'missing')]) {
      expect(matchDirectoryBinding([parent], dir)).toEqual({ kind: 'invalid-directory' });
    }
    expect(isStaleBinding({ ...parent, root: file })).toBe(true);
  });

  it('refuses a symlink loop under a healthy root', () => {
    const { shop, parent } = tree();
    const loop = path.join(shop, 'loop');
    fs.symlinkSync(loop, loop, 'junction');
    expect(matchDirectoryBinding([parent], loop)).toEqual({ kind: 'invalid-directory' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses an inaccessible nested root', () => {
    const { docs, api, parent, child } = tree();
    fs.chmodSync(docs, 0);
    try {
      expect(isStaleBinding(child)).toBe(true);
      expect(matchDirectoryBinding([parent, child], api)).toEqual({ kind: 'stale', binding: child });
    } finally {
      fs.chmodSync(docs, 0o700);
    }
  });

  it('crosses nested repositories, ignores checkout config and isolates a linked worktree', () => {
    const { base, shop, docs, api, sibling, parent } = tree();
    const env = { HOME: base, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: shop, env, encoding: 'utf8' });
    git('init', '-q');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'base');
    git('remote', 'add', 'origin', 'https://example.invalid/shop.git');
    git('worktree', 'add', '-q', '--detach', sibling);
    expect(git('-C', sibling, 'remote', 'get-url', 'origin')).toBe(git('remote', 'get-url', 'origin'));
    git('init', '-q', docs);
    const config = path.join(docs, '.config', 'knowledge', 'config.json');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ bindings: [{ ...parent, root: docs, projectId: 'other' }] }));
    expect(matchDirectoryBinding([parent], api)).toEqual({ kind: 'matched', binding: parent });
    expect(matchDirectoryBinding([parent], sibling)).toEqual({ kind: 'unmatched' });
  });
});

function configuredTree() {
  const { parent, child, api, sibling, docs } = tree();
  const cfg = emptyConfig();
  const url = 'https://kb.test';
  cfg.profiles.default = { url, workspaceId: 'W0' };
  cfg.profiles.work = { url, apiKey: 'kn_stored', workspaceId: 'W3', projectId: 'P3', defaults: { memory: 'auto' } };
  cfg.bindings = [parent, child];
  return { cfg, api, sibling, docs, child };
}

describe('local target selection', () => {
  it.each([
    [undefined, undefined, 'binding', 'work', 'W1', 'P2'],
    [undefined, 'work', 'env', 'work', 'W3', 'P3'],
    ['work', 'default', 'flag', 'work', 'W3', 'P3'],
    ['default', 'work', 'flag', 'default', 'W0', undefined],
  ])('resolves profile flag %s and environment %s', (profile, env, source, name, workspace, project) => {
    const { cfg, api, docs } = configuredTree();
    const target = resolveTarget(cfg, api, { profile }, { KNOWLEDGE_PROFILE: env });
    expect(target.matchedRoot).toBe(docs);
    expect(target.name).toBe(name);
    expect(target.sources.profile).toBe(source);
    expect(target.profile.workspaceId).toBe(workspace);
    expect(target.profile.projectId).toBe(project);
  });

  it('preserves inference only when there is no selected project', () => {
    const { cfg, sibling } = configuredTree();
    const target = resolveTarget(cfg, sibling, {}, {});
    expect(target).toMatchObject({ matchedRoot: null, sources: { profile: 'active', workspace: 'profile', project: 'none' } });
    expect(target.profile.projectId).toBeUndefined();
    expect(resolveTarget(cfg, sibling, { profile: 'work' }, {}).profile.projectId).toBe('P3');
  });

  it.each([
    [{ workspace: 'W1' }, 'W1', 'P2', 'flag', 'binding'],
    [{ project: 'P4' }, 'W1', 'P4', 'binding', 'flag'],
    [{ workspace: 'W4', project: 'P4' }, 'W4', 'P4', 'flag', 'flag'],
  ])('selects a complete candidate with %j', (flags, workspaceId, projectId, workspace, project) => {
    const { cfg, api } = configuredTree();
    expect(resolveTarget(cfg, api, flags, {})).toMatchObject({ profile: { workspaceId, projectId }, sources: { workspace, project } });
  });

  it.each([
    [{ workspace: 'W4' }, {}, /--project/],
    [{ profile: 'work', workspace: 'W4' }, {}, /--project/],
    [{ profile: 'missing' }, {}, /Missing profile/],
    [{}, { KNOWLEDGE_PROFILE: 'constructor' }, /Missing profile/],
    [{ url: 'https://other.test' }, {}, /bound server/],
    [{}, { KNOWLEDGE_URL: 'https://kn_secret@other.test' }, /deployment origin/],
  ] as const)('rejects conflicting or invalid overrides (case %#)', (flags, env, error) => {
    const { cfg, api } = configuredTree();
    expect(() => resolveTarget(cfg, api, flags, env)).toThrow(error);
  });

  it('never falls through a broken child or unusable lookup to another target', () => {
    const { cfg, api, docs, child } = configuredTree();
    child.profile = 'missing';
    expect(() => resolveTarget(cfg, api, {}, {})).toThrow(/Missing profile/);
    expect(() => resolveTarget(cfg, 'relative', {}, {})).toThrow(/absolute directory/);
    fs.rmSync(docs, { recursive: true });
    expect(() => resolveTarget(cfg, api, {}, {})).toThrow(/stale binding/);
  });

  it('isolates effective values and reports only the sources of credentials', () => {
    const { cfg, api } = configuredTree();
    const before = structuredClone(cfg);
    const env = { KNOWLEDGE_URL: 'https://kb.test/', KNOWLEDGE_API_KEY: 'kn_env' };
    const target = resolveTarget(cfg, api, { apiKey: 'kn_flag' }, env);
    expect(target.sources).toEqual({ profile: 'binding', workspace: 'binding', project: 'binding', url: 'env', apiKey: 'flag' });
    expect(target.profile.apiKey).toBe('kn_flag');
    target.profile.defaults!.memory = 'off';
    expect(resolveTarget(cfg, api, {}, env).profile.apiKey).toBe('kn_env');
    expect(cfg).toEqual(before);
  });

  it('requires separate credentials when overriding a server outside a binding', () => {
    const { cfg, sibling } = configuredTree();
    const flags = { profile: 'work', url: 'https://other.test' };
    expect(() => resolveTarget(cfg, sibling, flags, {})).toThrow(/--api-key/);
    expect(() => resolveTarget(cfg, sibling, flags, { KNOWLEDGE_API_KEY: 'kn_env' })).toThrow(/--api-key/);
    expect(() => resolveTarget(cfg, sibling, { profile: 'work' }, { KNOWLEDGE_URL: flags.url })).toThrow(/--api-key/);
    cfg.profiles.other = { url: flags.url };
    const env = { KNOWLEDGE_PROFILE: 'work', KNOWLEDGE_API_KEY: 'kn_env' };
    expect(() => resolveTarget(cfg, sibling, { profile: 'other' }, env)).toThrow(/--api-key/);
    const target = resolveTarget(cfg, sibling, { ...flags, apiKey: 'kn_other' }, {});
    expect(target.profile).toMatchObject({ url: flags.url, apiKey: 'kn_other' });
    expect(cfg.profiles.work).toMatchObject({ url: 'https://kb.test', apiKey: 'kn_stored' });
  });
});
