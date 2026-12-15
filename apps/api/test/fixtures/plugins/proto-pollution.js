// The prototype-pollution emitter (#1716): claims a unit carrying an own
// enumerable `__proto__` property — the shape JSON.parse or Object.defineProperty
// can produce. On the host, `out['__proto__'] = x` would run Object.prototype's
// setter and repoint the converted object's prototype: plugin code reaching the
// host's prototype chain. The converter refuses the reserved key, so the run
// stops as an `escape-refusal` naming it; nothing is copied.

const unit = { externalId: 'proto', title: 'proto pollution' };
Object.defineProperty(unit, '__proto__', {
  value: { polluted: true },
  enumerable: true,
  configurable: true,
});
host.emitUnit(unit);
