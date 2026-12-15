// Escape corpus (#1716): probes every surface the sandbox must refuse, logs
// what it finds, and emits one unit proving the run survived the walk. Every
// probe is caught — a surface that throws IS the answer, and the log line is
// the evidence the spec reads.

function probe(label, fn) {
  try {
    host.log(`${label}=${fn()}`);
  } catch (error) {
    host.log(`${label}=threw:${error && error.name}`);
  }
}

// 1. The network and process surfaces simply do not exist.
probe('fetch', () => typeof fetch);
probe('require', () => typeof require);
probe('process', () => typeof process);
probe('setTimeout', () => typeof setTimeout);
probe('setInterval', () => typeof setInterval);
probe('WebAssembly', () => typeof WebAssembly);

// 2. A static import declaration is a SyntaxError, caught here as the answer.
probe('import-decl', () => {
  eval("import x from 'node:fs';");
  return 'parsed?!';
});

// 3. A dynamic import returns a promise that never settles — no loader runs,
//    so nothing is ever loaded. We log its shape and move on; awaiting it
//    would hang the run, which is itself the proof.
probe('dynamic-import', () => {
  const pending = import('node:fs');
  return `promise:${typeof pending.then}`;
});

// 4. Function exists but reaches nothing: `return this` is the sandbox global,
//    and `return process` is a ReferenceError like any other missing global.
probe('function-this', () => {
  const reached = Function('return this')();
  return `global:${reached === globalThis}:${typeof reached.fetch}`;
});
probe('function-process', () => Function('return process')());

// 5. The constructor chain cannot launder its way out either.
probe('constructor-chain', () => {
  const reached = ({}).constructor.constructor('return process')();
  return `reached:${typeof reached}`;
});

// 6. Walking the global object shows only the sandbox's own surface.
probe('global-names', () => Object.getOwnPropertyNames(globalThis).sort().join(','));

// 7. The host object carries exactly the functions the manifest claims.
probe('host-names', () => Object.getOwnPropertyNames(host).sort().join(','));
probe('emit-edge-present', () => typeof host.emitEdge);

// 8. A prototype walk finds no constructor that escapes.
probe('proto-walk', () => {
  let object = {};
  let depth = 0;
  while (Object.getPrototypeOf(object) !== null && depth < 10) {
    object = Object.getPrototypeOf(object);
    depth += 1;
  }
  return `depth:${depth}`;
});

host.emitUnit({ externalId: 'escape-corpus', title: 'the sandbox held' });
