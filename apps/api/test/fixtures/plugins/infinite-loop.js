// The infinite loop (#1716): spins forever so the interrupt handler is the
// only way out. The run must come back as a `timeout` failure naming the
// budget, and the runtime must still serve the next plugin.

let spin = 0;
while (true) {
  spin += 1;
}
