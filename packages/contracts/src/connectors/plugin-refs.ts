// ---------------------------------------------------------------------------
// The plugin reference vocabulary (#1718, docs/features/91 § Plugins): the id
// and version rules a stored pipeline's plugin ref (`acme.foo@1.0.0`) must
// satisfy. Shared by the two validators that decide what may be stored or
// approved — `validateConnectorPluginManifest` (`plugins.ts`) and
// `validateConnectorPipeline` (`pipeline.ts`).
//
// This is a leaf on purpose. The pipeline validator reaches these guards at
// runtime, and `plugins.ts` imports the connectors barrel for
// `ConnectorConfigField` while the barrel imports `pipeline.ts` — so a runtime
// edge from `pipeline.ts` to `plugins.ts` would close a cycle
// dependency-cruiser refuses (the same trap the barrel's header documents).
// With no imports here, both validators reach the vocabulary without a cycle;
// `plugins.ts` re-exports these names so the `plugins` subpath keeps carrying
// the plugin vocabulary for its readers.
//
// Nothing here may import Node built-ins or a runtime dependency: the package
// is buildless and the web bundle imports it too (the rule `connectors/
// pipeline.ts` states), so the guards are hand-written, mirroring the two
// validators — no zod.
// ---------------------------------------------------------------------------

/**
 * A plugin id: two or more dot-separated lowercase segments of letters,
 * digits and dashes, each starting with a letter or digit (`acme.terraform-
 * docs`). A single segment is not an id — the dot is what namespaces a plugin
 * under its publisher. The `knowledge.` prefix is reserved for the built-in
 * catalogue, so an id matching this but starting with `knowledge.` is still
 * refused; {@link isConnectorPluginId} and the validator both check it.
 */
export const CONNECTOR_PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/;

/** The prefix {@link CONNECTOR_PLUGIN_ID_RE} ids may not carry: built-ins own it. */
export const CONNECTOR_PLUGIN_RESERVED_PREFIX = 'knowledge.';

/**
 * A strict `major.minor.patch` triple — no prerelease, no build metadata, no
 * `v`. The version is the plugin's generator salt and the half of the
 * `id@version` ref, so a prerelease or a build tag would make one ref name
 * two artifacts.
 */
const CONNECTOR_PLUGIN_VERSION_RE = /^\d+\.\d+\.\d+$/;

/**
 * Whether `value` is a plugin id this platform may store: it matches
 * {@link CONNECTOR_PLUGIN_ID_RE} and does not carry the reserved `knowledge.`
 * prefix. The manifest validator refuses the two cases with separate reasons
 * (`manifest-id`, `manifest-id-reserved`); this is the caller's yes/no.
 */
export function isConnectorPluginId(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    CONNECTOR_PLUGIN_ID_RE.test(value) &&
    !value.startsWith(CONNECTOR_PLUGIN_RESERVED_PREFIX)
  );
}

/**
 * Whether `value` is a strict `major.minor.patch` version string — the shape a
 * pipeline's plugin ref carries beside the id (`acme.foo@1.0.0`). The same
 * rule the manifest validator holds, wrapped from the same regex so the two
 * can never drift: one definition of "strict triple", never a second one.
 */
export function isConnectorPluginVersion(value: unknown): value is string {
  return typeof value === 'string' && CONNECTOR_PLUGIN_VERSION_RE.test(value);
}