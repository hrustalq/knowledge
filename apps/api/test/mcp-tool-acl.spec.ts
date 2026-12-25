import { MCP_TOOLSET_KEYS } from '@knowledge/contracts';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { DEV_PRINCIPAL } from '../src/auth/principal.js';
import { McpService } from '../src/mcp/mcp.service.js';

/**
 * Every registered MCP tool's handler runs its `guard.*` check before it reaches
 * a domain service (docs/features/90 § Phase 4, #1654).
 *
 * **The rule.** A handler is guarded when the first call it makes on `svc.*`
 * runs after a `guard.*` call — not necessarily as the literal first token. The
 * shipped idiom binds the guard's result (`const workspaceId = await
 * guard.doc(documentId, 'viewer')`) or passes it as an argument
 * (`svc.projects.list({ workspaceId }, await guard.pages(workspaceId))`, whose
 * arguments evaluate before the call). The issue's literal wording — "the
 * handler body must begin with `await guard.<method>(`" — fails 25 shipped
 * handlers: most bind the guard's result to a `const` rather than making it the
 * bare first statement, some hand it to their first service call as an argument,
 * two open with an argument check, two with a local helper, and
 * `knowledge_whoami` has no guard at all. The convention is what this spec
 * enforces. The PR names the divergence.
 *
 * **The scope** is every non-spec `.ts` under `src/mcp`, not only `tools/*.ts`:
 * `capture-tools.ts` and `draft-tools.ts` register from the parent directory and
 * account for 7 + 2 of the 99 registrations.
 *
 * **The rule is checked twice over:** the source scan (below) and the runtime
 * registry `buildServer` builds, so a handler registered through a path the scan
 * does not read, or a source name that never registers, fails here.
 */
const MCP_DIR = fileURLToPath(new URL('../src/mcp', import.meta.url));

/**
 * Handlers that break the rule on purpose. Each carries its reason; an entry
 * that no longer matches a current violation fails the spec, so the list cannot
 * outlive the code that needed it.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  // Identity only: the handler resolves no workspace and reaches no scoped service.
  knowledge_whoami: 'returns the caller’s identity and reach — there is no workspace to resolve before it',
  // It must resolve the page's workspace before it can check it: the resolver
  // returns the id alone, the guard is the very next line, and the REST twin is
  // the same documented probe (POST /v1/documents/:id/access-requests).
  knowledge_request_access: 'resolves the page’s workspace through svc.access.workspaceOfDocument, then guards it on the next line',
};

/** One source file read off disk; `path` is what a finding reports. */
interface SourceText {
  path: string;
  text: string;
}

/** One `server.registerTool('<name>', …, handler)` call the parser found. */
interface Registration {
  name: string;
  file: string;
  /** The third argument, whatever its shape — the rule decides whether it is a usable handler. */
  handler: ts.Node | undefined;
  source: ts.SourceFile;
}

/** A handler the rule refuses: its registered name, its file, and the reason. */
interface Violation {
  name: string;
  file: string;
  why: string;
}

/**
 * Walk every node under `root`, depth first. The callback is block-bodied on
 * purpose: `ts.forEachChild` stops at the first truthy return, so
 * `(child) => walk(child)` would read as returning `walk`'s value and visit only
 * the first child of each node — every handler would then look guard-less.
 */
function walk(root: ts.Node, visit: (node: ts.Node) => void): void {
  visit(root);
  ts.forEachChild(root, (child) => {
    walk(child, visit);
  });
}

/** Every call under `node` whose callee's own text begins with `prefix` (`guard.` / `svc.`). */
function calls(node: ts.Node, source: ts.SourceFile, prefix: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  walk(node, (child) => {
    if (ts.isCallExpression(child) && child.expression.getText(source).startsWith(prefix)) found.push(child);
  });
  return found;
}

/**
 * Find every tool registration in `files` with the TypeScript compiler API —
 * not a regex over handler text, which mis-slices the nested braces, commas and
 * template strings of an `inputSchema` block.
 */
function registrations(files: readonly SourceText[]): Registration[] {
  const found: Registration[] = [];
  for (const file of files) {
    const source = ts.createSourceFile(file.path, file.text, ts.ScriptTarget.Latest, true);
    walk(source, (node) => {
      if (!ts.isCallExpression(node)) return;
      const callee = node.expression;
      // `server.registerTool(...)`; the `server.registerTool = …` wrapper in mcp-tools.ts is not a call.
      if (!ts.isPropertyAccessExpression(callee) || callee.name.getText(source) !== 'registerTool') return;
      const registered = node.arguments[0];
      if (!registered || !ts.isStringLiteralLike(registered)) return;
      found.push({ name: registered.text, file: file.path, handler: node.arguments[2], source });
    });
  }
  return found;
}

/**
 * The rule, applied to one registration: fail closed on a handler that is not a
 * block-bodied function, on a handler with no `guard.*` call at all, and on one
 * whose first `svc.*` call has no `guard.*` before it or inside its arguments.
 */
function violationOf({ name, file, handler, source }: Registration): Violation | null {
  if (!handler || (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler))) {
    return { name, file, why: 'its third argument is not a function' };
  }
  if (!ts.isBlock(handler.body)) return { name, file, why: 'its handler is not a block-bodied function' };
  const guards = calls(handler.body, source, 'guard.');
  if (!guards.length) return { name, file, why: 'its handler calls no guard.* at all' };
  const services = calls(handler.body, source, 'svc.');
  const first = services.reduce<ts.CallExpression | null>(
    (earliest, call) => (earliest === null || call.getStart(source) < earliest.getStart(source) ? call : earliest),
    null,
  );
  // A handler that reaches no domain service owes only its guard (knowledge_whoami's shape).
  if (!first) return null;
  // Arguments evaluate before the call, so a guard inside the first service call
  // (`svc.x(await guard.pages(ws))`) has already run when the service does.
  const guarded =
    guards.some((guard) => guard.getStart(source) < first.getStart(source)) ||
    guards.some((guard) =>
      first.arguments.some((arg) => guard.getStart(source) >= arg.getStart(source) && guard.getEnd() <= arg.getEnd()),
    );
  return guarded ? null : { name, file, why: 'its first svc.* call runs before any guard.*' };
}

