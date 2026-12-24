import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configMode,
  emptyConfig,
  getProfileValue,
  putProfile,
  readConfig,
  removeConfigFile,
  resolveProfile,
  setProfileValue,
  writeConfig,
  type ConfigFile,
} from '../src/config.js';
import { CliError } from '../src/errors.js';
import { configPath, detectOs, expandHome, parseOs, splitPlannedPath } from '../src/paths.js';

const tempDirs: string[] = [];

function tempHome(): NodeJS.ProcessEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-cli-config-'));
  tempDirs.push(dir);
  return { HOME: dir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('config file', () => {
  it('reads a missing file as an empty config', () => {
    const env = tempHome();
    expect(readConfig(configPath(env))).toEqual(emptyConfig());
  });

  it('writes 0600 in a private directory and reads back', () => {
    const env = tempHome();
    const file = configPath(env);
    const cfg = emptyConfig();
    cfg.profiles.default = { url: 'https://kb.test', apiKey: 'kn_secret' };
    writeConfig(cfg, file);
    expect(configMode(file)).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(readConfig(file).profiles.default!.apiKey).toBe('kn_secret');
  });

  it('refuses malformed JSON and a newer schema version', () => {
    const env = tempHome();
    const file = configPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ broken');
    expect(() => readConfig(file)).toThrow(/not valid JSON/);
    fs.writeFileSync(file, JSON.stringify({ version: 99, activeProfile: 'default', profiles: {}, installs: [] }));
    expect(() => readConfig(file)).toThrow(/newer CLI/);
  });

  it('removes the file and the empty directory', () => {
    const env = tempHome();
    const file = configPath(env);
    writeConfig(emptyConfig(), file);
    removeConfigFile(file);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });

  it('applies environment overrides without writing them back', () => {
    const env = tempHome();
    const cfg: ConfigFile = { ...emptyConfig(), profiles: { work: { url: 'https://stored', apiKey: 'kn_stored' } } };
    const resolved = resolveProfile(cfg, { ...env, KNOWLEDGE_URL: 'https://env', KNOWLEDGE_API_KEY: 'kn_env', KNOWLEDGE_PROFILE: 'work' });
    expect(resolved.name).toBe('work');
    expect(resolved.profile.url).toBe('https://env');
    expect(resolved.profile.apiKey).toBe('kn_env');
    expect(resolved.overrides).toEqual({ url: true, apiKey: true });
    expect(cfg.profiles.work!.url).toBe('https://stored');
  });
});

describe('directory bindings', () => {
  const root = path.resolve('shop');
  const binding = { root, profile: 'work', workspaceId: 'W1', projectId: 'P1' };

  it('round trips a v1 file without bindings and preserves stored settings', () => {
    const file = configPath(tempHome());
    const legacy = {
      version: 1, activeProfile: 'work', profiles: { work: { defaults: { kit: false }, apiKey: 'kn_stored' } }, installs: [],
    };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(legacy));
    const cfg = readConfig(file);
    expect(cfg).toEqual({ ...legacy, bindings: [] });
    cfg.bindings.push(binding);
    writeConfig(cfg, file);
    expect(readConfig(file)).toEqual({ ...legacy, bindings: [binding] });
  });

  it.each([
    { bindings: null, problem: /bindings.*array/ },
    { bindings: {}, problem: /bindings.*array/ },
    { bindings: [null], problem: /bindings\[0\]/ },
    { bindings: [{ ...binding, root: 'shop' }], problem: /bindings\[0\].*root/ },
    { bindings: [{ ...binding, root: root + path.sep + '..' }], problem: /bindings\[0\].*root/ },
    { bindings: [{ ...binding, profile: ' ' }], problem: /bindings\[0\].*profile/ },
    { bindings: [{ ...binding, workspaceId: 1 }], problem: /bindings\[0\].*workspaceId/ },
    { bindings: [binding, { ...binding, root: path.join(root, 'docs'), projectId: undefined }], problem: /bindings\[1\].*projectId/ },
    { bindings: [binding, { ...binding, profile: 'other' }], problem: /bindings\[1\].*duplicate.*bindings\[0\]/ },
    { bindings: [{ ...binding, apiKey: 'kn_private' }], problem: /bindings\[0\].*unexpected fields/ },
  ])('identifies invalid bindings (case %#)', ({ bindings, problem }) => {
    const file = configPath(tempHome());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...emptyConfig(), bindings }));
    expect(() => readConfig(file)).toThrow(problem);
  });

  it('refuses to save a credential-bearing record over a good config', () => {
    const file = configPath(tempHome());
    const cfg = emptyConfig();
    writeConfig(cfg, file);
    const unsafe = { ...binding, url: 'https://env.test', apiKey: 'kn_env' };
    cfg.bindings.push(unsafe);
    expect(() => writeConfig(cfg, file)).toThrow(/bindings\[0\]/);
    expect(readConfig(file)).toEqual(emptyConfig());
  });
});

describe('profile keys', () => {
  it('gets and sets dotted defaults', () => {
    const cfg = emptyConfig();
    putProfile(cfg, 'default', { url: 'https://kb.test/' });
    setProfileValue(cfg.profiles.default!, 'url', 'https://kb.test/');
    expect(cfg.profiles.default!.url).toBe('https://kb.test');
    setProfileValue(cfg.profiles.default!, 'defaults.mcp', 'project');
    setProfileValue(cfg.profiles.default!, 'defaults.kit', 'no');
    expect(getProfileValue(cfg.profiles.default!, 'defaults.mcp')).toBe('project');
    expect(getProfileValue(cfg.profiles.default!, 'defaults.kit')).toBe(false);
    setProfileValue(cfg.profiles.default!, 'defaults.kit', '');
    expect(getProfileValue(cfg.profiles.default!, 'defaults.kit')).toBeUndefined();
    expect(() => setProfileValue(cfg.profiles.default!, 'nope', 'x')).toThrow(CliError);
  });
});

describe('paths', () => {
  it('detects the OS and parses the override', () => {
    expect(detectOs('darwin')).toBe('macos');
    expect(detectOs('win32')).toBe('windows');
    expect(detectOs('linux')).toBe('linux');
    expect(parseOs('windows')).toBe('windows');
    expect(() => parseOs('beos')).toThrow(CliError);
  });

  it('expands a home path', () => {
    expect(expandHome('~/x', { HOME: '/home/me' })).toBe('/home/me/x');
    expect(expandHome('/abs', { HOME: '/home/me' })).toBe('/abs');
  });

  it('splits the portable plan spellings', () => {
    expect(splitPlannedPath('$HOME/.claude.json')).toEqual({ home: true, rel: '.claude.json' });
    expect(splitPlannedPath('%USERPROFILE%\\.claude.json')).toEqual({ home: true, rel: '.claude.json' });
    expect(splitPlannedPath('~/.claude/skills/x/SKILL.md')).toEqual({ home: true, rel: '.claude/skills/x/SKILL.md' });
    expect(splitPlannedPath('.mcp.json')).toEqual({ home: false, rel: '.mcp.json' });
  });
});
