import { describe, expect, it } from 'vitest';
import { AssistantToolsService } from '../src/assistant/assistant.tools.js';
import { AssistantReadToolsService } from '../src/assistant/assistant-read-tools.service.js';
import { WorkItemToolsService } from '../src/connectors/work-item-tools.service.js';
import { CodeResearchService } from '../src/connectors/code-research/code-research.service.js';
import { ASSISTANT_SKILL_TOOL_NAMES, ASSISTANT_TOOL_NAMES, ASSISTANT_WRITE_TOOL_NAMES, BUILT_IN_AGENT_KEYS, type BuiltInAgentKey } from '@knowledge/contracts';
import {
  AGENT_DOCUMENT_CAPABILITIES,
  HANDOFF_TARGETS,
  PAGE_WRITE_TOOLS,
  handoffTarget,
  pageWriteTools,
  type AgentDocumentCapability,
} from '../src/agents/agent-capabilities.js';
import { BUILT_IN_AGENT_DEFAULTS } from '../src/agents/built-in-agents.js';

/**
 * The capability audit (#1477, part of #1461).
 *
 * These cases are the check and the map is the claim: every key in
 * `BUILT_IN_AGENT_KEYS` has a row, an agent meant to create or propose a page
 * holds the tool that does it, an agent meant not to holds neither, and every
 * interactive agent that cannot write names the one it hands the request to.
 *
 * Each rule is read off the roster (`BUILT_IN_AGENT_DEFAULTS`), never off the
 * map alone, so a row that drifts from its own agent fails here. The map was
 * derived from each agent's prompt and description rather than from its
 * `tools` list — deriving it from the allowlist would have made every one of
 * these cases a tautology.
 */

// Read through the row type on purpose: the map's literal types would narrow
// `document` to the values the roster happens to use, and every branch this
// check exists to guard would then be an unreachable-comparison error.
const capability = (key: BuiltInAgentKey): AgentDocumentCapability => AGENT_DOCUMENT_CAPABILITIES[key];
const roster = (key: BuiltInAgentKey) => BUILT_IN_AGENT_DEFAULTS[key];

