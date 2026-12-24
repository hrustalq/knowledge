import { describe, expect, it } from 'vitest';
import { oneOf, parseArgs, parseBoolFlag } from '../src/args.js';
import { CliError } from '../src/errors.js';

describe('argument parsing', () => {
  it('reads the command, positionals and both flag spellings', () => {
    const parsed = parseArgs(['config', 'set', 'url', '--url=https://kb.test', '--profile', 'work']);
    expect(parsed.command).toBe('config');
    expect(parsed.positionals).toEqual(['set', 'url']);
    expect(parsed.flags.url).toBe('https://kb.test');
    expect(parsed.flags.profile).toBe('work');
  });

  it('parses binding targets, previews, confirmation and literal roots', () => {
    expect(parseArgs(['bind', 'set', 'my repo', '--workspace=W', '--project', 'P', '--profile', 'work', '-y', '--json'])).toEqual({
      command: 'bind', positionals: ['set', 'my repo'], flags: { workspace: 'W', project: 'P', profile: 'work', yes: true, json: true },
    });
    expect(parseArgs(['bind', 'remove', '--dry-run', '--', '-repo'])).toEqual({
      command: 'bind', positionals: ['remove', '-repo'], flags: { dryRun: true },
    });
  });

  it('covers every documented flag', () => {
    const parsed = parseArgs([
      'init',
      '--url',
      'https://kb.test',
      '--profile',
      'work',
      '--harness',
      'claude-code,codex',
      '--harness',
      'cursor',
      '--os',
      'windows',
      '--knowledge',
      'project',
      '--workspace',
      'w1',
      '--project',
      'p1',
      '--mcp',
      'project',
      '--hooks',
      'global',
      '--skills',
      'global',
      '--skill',
      'single',
      '--kit',
      'no',
      '--auth',
      'browser',
      '--api-key',
      'kn_x',
      '--yes',
      '--dry-run',
      '--force',
      '--json',
    ]);
    expect(parsed.flags).toEqual({
      url: 'https://kb.test',
      profile: 'work',
      harness: ['claude-code', 'codex', 'cursor'],
      os: 'windows',
      knowledge: 'project',
      workspace: 'w1',
      project: 'p1',
      mcp: 'project',
      hooks: 'global',
      skills: 'global',
      skill: 'single',
      kit: 'no',
      auth: 'browser',
      apiKey: 'kn_x',
      yes: true,
      dryRun: true,
      force: true,
      json: true,
    });
  });

  it('accepts dotted flag names and short flags', () => {
    const parsed = parseArgs(['doctor', '--api.key', 'kn_y', '-y', '-h']);
    expect(parsed.flags.apiKey).toBe('kn_y');
    expect(parsed.flags.yes).toBe(true);
    expect(parsed.flags.help).toBe(true);
  });

  it('reads --keep-config and --json=false', () => {
    const parsed = parseArgs(['uninstall', '--keep-config', '--json=false']);
    expect(parsed.flags.keepConfig).toBe(true);
    expect(parsed.flags.json).toBe(false);
  });

  it('refuses unknown flags and missing values', () => {
    expect(() => parseArgs(['init', '--nope'])).toThrow(CliError);
    expect(() => parseArgs(['init', '--url'])).toThrow(/needs a value/);
    expect(() => parseArgs(['init', '-z'])).toThrow(/unknown flag/);
  });

  it('keeps literal text after -- and validates explicit booleans', () => {
    expect(parseArgs(['--json=yes', 'memory', 'retain', '--', '--json=false'])).toEqual({
      command: 'memory', flags: { json: true }, positionals: ['retain', '--json=false'],
    });
    expect(parseArgs(['--force=no', '--query=-h', '--limit', '-1']).flags).toEqual({ force: false, query: '-h', limit: '-1' });
    for (const argv of [['--url', '-y'], ['--api-key='], ['--harness', ','], ['--yes=typo'], ['--constructor=x'], ['-toString']]) {
      expect(() => parseArgs(argv)).toThrow(CliError);
    }
  });

  it('validates a closed set and boolean words', () => {
    expect(oneOf('project', 'mcp', ['global', 'project'])).toBe('project');
    expect(oneOf(undefined, 'mcp', ['global', 'project'])).toBeUndefined();
    expect(() => oneOf('weird', 'mcp', ['global', 'project'])).toThrow(/must be one of/);
    expect(parseBoolFlag('yes', 'kit')).toBe(true);
    expect(parseBoolFlag('no', 'kit')).toBe(false);
    expect(parseBoolFlag(undefined, 'kit')).toBeUndefined();
    expect(() => parseBoolFlag('maybe', 'kit')).toThrow(/yes or no/);
  });
});
