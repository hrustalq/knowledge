// The oversized edge emitter (#1716): claims 50 001 edges, one past the cap.
// The run must stop as a `cap` failure naming the edge cap; no partial edge
// set survives.

for (let i = 0; i < 50_001; i += 1) {
  host.emitEdge({
    source: `unit-${i}`,
    type: 'DEPENDS_ON',
    target: { key: `file:src/module-${i}.ts`, type: 'file', name: `module-${i}.ts` },
    confidence: 0.5,
  });
}
