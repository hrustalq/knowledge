// The huge-array emitter (#1716): claims a unit whose field is a sparse array
// with a length past PLUGIN_MAX_ENTRIES. A QuickJS array can carry a length
// with no elements behind it (`a.length = n`), and the converter runs on the
// host, outside the interrupt handler's reach, so an uncapped Array.from plus a
// fill loop would be a host DoS. The run must stop as an `escape-refusal`
// naming the entries cap — the host refuses before it allocates, never truncates.

const big = [];
big.length = 20000; // sparse: length 20 000, no elements behind it
host.emitUnit({ externalId: 'huge', title: 'huge array', tags: big });
