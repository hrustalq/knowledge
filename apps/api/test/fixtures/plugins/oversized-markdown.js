// The oversized markdown emitter (#1716): claims one unit whose serialized
// size is over the 256 KB per-unit cap. The run must stop as a `cap` failure
// naming the per-unit cap; the fat unit never survives.

const fat = 'x'.repeat(300 * 1024);
host.emitUnit({ externalId: 'fat-unit', title: fat });
