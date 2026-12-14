// The oversized unit emitter (#1716): claims 501 units, one past the cap. The
// run must stop as a `cap` failure naming the unit cap, and no partial unit
// set may survive — the failure arm carries no units at all.

for (let i = 0; i < 501; i += 1) {
  host.emitUnit({ externalId: `unit-${i}`, title: `unit ${i}` });
}