describe('agent document capabilities', () => {
  it('matches every built-in against the runnable tools for its job', () => {
    const readTools = Object.create(AssistantReadToolsService.prototype) as AssistantReadToolsService;
    const code = Object.create(CodeResearchService.prototype) as CodeResearchService;
    const tasks = Object.create(WorkItemToolsService.prototype) as WorkItemToolsService;
    const chat = Object.assign(Object.create(AssistantToolsService.prototype), { readTools, code, tasks }) as AssistantToolsService;
    const names = (tools: ReturnType<typeof chat.definitions>) => tools.map(tool => tool.function.name).sort();
    const opts = { web: true, tasks: true, code: true, draft: true, chat: true, sessions: true };
    // Turn-specific package tools join the general read loop after role and consent checks.
    const withSkills = (tools: ReturnType<typeof chat.definitions>) => [...names(tools), ...ASSISTANT_SKILL_TOOL_NAMES].sort();
    const ask = withSkills(chat.definitions('ask', opts));
    const author = withSkills(chat.definitions('agent', opts));
    expect([...new Set([...ask, ...author])].sort()).toEqual([...ASSISTANT_TOOL_NAMES].sort());
    expect(ask.filter(name => !author.includes(name))).toEqual(['request_agent_mode']);
    expect(author.filter(name => !ask.includes(name))).toEqual([...ASSISTANT_WRITE_TOOL_NAMES].sort());
    const reads = withSkills(readTools.definitions());
    const repo = [...reads, ...names(code.definitions())].sort();
    const expected: Partial<Record<BuiltInAgentKey, string[]>> = {
      'fact-checker': ['web_fetch'], reconciler: names(code.definitions()),
      author, researcher: ask, archaeologist: repo, sentinel: repo,
      curator: reads, cartographer: reads, surveyor: reads, digest: reads, scribe: reads, secretary: reads,
      'note-auditor': ['read_document'], scaffolder: ['list_document_tree', 'search_knowledge'],
    };
    for (const key of BUILT_IN_AGENT_KEYS) {
      const row = roster(key);
      // The configurator's proposal tools are fixed by its dedicated service.
      expect([...row.tools].sort(), key).toEqual(expected[key] ?? []);
      expect(row.requires.includes('tools'), key).toBe(!!expected[key] || key === 'configurator');
    }
  });

  it(`covers every built-in key and invents none (${BUILT_IN_AGENT_KEYS.length} today)`, () => {
    // A key missing from the map is a typecheck error too; this case is what
    // makes it a failing test rather than a red squiggle somebody suppresses.
    // An extra key is a row no roster has.
    expect(Object.keys(AGENT_DOCUMENT_CAPABILITIES).sort()).toEqual([...BUILT_IN_AGENT_KEYS].sort());
    expect(Object.keys(AGENT_DOCUMENT_CAPABILITIES)).toHaveLength(BUILT_IN_AGENT_KEYS.length);
  });

  it('gives each write entry exactly the tool its intended operation names', () => {
    for (const key of BUILT_IN_AGENT_KEYS) {
      const { document } = capability(key);
      const tools = pageWriteTools(roster(key));
      if (document === 'create') expect({ key, tools }).toEqual({ key, tools: ['create_document', 'propose_update', 'move_document'] });
      else if (document === 'propose') expect({ key, tools }).toEqual({ key, tools: ['propose_update'] });
      else expect({ key, tools }).toEqual({ key, tools: [] });
    }
  });

  it('has one creating agent, the author, and no propose-only agent yet', () => {
    const writers = BUILT_IN_AGENT_KEYS.filter((key) => capability(key).document !== 'none');
    // The roster fact #1478's switch rests on: every handoff below lands on the
    // one agent that can publish a page. A second writer is a decision made
    // here, not a row that appears unnoticed.
    expect(writers).toEqual(['author']);
    expect(writers.filter((key) => capability(key).document === 'propose')).toEqual([]);
  });

  it('names no page write in any allowlist but the creating row', () => {
    // Read off the declared list rather than through `pageWriteTools`: that
    // helper strips a background agent's writes by construction, so a
    // background row could name create_document and still pass the
    // harness-shaped case above. This is the roster's own vocabulary.
    for (const key of BUILT_IN_AGENT_KEYS) {
      const named = PAGE_WRITE_TOOLS.filter((tool) => BUILT_IN_AGENT_DEFAULTS[key].tools.includes(tool));
      if (capability(key).document === 'create') expect({ key, named }).toEqual({ key, named: [...PAGE_WRITE_TOOLS] });
      else expect({ key, named }).toEqual({ key, named: [] });
    }
  });

  it('files an agent background only when nothing can address it', () => {
    // `surface` is the map's own judgement, so it needs a tie to the roster: an
    // agent that declares `interactive` can be put a request to (a chat turn, an
    // @mention, `suggest`), and filing it background would silently drop the
    // switch it needs. The router is the one exception and says so at its row:
    // it declares both surfaces, its answer is a routing decision the harness
    // reads, and `conversational()` refuses it by name.
    const addressable = BUILT_IN_AGENT_KEYS.filter((key) => BUILT_IN_AGENT_DEFAULTS[key].surfaces.includes('interactive'));
    expect(addressable.filter((key) => capability(key).surface === 'background')).toEqual(['router']);
    for (const key of addressable) {
      const surface = key === 'router' ? 'background' : 'interactive';
      expect({ key, surface: capability(key).surface }).toEqual({ key, surface });
    }
  });

  it('names its tools on both agents that can take a chat turn', () => {
    // Both conversational defaults need explicit read tools to ground answers.
    for (const key of ['researcher', 'author'] as const) {
      expect({ key, named: BUILT_IN_AGENT_DEFAULTS[key].tools.length > 0 }).toEqual({ key, named: true });
    }
  });

  it('offers a switch from every interactive agent that cannot write, and from nothing else', () => {
    const handoffFrom = BUILT_IN_AGENT_KEYS.filter((key) => capability(key).handoff !== null).sort();
    expect(handoffFrom).toEqual(
      ['architect', 'configurator', 'drafter', 'glossarist', 'linter', 'researcher', 'reviewer', 'scaffolder'].sort(),
    );
    for (const key of BUILT_IN_AGENT_KEYS) {
      const row = capability(key);
      // An agent that writes itself has nothing to hand off.
      if (row.document !== 'none') expect({ key, handoff: row.handoff }).toEqual({ key, handoff: null });
      // A background agent has nobody to ask, so a target there would name a
      // switch no surface can offer.
      if (row.surface === 'background') expect({ key, handoff: row.handoff }).toEqual({ key, handoff: null });
      // The case #1461 exists for: the one an interactive agent would otherwise
      // dead-end on.
      if (row.document === 'none' && row.surface === 'interactive') {
        expect({ key, handoff: row.handoff }).not.toEqual({ key, handoff: null });
      }
    }
  });

  it('points every handoff at an agent that can do the write', () => {
    for (const key of BUILT_IN_AGENT_KEYS) {
      const target = capability(key).handoff;
      if (target === null) continue;
      expect({ key, target, document: capability(target).document }).toEqual({ key, target: 'author', document: 'create' });
    }
  });

  it('reads "holds no page write" from the harness, not from the list alone', () => {
    // Two ways a row could lie, checked against the rule rather than against
    // today's data: an empty allowlist is not "every tool the mode offers" for
    // a built-in specialist, and a background agent holds no page write even
    // when its list names one.
    expect(pageWriteTools({ tools: [], surfaces: ['interactive'] })).toEqual([]);
    expect(pageWriteTools({ tools: [...PAGE_WRITE_TOOLS], surfaces: ['background'] })).toEqual([]);
    expect(pageWriteTools({ tools: ['read_document'], surfaces: ['interactive'] })).toEqual([]);
    expect(pageWriteTools({ tools: [...PAGE_WRITE_TOOLS], surfaces: ['interactive'] })).toEqual([
      'create_document',
      'propose_update',
      'move_document',
    ]);
  });

  it('computes the handoff targets from the matrix — writers a person can reach, and nothing else', () => {
    expect(HANDOFF_TARGETS).toEqual(['author']);
    for (const key of HANDOFF_TARGETS) {
      const row = capability(key);
      expect({ key, writes: row.document !== 'none', surface: row.surface }).toEqual({
        key,
        writes: true,
        surface: 'interactive',
      });
    }
    // Every row left out is left out for one of the two reasons, never by
    // omission: a target that cannot write dead-ends, and one nobody can
    // reach has nobody to accept the switch.
    for (const key of BUILT_IN_AGENT_KEYS) {
      if (HANDOFF_TARGETS.includes(key)) continue;
      const row = capability(key);
      expect({ key, excluded: row.document === 'none' || row.surface === 'background' }).toEqual({
        key,
        excluded: true,
      });
    }
  });

  it("names the row's target, and the author for an agent the matrix has no row for", () => {
    expect(handoffTarget({ key: 'researcher' })).toBe('author');
    expect(handoffTarget({ key: 'linter' })).toBe('author');
    // A workspace-authored agent is not a BuiltInAgentKey: it can be the source
    // of a handoff, never its target — the matrix has no row to read.
    expect(handoffTarget({ key: 'our-support-agent' })).toBe('author');
    // Whatever the clause names must be a target the tool accepts, for every
    // key the roster has and for one it cannot.
    for (const key of [...BUILT_IN_AGENT_KEYS, 'our-support-agent']) {
      expect(HANDOFF_TARGETS).toContain(handoffTarget({ key }));
    }
  });
});
