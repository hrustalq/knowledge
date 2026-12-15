// builder-edges.js — a builder fixture (#1721): emits a fixed pair of edges
// whose sources the builder pass resolves to pages. 'src/widget.ts' is a repo
// path a declaring page anchors; 'card-1' is a connector link's externalId.
// The spec anchors both (criterion 1), or leaves one unanchored and the whole
// set is refused (criterion 2).

host.emitEdge({
  source: 'src/widget.ts',
  type: 'DEPENDS_ON',
  target: { key: 'component:widget', type: 'component', name: 'Widget' },
  confidence: 0.9,
  snippet: 'src/widget.ts',
});

host.emitEdge({
  source: 'card-1',
  type: 'IMPLEMENTS',
  target: { key: 'component:card', type: 'component', name: 'Card' },
  confidence: 0.8,
  snippet: 'linked unit',
});
