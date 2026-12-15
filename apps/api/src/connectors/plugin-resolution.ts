import type { ResolvedConnectorPlugin } from './adapters/connector.types.js';

/**
 * Resolving a stored pipeline's plugin selection (#1720, docs/features/91 §
 * Plugins): the shared, pure gate. No database, no environment, no sandbox —
 * the caller hands in the workspace's resolver (the context's `resolvePlugin`),
 * the slot the selection sits in, and the deployment gate's state, and the
 * helper answers with the approved row or the refusal reason.
 *
 * The order is the contract: the gate first (off means off — the resolver is
 * never called, and the deployment's answer stands), then the workspace's
 * approval (`null` covers an unknown id and a disabled version alike, the
 * collapse #1713 shipped), then the row's kind against the slot. The builder
 * pass (#1721) reuses this verbatim with `builders`.
 *
 * The `kindMismatch` arm carries the resolved row: the caller's warning names
 * the kind the slot refused, and the kind lives on the row.
 */
export type PluginSlotResolver = (pluginId: string, version: string) => Promise<ResolvedConnectorPlugin | null>;

/** The pipeline slots a plugin selection can sit in; each takes different kinds. */
export type PluginSlot = 'parsers' | 'builders';

/** Why a selection did not run, in the order the checks ask. */
export type PluginRefusalReason = 'gateOff' | 'notApproved' | 'kindMismatch';

/**
 * One selection against one slot: the row to execute, or the reason the
 * selection did not run. A selection's id is the plugin's id — the caller
 * guarantees it (the host checks `isConnectorPluginId` first); this function
 * refuses nothing for shape.
 */
export async function resolvePluginForSlot(
  resolve: PluginSlotResolver,
  slot: PluginSlot,
  selection: { id: string; version: number | string },
  gateEnabled: boolean,
): Promise<
  | { ok: true; plugin: ResolvedConnectorPlugin }
  | { ok: false; reason: 'gateOff' | 'notApproved' }
  | { ok: false; reason: 'kindMismatch'; plugin: ResolvedConnectorPlugin }
> {
  if (!gateEnabled) return { ok: false, reason: 'gateOff' };
  const plugin = await resolve(selection.id, String(selection.version));
  if (!plugin) return { ok: false, reason: 'notApproved' };
  const takes =
    slot === 'parsers'
      ? plugin.kind === 'parser' || plugin.kind === 'both'
      : plugin.kind === 'builder' || plugin.kind === 'both';
  if (!takes) return { ok: false, reason: 'kindMismatch', plugin };
  return { ok: true, plugin };
}