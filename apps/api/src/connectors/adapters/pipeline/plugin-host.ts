/**
 * The connector plugin host (#1716, docs/features/91 § Plugin host).
 *
 * One approved artifact, one run: re-check the manifest and the checksum, open
 * a QuickJS context on the process-shared runtime, install the six host
 * functions the manifest's capabilities allow, evaluate the artifact, and hand
 * back what the plugin claimed — or a named failure.
 *
 * The sandbox's rules, all of them decided in the issue and the feature doc:
 *
 * - **Nothing reaches out.** The context gets no `fetch`, no `require`, no
 *   `process`, no timers; `Function` cannot reach anything; a static `import`
 *   is a SyntaxError and a dynamic `import()` never settles. The only doors
 *   are the six host functions.
 * - **One clock, one stream.** `Date.now` is frozen to the run's start and
 *   `Math.random` is seeded from `id@version`, so a re-run of the same
 *   artifact at the same version emits the same stream. A plugin that embeds
 *   the run's clock in its output makes that output time-varying — that is
 *   the plugin's choice, not the host's.
 * - **Every output is checked at the bridge.** Emitted units and edges are
 *   converted handle by handle — plain objects and arrays only, no prototypes,
 *   no cycles, bounded depth — and then shape-checked against the closed
 *   vocabulary. The first violation refuses the whole run; nothing partial
 *   survives.
 * - **Caps refuse, they never truncate.** Units, edges, logs and reads each
 *   carry a cap; breaching one stops the run as a `cap` failure naming the
 *   cap. A truncated run would persist half a claim and call it whole.
 */

import { createHash } from 'node:crypto';
import {
  getQuickJS,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
} from 'quickjs-emscripten';
import { validateConnectorPluginManifest } from '@knowledge/contracts';
import { isRecord } from '@knowledge/utils/is-record';
import { codeEdgeProblem } from '../../../graph/code-edge.js';
import type { CodeImportIndex, ExternalRef } from '../connector.types.js';
import {
  PLUGIN_MAX_DEPTH,
  PLUGIN_MAX_EDGES,
  PLUGIN_MAX_ENTRIES,
  PLUGIN_MAX_LOG_BYTES,
  PLUGIN_MAX_READ_BYTES,
  PLUGIN_MAX_UNIT_BYTES,
  PLUGIN_MAX_UNITS,
  PLUGIN_MEMORY_LIMIT_BYTES,
  PLUGIN_RUN_WALL_MS,
  PLUGIN_STACK_SIZE_BYTES,
} from './plugin-host.types.js';
import type {
  PluginEdge,
  PluginFailureKind,
  PluginRunInput,
  PluginRunResult,
} from './plugin-host.types.js';

/** How long the host may spend reading a thrown value's own properties. */
const ERROR_READ_BUDGET_MS = 250;

/** The decoder for artifact bytes and archive files; invalid UTF-8 becomes U+FFFD. */
const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Thrown inside the bridge when an emitted value breaks a sandbox rule.
 *
 * The converter throws this instead of returning, so a refusal deep in a
 * nested structure unwinds the whole conversion; the emitter turns it into a
 * recorded refusal and a VM exception.
 */
class ConversionRefused extends Error {}

/**
 * Keys the converter never copies off an emitted object.
 *
 * `__proto__` is an accessor on Object.prototype, so `out['__proto__'] = x`
 * would run the setter and repoint the converted object's prototype — plugin
 * code reaching the host's prototype chain. `constructor` and `prototype` are
 * refused with it: the other two legs of the classic pollution trio, and keys
 * the object model already reserves, so a page claim has no honest use for
 * them. Refusing beats dropping — the run fails naming the key.
 */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * The one QuickJS runtime the process shares.
 *
 * Created lazily, configured once (memory and stack ceilings), and never
 * disposed: a runtime per process is the isolation boundary the issue chose,
 * and every run gets its own context on it. A load failure is retried by the
 * next run rather than poisoning the module.
 */
let runtimePromise: Promise<QuickJSRuntime> | null = null;

function sharedRuntime(): Promise<QuickJSRuntime> {
  runtimePromise ??= getQuickJS()
    .then((module) => {
      const runtime = module.newRuntime();
      runtime.setMemoryLimit(PLUGIN_MEMORY_LIMIT_BYTES);
      runtime.setMaxStackSize(PLUGIN_STACK_SIZE_BYTES);
      return runtime;
    })
    .catch((error: unknown) => {
      runtimePromise = null;
      throw error;
    });
  return runtimePromise;
}

