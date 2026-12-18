import { describe, expect, it } from 'vitest'
import {
  cliEnvLine,
  cliInitCommand,
  CONNECT_ROLES,
  CONNECT_STEPS,
  deploymentUrlOf,
  detectOs,
  harnessFacts,
  memoryRefusal,
  resolveComponentScope,
  scopeCheck,
  scopeFor,
  splitHarnesses,
  stepsFor,
  toolsetsFor,
  workflowsFor,
} from './connect-plan'

describe('connect plan', () => {
  it('every role starts from asking, and seeds a copy the caller may change', () => {
    for (const role of CONNECT_ROLES) expect(workflowsFor(role)[0]).toBe('ask')
    workflowsFor('developer').push('qa')
    expect(workflowsFor('developer')).toEqual(['ask', 'code', 'capture'])
  })

  it('derives the narrowest scope that does every workflow', () => {
    expect(scopeFor(['ask'])).toBe('read')
    expect(scopeFor(['ask', 'code'])).toBe('read')
    expect(scopeFor(['ask', 'capture'])).toBe('capture')
    expect(scopeFor(['ask', 'capture', 'author'])).toBe('write')
    expect(scopeFor(['qa'])).toBe('write')
    expect(scopeFor([])).toBe('read')
  })

  it('suggests each toolset once, never core', () => {
    expect(toolsetsFor(['ask', 'code'])).toEqual(['graph', 'code', 'api-reference'])
    expect(toolsetsFor(['author', 'review'])).toEqual(['authoring', 'quality', 'drafts', 'review', 'conflicts'])
    expect(toolsetsFor(['ask', 'code', 'author', 'review', 'capture', 'qa'])).not.toContain('core')
  })

  it('keeps the step count fixed; only the key step depends on the server', () => {
    expect(stepsFor({ needsKey: true })).toEqual([...CONNECT_STEPS])
    expect(stepsFor({ needsKey: false })).toEqual(CONNECT_STEPS.filter((s) => s !== 'key'))
  })

  it('detects the OS from the browser hints, the UA-CH header or the user agent, and defaults to Linux', () => {
    expect(detectOs({ userAgentDataPlatform: 'macOS', platform: 'Linux x86_64', userAgent: 'Windows' })).toBe('macos')
    expect(detectOs({ userAgentDataPlatform: '"Windows"', platform: 'MacIntel' })).toBe('windows')
    expect(detectOs({ platform: 'MacIntel' })).toBe('macos')
    expect(detectOs({ platform: 'Win32' })).toBe('windows')
    expect(detectOs({ platform: 'Linux x86_64' })).toBe('linux')
    expect(detectOs({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' })).toBe('windows')
    expect(detectOs({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' })).toBe('macos')
    expect(detectOs({})).toBe('linux')
  })

  it('puts Claude Code, Codex and Antigravity first and leaves the generic entry out', () => {
    const ids = ['http', 'cursor', 'codex', 'claude-code', 'antigravity', 'zed']
    expect(splitHarnesses(ids)).toEqual({
      primary: ['claude-code', 'codex', 'antigravity'],
      more: ['cursor', 'zed'],
    })
  })

  it('describes what a harness supports on this OS', () => {
    expect(harnessFacts('codex', 'macos')).toEqual({
      projectConfig: false,
      skills: 'both',
      hooks: 'project',
      memoryHooks: true,
    })
    expect(harnessFacts('gemini', 'macos')).toMatchObject({ skills: 'global', hooks: 'none', memoryHooks: false })
    // Claude Desktop's config is macOS only.
    expect(harnessFacts('claude-desktop', 'linux').hooks).toBe('none')
    expect(scopeCheck('mcp', 'global', ['claude-desktop'], 'linux')).toEqual({
      supported: false,
      reason: 'os-unsupported',
      harness: 'claude-desktop',
    })
  })

  it('offers a component scope only when every chosen harness supports it', () => {
    expect(scopeCheck('hooks', 'global', ['claude-code', 'codex'], 'linux')).toEqual({
      supported: false,
      reason: 'no-global-hooks',
      harness: 'codex',
    })
    expect(scopeCheck('hooks', 'project', ['claude-code', 'codex'], 'linux')).toMatchObject({ supported: true })
    expect(scopeCheck('skills', 'project', ['gemini'], 'linux')).toEqual({
      supported: false,
      reason: 'no-project-skills',
      harness: 'gemini',
    })
    expect(scopeCheck('skills', 'global', ['http'], 'linux')).toMatchObject({ supported: false, reason: 'no-skills' })
    // A pick the harness refuses falls back to the other scope, else null.
    expect(resolveComponentScope('hooks', 'global', ['codex'], 'linux')).toBe('project')
    expect(resolveComponentScope('hooks', 'global', ['gemini'], 'linux')).toBeNull()
    expect(resolveComponentScope('mcp', 'project', ['codex'], 'linux')).toBe('global')
  })

  it('checks MCP reminders and automatic REST writes independently for the selected workspace', () => {
    const base = {
      harnessIds: ['claude-code'], knowledge: 'workspace' as const, available: true, canRetain: true, hasBank: true,
      key: { scope: 'capture' as const, toolsets: null },
    }
    expect(memoryRefusal(base, 'auto')).toBeNull()
    expect(memoryRefusal({ ...base, harnessIds: ['cursor'] }, 'auto')).toBe('no-harness')
    expect(memoryRefusal({ ...base, knowledge: 'all' }, 'nudge')).toBe('unpinned')
    expect(memoryRefusal({ ...base, available: false }, 'nudge')).toBe('not-offered')
    expect(memoryRefusal({ ...base, available: null }, 'auto')).toBe('loading')
    expect(memoryRefusal({ ...base, key: null }, 'auto')).toBe('unknown')
    expect(memoryRefusal({ ...base, canRetain: false }, 'auto')).toBe('key-scope')
    expect(memoryRefusal({ ...base, hasBank: false }, 'auto')).toBe('no-bank')
    const read = { ...base, key: { scope: 'read' as const, toolsets: null } }
    expect(memoryRefusal(read, 'auto')).toBe('key-scope')
    expect(memoryRefusal(read, 'nudge')).toBeNull()
    const limited = { ...base, key: { scope: 'write', toolsets: ['core', 'memory'] } } as const
    expect(memoryRefusal(limited, 'auto')).toBe('key-limited')
    expect(memoryRefusal(limited, 'nudge')).toBeNull()
    expect(memoryRefusal({ ...base, key: { scope: 'write', toolsets: ['core'] } }, 'nudge')).toBe('not-offered')
  })

  it('builds the init command from the answers with the key kept out of the arguments', () => {
    const command = cliInitCommand({
      url: 'https://kb.test/api',
      harnesses: ['claude-code', 'codex'],
      os: 'macos',
      knowledge: 'project',
      workspaceId: 'w1',
      projectId: 'p1',
      mcp: 'project',
      hooks: 'project',
      skills: 'global',
      skill: 'stack',
      kit: true,
      memory: 'nudge',
      bank: 'team',
    })
    expect(command).toBe(
      'npx @hrustalq/knowledge-cli@latest init --url https://kb.test/api --harness claude-code,codex --os macos --knowledge project ' +
        '--workspace w1 --project p1 --mcp project --hooks project --skills global --skill stack --kit yes ' +
        '--memory nudge --bank team --yes',
    )
    expect(command).not.toContain('api-key')
    expect(command).not.toContain('KNOWLEDGE_API_KEY')
  })

  it('switches the package runner, drops the workspace pair for "all" and the bank when memory is off', () => {
    const base = { url: 'https://kb.test', harnesses: ['claude-code'], os: 'windows' as const, knowledge: 'all' as const, memory: 'off' as const }
    expect(cliInitCommand({ ...base, memory: 'auto', bank: 'default' })).toContain('--memory auto --bank default')
    expect(cliInitCommand({ ...base, packageManager: 'pnpm', bank: 'team' })).toBe(
      'pnpm dlx @hrustalq/knowledge-cli@latest init --url https://kb.test --harness claude-code --os windows --knowledge all --memory off --yes',
    )
    expect(cliInitCommand({ ...base, packageManager: 'yarn' })).toMatch(/^yarn dlx @hrustalq\/knowledge-cli@latest init /)
    expect(cliInitCommand({ ...base, packageManager: 'bun' })).toMatch(/^bunx @hrustalq\/knowledge-cli@latest init /)
    expect(cliInitCommand({ ...base, knowledge: 'workspace', workspaceId: 'w1', browserAuth: true })).toContain('--auth browser')
  })

  it('gives the OS its own environment line and strips the MCP path off the CLI URL', () => {
    expect(cliEnvLine('macos', 'kn_abc')).toBe('export KNOWLEDGE_API_KEY=kn_abc')
    expect(cliEnvLine('linux', null)).toBe('export KNOWLEDGE_API_KEY=<your-api-key>')
    expect(cliEnvLine('windows', 'kn_abc')).toBe('$env:KNOWLEDGE_API_KEY = "kn_abc"')
    expect(deploymentUrlOf('https://kb.test/api/v1/mcp')).toBe('https://kb.test/api')
    expect(deploymentUrlOf('https://kb.test/v1/mcp')).toBe('https://kb.test')
  })
})
