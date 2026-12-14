// The oversized log emitter (#1716): logs past the 20 KB total. The run must
// stop as a `cap` failure naming the log cap; the log buffer is not truncated,
// the run is refused.

const line = 'x'.repeat(1024);
for (let i = 0; i < 25; i += 1) {
  host.log(line);
}
