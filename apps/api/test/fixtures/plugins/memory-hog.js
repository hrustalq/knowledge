// The memory hog (#1716): allocates until the runtime's heap ceiling fires.
// The run must come back as a `memory` failure, not an OOM of the API process,
// and the runtime must still serve the next plugin.

const chunks = [];
while (true) {
  chunks.push(new Array(1024 * 256).fill(0x41));
}
