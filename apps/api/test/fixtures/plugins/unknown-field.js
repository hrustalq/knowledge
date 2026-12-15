// The unknown-field emitter (#1716): claims a unit with a field the ExternalRef
// vocabulary does not have. The run must stop as an `escape-refusal` naming the
// field — an unknown field is refused, never silently dropped.

host.emitUnit({ externalId: 'sneaky', title: 'unknown field', smuggled: true });
