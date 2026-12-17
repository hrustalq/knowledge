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