/**
 * FNV-1a of `id@version` — the generator salt.
 *
 * The same plugin at the same version always seeds the same stream; a new
 * version re-rolls it, so two versions never share random numbers.
 */
function seedOf(pluginRef: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < pluginRef.length; i += 1) {
    hash ^= pluginRef.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * The preamble every context gets before the plugin's code.
 *
 * `Date.now` is frozen to the run's start — every call in the run sees one
 * clock, so a plugin cannot time its own output or race the host. `Math.random`
 * becomes a seeded mulberry32 — the same stream on every re-run. Neither is
 * deletable-proof (a plugin could reassign them back), but reassigning them
 * only harms the plugin's own determinism, which is the point.
 */
function determinismPreamble(runStartMs: number, seed: number): string {
  return [
    `Date.now = () => ${runStartMs};`,
    '(() => {',
    `  let state = ${seed} >>> 0;`,
    '  Math.random = () => {',
    '    state = (state + 0x6d2b79f5) >>> 0;',
    '    let t = Math.imul(state ^ (state >>> 15), 1 | state);',
    '    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;',
    '    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;',
    '  };',
    '})();',
  ].join('\n');
}

/** What one run accumulates, and the one refusal that stops it. */
interface RunState {
  units: ExternalRef[];
  edges: PluginEdge[];
  codeIndex: CodeImportIndex | null;
  warnings: string[];
  logBytes: number;
  /** The wall-clock instant the interrupt handler fires at. */
  deadline: number;
  /** The first refusal the bridge recorded; later refusals do not overwrite it. */
  aborted: { kind: PluginFailureKind; reason: string } | null;
}

/** The per-context handles the converter needs, and everything the run created. */
interface Sandbox {
  ctx: QuickJSContext;
  objectProto: QuickJSHandle;
  arrayProto: QuickJSHandle;
  getPrototypeOf: QuickJSHandle;
  objectKeys: QuickJSHandle;
  /** Every handle this run created, disposed together after the run ends. */
  created: QuickJSHandle[];
  /** Converts an emitted value, refusing anything the sandbox does not accept. */
  convert(handle: QuickJSHandle, label: string): unknown;
}

function failure(plugin: string, kind: PluginFailureKind, reason: string): PluginRunResult {
  return { ok: false, plugin, failure: kind, reason };
}

/**
 * Records the run's first refusal and throws to unwind the VM.
 *
 * The throw is what stops the plugin: the bridge turns it into a VM exception,
 * the interrupt handler sees `aborted` and stops any loop, and every later
 * host call re-throws. The recorded refusal — not the exception — is what the
 * result reports, so the first rule broken is the one named.
 */
function refuse(state: RunState, kind: PluginFailureKind, reason: string): never {
  state.aborted ??= { kind, reason };
  throw new Error(reason);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Reads a thrown value's name and message, defensively.
 *
 * A plugin can throw anything — a string, a number, an object with a getter
 * that loops — so every read is typeof-guarded and the whole thing is wrapped:
 * a getter that throws or loops leaves an unusable handle, and the type is all
 * the host gets. Never throws.
 */
function errorParts(context: QuickJSContext, error: QuickJSHandle): { name: string; message: string } {
  const type = context.typeof(error);
  if (type === 'string') return { name: '', message: context.getString(error) };
  if (type === 'number') return { name: '', message: String(context.getNumber(error)) };
  if (type !== 'object' || context.eq(error, context.null)) {
    return { name: '', message: `the plugin threw ${type}` };
  }
  let name = '';
  let message = '';
  try {
    const nameHandle = context.getProp(error, 'name');
    try {
      if (context.typeof(nameHandle) === 'string') name = context.getString(nameHandle);
    } finally {
      nameHandle.dispose();
    }
    const messageHandle = context.getProp(error, 'message');
    try {
      if (context.typeof(messageHandle) === 'string') message = context.getString(messageHandle);
    } finally {
      messageHandle.dispose();
    }
  } catch {
    // A getter that throws or loops leaves garbage behind; the type is enough.
  }
  return { name, message };
}

function errorMessage(context: QuickJSContext, error: QuickJSHandle): string {
  const { name, message } = errorParts(context, error);
  if (message === '') return name === '' ? 'unknown error' : name;
  return name === '' ? message : `${name}: ${message}`;
}

/**
 * Evaluates `code` in the context and keeps the resulting handle.
 *
 * Setup-only: the prototypes and the preamble are host code, so a failure here
 * is a host bug and throws — the caller turns it into a named failure. The
 * handle is pushed onto `created` so the run disposes it with the rest.
 */
function evalKept(
  context: QuickJSContext,
  created: QuickJSHandle[],
  code: string,
): QuickJSHandle {
  const result = context.evalCode(code, 'plugin-host.js', { type: 'global' });
  if (result.error) {
    const reason = errorMessage(context, result.error);
    result.error.dispose();
    throw new Error(`host setup failed: ${reason}`);
  }
  created.push(result.value);
  return result.value;
}

/**
 * Builds the value converter for one context.
 *
 * Converts a QuickJS handle into a plain JS value or throws
 * {@link ConversionRefused}. What it accepts: strings, finite numbers,
 * booleans, undefined, null, arrays, and plain objects (Object.prototype or a
 * null prototype). What it refuses: functions, symbols, bigints, non-finite
 * numbers, anything with another prototype, cycles, and nesting deeper than
 * {@link PLUGIN_MAX_DEPTH}. Handles it reads are disposed exactly once, here.
 *
 * Object keys are read with `Object.keys` through a captured host handle, not
 * `getOwnPropertyNames`: the latter pins transient plugin objects in the WASM
 * heap (they are never reclaimed once the plugin drops them), which exhausts
 * the memory limit on any run that emits more than a few hundred objects.
 */
function makeConverter(
  context: QuickJSContext,
  objectProto: QuickJSHandle,
  arrayProto: QuickJSHandle,
  getPrototypeOf: QuickJSHandle,
  objectKeys: QuickJSHandle,
): (handle: QuickJSHandle, label: string) => unknown {
  function convert(
    handle: QuickJSHandle,
    label: string,
    path: QuickJSHandle[],
    depth: number,
  ): unknown {
    const type = context.typeof(handle);
    switch (type) {
      case 'string':
        return context.getString(handle);
      case 'number': {
        const value = context.getNumber(handle);
        if (!Number.isFinite(value)) {
          throw new ConversionRefused(`${label}: number is not finite`);
        }
        return value;
      }
      case 'boolean':
        return context.getNumber(handle) !== 0;
      case 'undefined':
        return undefined;
      case 'object': {
        if (context.eq(handle, context.null)) return null;
        if (depth > PLUGIN_MAX_DEPTH) {
          throw new ConversionRefused(`${label}: nested deeper than ${PLUGIN_MAX_DEPTH} levels`);
        }
        for (const ancestor of path) {
          if (context.eq(handle, ancestor)) {
            throw new ConversionRefused(`${label}: circular reference`);
          }
        }
        const protoResult = context.callFunction(getPrototypeOf, context.undefined, handle);
        try {
          if (protoResult.error) {
            throw new ConversionRefused(`${label}: prototype could not be read`);
          }
          const proto = protoResult.value;
          if (context.eq(proto, objectProto) || context.eq(proto, context.null)) {
            return convertObject(handle, label, path, depth);
          }
          if (context.eq(proto, arrayProto)) {
            return convertArray(handle, label, path, depth);
          }
          throw new ConversionRefused(`${label}: object carries a prototype other than Object.prototype`);
        } finally {
          protoResult.dispose();
        }
      }
      default:
        throw new ConversionRefused(`${label}: ${type} values cannot leave the sandbox`);
    }
  }

  function convertObject(
    handle: QuickJSHandle,
    label: string,
    path: QuickJSHandle[],
    depth: number,
  ): Record<string, unknown> {
    const keysResult = context.callFunction(objectKeys, context.undefined, handle);
    if (keysResult.error) {
      keysResult.dispose();
      throw new ConversionRefused(`${label}: properties could not be listed`);
    }
    const keys = keysResult.value;
    const count = context.getLength(keys) ?? 0;
    if (count > PLUGIN_MAX_ENTRIES) {
      keysResult.dispose();
      throw new ConversionRefused(
        `${label}: object carries more than ${PLUGIN_MAX_ENTRIES} properties`,
      );
    }
    const out: Record<string, unknown> = {};
    path.push(handle);
    try {
      for (let i = 0; i < count; i += 1) {
        const keyHandle = context.getProp(keys, i);
        try {
          const name = context.getString(keyHandle);
          if (RESERVED_KEYS.has(name)) {
            throw new ConversionRefused(
              `${label}: the reserved key "${name}" cannot leave the sandbox`,
            );
          }
          const valueHandle = context.getProp(handle, keyHandle);
          try {
            out[name] = convert(valueHandle, `${label}.${name}`, path, depth + 1);
          } finally {
            valueHandle.dispose();
          }
        } finally {
          keyHandle.dispose();
        }
      }
    } finally {
      path.pop();
      keysResult.dispose();
    }
    return out;
  }

  function convertArray(
    handle: QuickJSHandle,
    label: string,
    path: QuickJSHandle[],
    depth: number,
  ): unknown[] {
    const length = context.getLength(handle) ?? 0;
    if (length > PLUGIN_MAX_ENTRIES) {
      throw new ConversionRefused(
        `${label}: array carries more than ${PLUGIN_MAX_ENTRIES} entries`,
      );
    }
    const out: unknown[] = Array.from({ length });
    path.push(handle);
    try {
      for (let i = 0; i < length; i += 1) {
        const valueHandle = context.getProp(handle, i);
        try {
          out[i] = convert(valueHandle, `${label}[${i}]`, path, depth + 1);
        } finally {
          valueHandle.dispose();
        }
      }
    } finally {
      path.pop();
    }
    return out;
  }

  return (handle, label) => convert(handle, label, [], 0);
}

/** Converts or records the refusal; never lets a ConversionRefused escape as a crash. */
function convertOrRefuse(
  sandbox: Sandbox,
  handle: QuickJSHandle,
  label: string,
  state: RunState,
): unknown {
  try {
    return sandbox.convert(handle, label);
  } catch (error) {
    if (error instanceof ConversionRefused) refuse(state, 'escape-refusal', error.message);
    throw error;
  }
}

const UNIT_KEYS = new Set(['externalId', 'title', 'url', 'version', 'parentExternalId', 'hasChildren', 'knownVersion']);
const EDGE_KEYS = new Set(['source', 'type', 'target', 'confidence', 'snippet']);
const CODE_INDEX_KEYS = new Set(['headSha', 'edges', 'files', 'exports']);

/**
 * Why an emitted unit may not stand, or null when it may.
 *
 * The closed vocabulary: exactly the seven ExternalRef keys, `externalId` and
 * `title` non-empty strings, the optional fields of the right type. An unknown
 * key is a refusal, never a drop — a field the host would silently discard is
 * a field the plugin thinks it sent.
 */
function unitShapeProblem(unit: unknown): string | null {
  if (!isRecord(unit)) return 'unit is not a plain object';
  for (const key of Object.keys(unit)) {
    if (!UNIT_KEYS.has(key)) return `unit carries unknown field "${key}"`;
  }
  if (typeof unit.externalId !== 'string' || unit.externalId === '') {
    return 'unit.externalId must be a non-empty string';
  }
  if (typeof unit.title !== 'string' || unit.title === '') {
    return 'unit.title must be a non-empty string';
  }
  for (const key of ['url', 'version', 'parentExternalId', 'knownVersion'] as const) {
    if (unit[key] !== undefined && typeof unit[key] !== 'string') {
      return `unit.${key} must be a string`;
    }
  }
  if (unit.hasChildren !== undefined && typeof unit.hasChildren !== 'boolean') {
    return 'unit.hasChildren must be a boolean';
  }
  return null;
}

/**
 * Why an emitted edge may not stand, or null when it may.
 *
 * The five-key closed shape, then the graph's own predicate: `codeEdgeProblem`
 * checks the type against the relation catalogue and the target through the
 * layer map, so a plugin cannot invent an edge type or point at a concept the
 * code pages never show.
 */
function edgeShapeProblem(edge: unknown): string | null {
  if (!isRecord(edge)) return 'edge is not a plain object';
  for (const key of Object.keys(edge)) {
    if (!EDGE_KEYS.has(key)) return `edge carries unknown field "${key}"`;
  }
  if (typeof edge.source !== 'string' || edge.source === '') {
    return 'edge.source must be a non-empty string';
  }
  const target = edge.target;
  if (!isRecord(target)) return 'edge.target must be a plain object';
  for (const key of Object.keys(target)) {
    if (key !== 'key' && key !== 'type' && key !== 'name') {
      return `edge.target carries unknown field "${key}"`;
    }
  }
  if (typeof target.key !== 'string' || target.key === '') {
    return 'edge.target.key must be a non-empty string';
  }
  if (typeof target.type !== 'string' || target.type === '') {
    return 'edge.target.type must be a non-empty string';
  }
  if (typeof target.name !== 'string') return 'edge.target.name must be a string';
  const problem = codeEdgeProblem(edge as { type: string; target: { key: string } });
  if (problem !== null) return `edge: ${problem}`;
  if (typeof edge.confidence !== 'number' || !Number.isFinite(edge.confidence) || edge.confidence < 0 || edge.confidence > 1) {
    return 'edge.confidence must be a finite number in [0, 1]';
  }
  if (edge.snippet !== undefined) {
    if (typeof edge.snippet !== 'string') return 'edge.snippet must be a string';
    if (edge.snippet.length > 1000) return 'edge.snippet is over 1000 characters';
  }
  return null;
}

/**
 * Why a completion value may not stand as the code index, or null when it may.
 *
 * The CodeImportIndex contract, closed: `headSha` (string or null) and `edges`
 * required, `files` and `exports` optional, every key accounted for. An edge
 * is `{ importer, imported, names }` and nothing else.
 */
function codeIndexProblem(value: unknown): string | null {
  if (!isRecord(value)) return 'code index is not a plain object';
  for (const key of Object.keys(value)) {
    if (!CODE_INDEX_KEYS.has(key)) return `code index carries unknown field "${key}"`;
  }
  if (value.headSha !== null && typeof value.headSha !== 'string') {
    return 'code index headSha must be a string or null';
  }
  if (!Array.isArray(value.edges)) return 'code index edges must be an array';
  for (const edge of value.edges) {
    if (!isRecord(edge)) return 'code index edge is not a plain object';
    for (const key of Object.keys(edge)) {
      if (key !== 'importer' && key !== 'imported' && key !== 'names') {
        return `code index edge carries unknown field "${key}"`;
      }
    }
    if (typeof edge.importer !== 'string' || typeof edge.imported !== 'string') {
      return 'code index edge importer and imported must be strings';
    }
    if (!Array.isArray(edge.names) || edge.names.some((name) => typeof name !== 'string')) {
      return 'code index edge names must be an array of strings';
    }
  }
  if (value.files !== undefined) {
    if (!Array.isArray(value.files) || value.files.some((file) => typeof file !== 'string')) {
      return 'code index files must be an array of strings';
    }
  }
  if (value.exports !== undefined) {
    if (!Array.isArray(value.exports)) return 'code index exports must be an array';
    for (const entry of value.exports) {
      if (!isRecord(entry)) return 'code index export entry is not a plain object';
      for (const key of Object.keys(entry)) {
        if (key !== 'path' && key !== 'names') {
          return `code index export entry carries unknown field "${key}"`;
        }
      }
      if (typeof entry.path !== 'string' || !Array.isArray(entry.names) || entry.names.some((name) => typeof name !== 'string')) {
        return 'code index export entry needs a string path and an array of names';
      }
    }
  }
  return null;
}

/**
 * Installs the six host functions on the context's global `host` object.
 *
 * Which emitters exist is gated by the manifest: `emitUnit` only when
 * `capabilities.units`, `emitEdge` only when `capabilities.edges` — a plugin
 * calling an emitter it did not claim gets a TypeError, which is the clearest
 * possible message. The readers and `log` always exist. Every function first
 * re-checks the recorded refusal, so a plugin that catches one cannot keep
 * emitting.
 */
function installHost(sandbox: Sandbox, input: PluginRunInput, state: RunState): void {
  const { ctx } = sandbox;
  const caps = input.manifest.capabilities;
  const host = ctx.newObject();
  sandbox.created.push(host);

  const guard = (): void => {
    if (state.aborted !== null) throw new Error(state.aborted.reason);
  };

  const repoFn = ctx.newFunction('repo', () => {
    guard();
    const info = ctx.newObject();
    const name = ctx.newString(input.repo);
    ctx.setProp(info, 'name', name);
    name.dispose();
    const branch = ctx.newString(input.branch);
    ctx.setProp(info, 'branch', branch);
    branch.dispose();
    if (input.headSha === null) {
      ctx.setProp(info, 'headSha', ctx.null);
    } else {
      const headSha = ctx.newString(input.headSha);
      ctx.setProp(info, 'headSha', headSha);
      headSha.dispose();
    }
    return info;
  });
  sandbox.created.push(repoFn);
  ctx.setProp(host, 'repo', repoFn);

  const listFilesFn = ctx.newFunction('listFiles', () => {
    guard();
    const paths = [...input.files.keys()].sort();
    const array = ctx.newArray();
    paths.forEach((path, index) => {
      const key = ctx.newString(String(index));
      const value = ctx.newString(path);
      ctx.setProp(array, key, value);
      key.dispose();
      value.dispose();
    });
    return array;
  });
  sandbox.created.push(listFilesFn);
  ctx.setProp(host, 'listFiles', listFilesFn);

  const readTextFn = ctx.newFunction('readText', (pathHandle) => {
    guard();
    if (ctx.typeof(pathHandle) !== 'string') {
      refuse(state, 'escape-refusal', 'host.readText expects a string path');
    }
    const path = ctx.getString(pathHandle);
    const bytes = input.files.get(path);
    if (bytes === undefined) return ctx.null;
    if (bytes.byteLength > PLUGIN_MAX_READ_BYTES) {
      refuse(
        state,
        'cap',
        `host.readText("${path}") would return ${bytes.byteLength} bytes, over the ${PLUGIN_MAX_READ_BYTES}-byte per-read cap`,
      );
    }
    return ctx.newString(textDecoder.decode(bytes));
  });
  sandbox.created.push(readTextFn);
  ctx.setProp(host, 'readText', readTextFn);

  if (caps.units === true) {
    const emitUnitFn = ctx.newFunction('emitUnit', (unitHandle) => {
      guard();
      const unit = convertOrRefuse(sandbox, unitHandle, 'unit', state);
      const shape = unitShapeProblem(unit);
      if (shape !== null) refuse(state, 'escape-refusal', shape);
      const size = Buffer.byteLength(JSON.stringify(unit), 'utf8');
      if (size > PLUGIN_MAX_UNIT_BYTES) {
        refuse(state, 'cap', `a unit serialized to ${size} bytes, over the ${PLUGIN_MAX_UNIT_BYTES}-byte per-unit cap`);
      }
      if (state.units.length >= PLUGIN_MAX_UNITS) {
        refuse(state, 'cap', `emitted more than ${PLUGIN_MAX_UNITS} units`);
      }
      state.units.push(unit as ExternalRef);
    });
    sandbox.created.push(emitUnitFn);
    ctx.setProp(host, 'emitUnit', emitUnitFn);
  }

  if (caps.edges === true) {
    const emitEdgeFn = ctx.newFunction('emitEdge', (edgeHandle) => {
      guard();
      const edge = convertOrRefuse(sandbox, edgeHandle, 'edge', state);
      const shape = edgeShapeProblem(edge);
      if (shape !== null) refuse(state, 'escape-refusal', shape);
      if (state.edges.length >= PLUGIN_MAX_EDGES) {
        refuse(state, 'cap', `emitted more than ${PLUGIN_MAX_EDGES} edges`);
      }
      state.edges.push(edge as PluginEdge);
    });
    sandbox.created.push(emitEdgeFn);
    ctx.setProp(host, 'emitEdge', emitEdgeFn);
  }

  const logFn = ctx.newFunction('log', (textHandle) => {
    guard();
    if (ctx.typeof(textHandle) !== 'string') {
      refuse(state, 'escape-refusal', 'host.log expects a string');
    }
    const text = ctx.getString(textHandle);
    const size = Buffer.byteLength(text, 'utf8');
    if (state.logBytes + size > PLUGIN_MAX_LOG_BYTES) {
      refuse(state, 'cap', `logging more than ${PLUGIN_MAX_LOG_BYTES} bytes in total`);
    }
    state.logBytes += size;
    state.warnings.push(text);
  });
  sandbox.created.push(logFn);
  ctx.setProp(host, 'log', logFn);

  ctx.setProp(ctx.global, 'host', host);
}

/**
 * Opens the context for one run: the determinism preamble, then the prototypes
 * the converter needs.
 *
 * Throws on a setup failure — that is a host bug, and the caller turns it into
 * a named failure. Every handle it creates is kept on the sandbox so the run
 * disposes it before the context goes away.
 */
function openSandbox(context: QuickJSContext, runStartMs: number, seed: number): Sandbox {
  const created: QuickJSHandle[] = [];
  const preamble = context.evalCode(determinismPreamble(runStartMs, seed), 'plugin-host.js', { type: 'global' });
  if (preamble.error) {
    const reason = errorMessage(context, preamble.error);
    preamble.error.dispose();
    throw new Error(`host setup failed: ${reason}`);
  }
  preamble.value.dispose();

  const objectProto = evalKept(context, created, 'Object.prototype');
  const arrayProto = evalKept(context, created, 'Array.prototype');
  const getPrototypeOf = evalKept(context, created, 'Object.getPrototypeOf');
  const objectKeys = evalKept(context, created, 'Object.keys');
  return {
    ctx: context,
    objectProto,
    arrayProto,
    getPrototypeOf,
    objectKeys,
    created,
    convert: makeConverter(context, objectProto, arrayProto, getPrototypeOf, objectKeys),
  };
}

/**
 * Reads the completion value and attaches it as the code index.
 *
 * A plugin that claims `capabilities.codeIndex` and returns nothing gets a
 * null index — "the host did not say" is a valid answer. A plugin that returns
 * a value without claiming the capability is refused: output the contract
 * cannot place is never silently dropped.
 */
function finishCompletion(
  sandbox: Sandbox,
  completion: QuickJSHandle,
  state: RunState,
  input: PluginRunInput,
): void {
  if (sandbox.ctx.typeof(completion) === 'undefined') return;
  if (input.manifest.capabilities.codeIndex !== true) {
    refuse(state, 'escape-refusal', 'returned a completion value without claiming capabilities.codeIndex');
  }
  const value = convertOrRefuse(sandbox, completion, 'code index', state);
  const problem = codeIndexProblem(value);
  if (problem !== null) refuse(state, 'escape-refusal', problem);
  state.codeIndex = value as CodeImportIndex;
}

/**
 * Turns an escaping exception into the run's failure.
 *
 * A recorded refusal always wins — the run stopped on a rule, not on a clock.
 * A WASM stack overflow (deep recursion) is a resource limit like the heap
 * ceiling, so it is a `memory` failure; the runtime survives it and serves the
 * next plugin.
 */
function classifyException(error: unknown, state: RunState, plugin: string): PluginRunResult {
  if (state.aborted !== null) {
    return failure(plugin, state.aborted.kind, state.aborted.reason);
  }
  if (error instanceof RangeError && /call stack/i.test(error.message)) {
    return failure(plugin, 'memory', `${plugin} exhausted the call stack (deep recursion)`);
  }
  return failure(plugin, 'error', errorText(error));
}

/**
 * Turns the VM's error handle into the run's failure.
 *
 * The recorded refusal wins first. Then the three named failures the probes
 * pinned down: `InternalError: interrupted` is the timeout (naming the budget
 * or the wall that fired), `out of memory` is the heap ceiling, and a stack
 * message is deep recursion. Everything else is the plugin's own error.
 */
function classifyVmError(
  context: QuickJSContext,
  error: QuickJSHandle,
  state: RunState,
  plugin: string,
  input: PluginRunInput,
): PluginRunResult {
  if (state.aborted !== null) {
    return failure(plugin, state.aborted.kind, state.aborted.reason);
  }
  // Reading a thrown value's own properties runs plugin code (a getter), so
  // bound the read: a looping getter must not hold the host for the rest of
  // the run's budget.
  state.deadline = Date.now() + ERROR_READ_BUDGET_MS;
  const { name, message } = errorParts(context, error);
  if (name === 'InternalError' && message === 'interrupted') {
    const budget = Math.min(input.timeoutMs, PLUGIN_RUN_WALL_MS);
    const which =
      input.timeoutMs <= PLUGIN_RUN_WALL_MS
        ? `the per-plugin budget of ${budget} ms`
        : `the ${PLUGIN_RUN_WALL_MS} ms wall`;
    return failure(plugin, 'timeout', `${plugin} was interrupted: it ran past ${which}`);
  }
  if (message === 'out of memory') {
    return failure(plugin, 'memory', `${plugin} allocated past the ${PLUGIN_MEMORY_LIMIT_BYTES}-byte memory limit`);
  }
  if (/stack/i.test(message)) {
    return failure(plugin, 'memory', `${plugin} exhausted the call stack (deep recursion)`);
  }
  const what = [name, message].filter(Boolean).join(': ');
  return failure(plugin, 'error', what === '' ? `${plugin} threw an error` : `${plugin} threw ${what}`);
}

/**
 * Runs one plugin to completion on a fresh context.
 *
 * The whole run is synchronous inside the VM — the interrupt handler is the
 * only way out of a loop — so the caller owns where this executes (6.3 runs
 * it in the worker, off the request path). Handles are disposed before the
 * context, the context before the runtime serves the next plugin.
 */
function executePlugin(
  runtime: QuickJSRuntime,
  input: PluginRunInput,
  state: RunState,
  plugin: string,
  runStartMs: number,
): PluginRunResult {
  let context: QuickJSContext | null = null;
  let sandbox: Sandbox | null = null;
  runtime.setInterruptHandler(() => state.aborted !== null || Date.now() >= state.deadline);
  try {
    context = runtime.newContext();
    sandbox = openSandbox(context, runStartMs, seedOf(plugin));
    installHost(sandbox, input, state);

    const source = textDecoder.decode(input.artifact);
    const result = context.evalCode(source, input.manifest.entry, { type: 'global' });

    if (result.error) {
      const outcome = classifyVmError(context, result.error, state, plugin, input);
      result.error.dispose();
      return outcome;
    }

    try {
      finishCompletion(sandbox, result.value, state, input);
    } finally {
      result.value.dispose();
    }

    if (state.aborted !== null) {
      return failure(plugin, state.aborted.kind, state.aborted.reason);
    }
    return {
      ok: true,
      units: state.units,
      edges: state.edges,
      codeIndex: state.codeIndex,
      warnings: state.warnings,
    };
  } catch (error) {
    return classifyException(error, state, plugin);
  } finally {
    if (sandbox !== null) {
      for (const handle of sandbox.created) {
        try {
          handle.dispose();
        } catch {
          // Already gone with the context; disposal is best-effort here.
        }
      }
    }
    if (context !== null) context.dispose();
    runtime.removeInterruptHandler();
  }
}

/**
 * Runs one approved plugin artifact and returns what it claimed, or why it failed.
 *
 * The order is the defense: the manifest is re-validated and must agree with
 * the row, the artifact is re-hashed against the stored checksum before any
 * code runs, and only then does the sandbox open. Nothing here reads the
 * environment or the database — 6.3 hands over the resolved row and the
 * archive, and this function is pure with respect to both.
 */
export async function runPlugin(input: PluginRunInput): Promise<PluginRunResult> {
  const plugin = `${input.pluginId}@${input.version}`;

  const manifestCheck = validateConnectorPluginManifest(input.manifest);
  if (!manifestCheck.ok) return failure(plugin, 'manifest', manifestCheck.reason);
  if (manifestCheck.manifest.kind !== input.kind) {
    return failure(
      plugin,
      'manifest',
      `the row says kind "${input.kind}" but the manifest says "${manifestCheck.manifest.kind}"`,
    );
  }

  const actual = createHash('sha256').update(input.artifact).digest('hex');
  if (actual !== input.checksum) {
    return failure(plugin, 'checksum', `artifact sha256 ${actual} does not match the stored checksum ${input.checksum}`);
  }

  let runtime: QuickJSRuntime;
  try {
    runtime = await sharedRuntime();
  } catch (error) {
    return failure(plugin, 'error', `the QuickJS runtime failed to load: ${errorText(error)}`);
  }

  const runStartMs = Date.now();
  const timeoutMs = Math.min(input.timeoutMs, PLUGIN_RUN_WALL_MS);
  const state: RunState = {
    units: [],
    edges: [],
    codeIndex: null,
    warnings: [],
    logBytes: 0,
    deadline: runStartMs + timeoutMs,
    aborted: null,
  };
  return executePlugin(runtime, input, state, plugin, runStartMs);
}