/** The parser and the rule together, pure over the files handed in — the synthetic cases call this same checker. */
function violations(files: readonly SourceText[]): Violation[] {
  return registrations(files).flatMap((registration) => violationOf(registration) ?? []);
}

/** Every non-spec `.ts` under `dir`, recursively — the tool registrars and their sections alike. */
function sourcesUnder(dir: string): SourceText[] {
  const found: SourceText[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (entry === '__snapshots__') continue;
      found.push(...sourcesUnder(path));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) {
      found.push({ path, text: readFileSync(path, 'utf8') });
    }
  }
  return found;
}

/**
 * Every tool name the runtime registry holds for a caller offered everything.
 *
 * A callable Proxy stands in for all 61 services a tool can reach:
 * `svc.aiReadable.enabled()` is the only dependency read at registration (it
 * decides whether the AI-readable resources exist), and every other service is
 * read when a handler runs — these cases never call one. `instructions: ''`
 * skips the async `whoami` read; `noTrack` files no calls; `drafts.enabled`
 * registers the two HTTP-only draft tools, so the scan and the registry hold the
 * same 99 names.
 */
function registeredToolNames(): string[] {
  const deps: unknown = new Proxy(function () {}, {
    get: () => deps,
    apply: () => true,
  });
  const mcp = new McpService(...(Array(80).fill(deps) as ConstructorParameters<typeof McpService>));
  const { server } = mcp.buildServer({
    ...DEV_PRINCIPAL, mode: 'api-key', apiKey: { id: 'k', workspaceId: 'workspace', scope: 'write', toolsets: MCP_TOOLSET_KEYS },
  }, {
    instructions: '',
    noTrack: true,
    drafts: { enabled: true } as never,
  });
  return Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools);
}

const sources = sourcesUnder(MCP_DIR);

describe('the shipped MCP handlers', () => {
  it('scans every registrar and finds each tool registered once', () => {
    expect(sources.length).toBeGreaterThan(0);
    const names = registrations(sources).map((registration) => registration.name);
    // A duplicate registration would make the runtime compare below pass over two handlers.
    expect(names.length).toBeGreaterThan(0);
    expect(names.length).toBe(new Set(names).size);
  });

  it('fails no handler the allowlist does not name', () => {
    const found = violations(sources).filter((violation) => !(violation.name in ALLOWED));
    // The name and reason, not the whole finding: a new unguarded tool reads as this line plus its file.
    expect(found.map((violation) => `${violation.name}: ${violation.why}`)).toEqual([]);
  });

  it('keeps the allowlist honest: every entry still matches a violation', () => {
    const found = violations(sources);
    const stale = Object.keys(ALLOWED).filter((name) => !found.some((violation) => violation.name === name));
    expect(stale).toEqual([]);
  });

  it('scans the same tool names the runtime registers, in both directions', () => {
    const scanned = registrations(sources).map((registration) => registration.name);
    const runtime = registeredToolNames();
    expect(scanned.length).toBe(new Set(scanned).size);
    expect(runtime.length).toBe(new Set(runtime).size);
    // Set equality both ways: a source name the registry lacks, and a registered name the scan misses, both fail.
    expect([...new Set(scanned)].sort()).toEqual([...new Set(runtime)].sort());
  });
});

describe('the rule itself', () => {
  /** One synthetic registration, so each case below drives the same checker the shipped handlers go through. */
  const source = (handler: string): SourceText[] => [
    { path: 'synthetic.ts', text: `server.registerTool('knowledge_synthetic', {}, ${handler});` },
  ];

  it('fails a handler that calls no guard at all', () => {
    const found = violations(
      source(`async () => {
        return json({});
      }`),
    );
    expect(found).toHaveLength(1);
    // The reason, not just "reported": a block-bodied body reaches the missing-guard branch.
    expect(found[0]?.why).toBe('its handler calls no guard.* at all');
  });

  it('fails a service call made before the guard, even when the guard follows it', () => {
    const found = violations(
      source(`async () => {
        await svc.x();
        await guard.y();
      }`),
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.why).toBe('its first svc.* call runs before any guard.*');
  });

  it('passes a guard passed as the service call’s argument, which evaluates first', () => {
    expect(
      violations(
        source(`async ({ workspaceId }) => {
          return svc.x(await guard.pages(workspaceId));
        }`),
      ),
    ).toEqual([]);
  });

  it('visits every statement of a block, not only its first', () => {
    // The first two statements make no call: a walker that stopped at the first child would
    // report this guarded handler as calling no guard at all.
    expect(
      violations(
        source(`async ({ workspaceId }) => {
          const label = 'notes';
          const limit = 10;
          const scope = await guard.pages(workspaceId);
          return json(await svc.notes.list(workspaceId, { label, limit, scope }));
        }`),
      ),
    ).toEqual([]);
  });

  it('fails a handler that is not a block-bodied function, before the guard rule can apply', () => {
    // The issue's own fail-closed fixture: an expression-bodied handler is refused as registered.
    const found = violations(source('async () => json({})'));
    expect(found).toHaveLength(1);
    expect(found[0]?.why).toBe('its handler is not a block-bodied function');
  });
});
