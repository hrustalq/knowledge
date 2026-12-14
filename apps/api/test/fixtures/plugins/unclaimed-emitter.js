// The unclaimed-emitter probe (#1716): runs under a manifest that claims only
// `units`, so `host.emitEdge` was never installed. Calling the missing function
// is a contained TypeError — the run fails with the plugin named and the
// process survives; the spec asserts that named failure, not a crash.

host.emitEdge({
  source: 'unit-0',
  type: 'DEPENDS_ON',
  target: { key: 'file:src/a.ts', type: 'file', name: 'a.ts' },
  confidence: 0.5,
});
