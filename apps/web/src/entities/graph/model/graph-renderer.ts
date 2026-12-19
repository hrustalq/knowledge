import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
} from 'd3-force'
import { packIslands } from './document-layout'
import { radiusOf, type EdgeChange, type GraphEdgeInput, type GraphNodeInput, type GraphOptions } from './graph-model'
import { communityColor, entityColor, isOperationType, mix, rgba, type GraphPalette, type Rgb } from './graph-theme'

type GraphCanvas = HTMLCanvasElement | OffscreenCanvas
type GraphContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

type SimNode = GraphNodeInput & {
  x: number
  y: number
  vx: number
  vy: number
  fx?: number | null
  fy?: number | null
  r: number
}
type NodeLabel = { n: SimNode; x: number; y: number; a: number; rank: number }

type SimEdge = {
  source: SimNode
  target: SimNode
  forward?: boolean
  reverse?: boolean
  inferred: boolean
  change?: EdgeChange
}

export interface GraphBuildState {
  nodes: GraphNodeInput[]
  edges: (Pick<GraphEdgeInput, 'from' | 'to' | 'change' | 'extractor'> & { forward?: boolean; reverse?: boolean })[]
  rootId: string | null
  options: GraphOptions
  query: string
  compact: boolean
  insetLeft: number
}

export interface GraphVisualState {
  options: GraphOptions
  query: string
  insetLeft: number
}

export interface GraphFocus {
  edge?: number
  hovered: GraphNodeInput | null
  pinned: GraphNodeInput | null
  point: { x: number; y: number } | null
}

export type GraphAction =
  | { type: 'preview' | 'operation' | 'new-tab'; node: GraphNodeInput }
  | { type: 'connection'; index: number }
  | { type: 'select'; node: GraphNodeInput | null }
  | { type: 'clear' | 'cancel-navigation' }

export interface GraphRendererHooks {
  focus: (value: GraphFocus) => void
  action: (value: GraphAction) => void
  cursor: (value: 'grab' | 'grabbing' | 'pointer') => void
  ready: () => void
  settled: () => void
}

interface GraphRendererInit {
  canvas: GraphCanvas
  palette: GraphPalette
  reduced: boolean
  hooks: GraphRendererHooks
  schedule: (callback: (now: number) => void) => number
  cancel: (handle: number) => void
}

const TICK_BUDGET_MS = 8
const LABEL_BUDGET = 70
const LABEL_FONT = (size: number, weight = 500) =>
  `${weight} ${size}px Sora, Manrope, ui-sans-serif, system-ui, sans-serif`

/** The snapshot is deliberately explicit: positions never cross the worker boundary. */
function snapshot(n: SimNode | null): GraphNodeInput | null {
  if (!n) return null
  return {
    id: n.id,
    kind: n.kind,
    label: n.label,
    category: n.category,
    entityType: n.entityType,
    status: n.status,
    degree: n.degree,
    distance: n.distance,
    community: n.community,
  }
}

/**
 * Framework-free graph engine. The member component owns DOM and Vue state;
 * this owns physics, canvas, camera and hit testing in either thread.
 */
export class GraphRenderer {
  private readonly canvas: GraphCanvas
  private readonly ctx: GraphContext
  private readonly hooks: GraphRendererHooks
  private readonly schedule: GraphRendererInit['schedule']
  private readonly cancel: GraphRendererInit['cancel']
  private readonly reduced: boolean
  private palette: GraphPalette

  private sim: Simulation<SimNode, SimEdge> | null = null
  private nodes: SimNode[] = []
  private edges: SimEdge[] = []
  private readonly remembered = new Map<string, { x: number; y: number }>()
  private readonly adjacency = new Map<string, Set<string>>()
  private readonly clipCache = new Map<string, string>()

  private options!: GraphOptions
  private query = ''
  private compact = false
  private insetLeft = 0
  private rootId: string | null = null
  private width = 0
  private height = 0
  private dpr = 1
  private readonly view = { k: 1, x: 0, y: 0 }

  private hoveredEdge = -1
  private hovered: SimNode | null = null
  private pinned: SimNode | null = null
  private drag: {
    node: SimNode | null
    startX: number
    startY: number
    ox: number
    oy: number
    moved: boolean
  } | null = null

  private focusMix = 0
  private frameHandle = 0
  private running = false
  private lastFrame = 0
  private disposed = false
  private fitted = false
  private refitOnSettle = false
  private userFramed = false
  private lastStructure = ''
  private presettle = 0
  private afterPresettle: (() => void) | null = null
  private readyPending = true
  private settledPending = true

  constructor(init: GraphRendererInit) {
    this.canvas = init.canvas
    const ctx = init.canvas.getContext('2d')
    if (!ctx) throw new Error('Canvas2D is unavailable')
    this.ctx = ctx
    this.palette = init.palette
    this.reduced = init.reduced
    this.hooks = init.hooks
    this.schedule = init.schedule
    this.cancel = init.cancel
  }

  private get focusId() {
    return (this.pinned ?? this.hovered)?.id ?? null
  }

  private toScreenX(x: number) {
    return x * this.view.k + this.view.x
  }

  private toScreenY(y: number) {
    return y * this.view.k + this.view.y
  }

  updatePalette(palette: GraphPalette) {
    this.palette = palette
    this.wake()
  }

  private get documents() {
    return this.options && !this.options.showEntities && !this.rootId
  }

  build(state: GraphBuildState) {
    const changedMode = this.options?.showEntities !== state.options.showEntities
    this.options = state.options
    this.query = state.query
    this.compact = state.compact
    this.insetLeft = state.insetLeft
    this.rootId = state.rootId

    const { nodes, edges } = state
    const previousCount = this.nodes.length
    const structure = `${nodes.length}:${edges.length}:${nodes.map((n) => n.id).join(',')}`
    const sameNodes = structure === this.lastStructure
    this.lastStructure = structure

    for (const n of this.nodes) this.remembered.set(n.id, { x: n.x, y: n.y })
    this.hoveredEdge = -1
    this.hovered = null
    this.pinned = null
    this.drag = null
    this.notifyFocus()

    this.nodes = nodes.map((n, i) => {
      const prev = this.remembered.get(n.id)
      const a = i * 2.399963
      const rad = 14 * Math.sqrt(i)
      return {
        ...n,
        r: radiusOf(n, n.id === this.rootId),
        x: prev?.x ?? Math.cos(a) * rad,
        y: prev?.y ?? Math.sin(a) * rad,
        vx: 0,
        vy: 0,
      }
    })
    const byId = new Map(this.nodes.map((n) => [n.id, n]))

    this.adjacency.clear()
    this.edges = []
    for (const e of edges) {
      const source = byId.get(e.from)
      const target = byId.get(e.to)
      if (!source || !target) continue
      this.edges.push({ source, target, forward: e.forward, reverse: e.reverse, inferred: e.extractor === 'inferred', change: e.change })
      if (!this.adjacency.has(e.from)) this.adjacency.set(e.from, new Set())
      if (!this.adjacency.has(e.to)) this.adjacency.set(e.to, new Set())
      this.adjacency.get(e.from)!.add(e.to)
      this.adjacency.get(e.to)!.add(e.from)
    }

    const o = this.options
    const scale = this.compact ? 0.72 : 1
    const gravity = Math.min(0.035 + nodes.length / 5200, 0.115)
    this.sim?.stop()
    this.presettle = 0
    this.afterPresettle = null
    this.readyPending = true
    this.settledPending = true
    this.refitOnSettle = false
    if (this.documents) {
      this.sim = null
      packIslands(this.nodes, this.adjacency, Math.max(this.width - this.insetLeft, 1) / Math.max(this.height - 100, 1))
      if (changedMode || !this.userFramed) this.fit()
      this.wake()
      return
    }
    const s = forceSimulation<SimNode>(this.nodes)
      .force(
        'link',
        forceLink<SimNode, SimEdge>(this.edges)
          .id((d) => d.id)
          .distance((l) => (34 + l.source.r + l.target.r) * o.linkDistance * scale)
          .strength((l) => 1 / Math.min(4, Math.max(this.adjacency.get(l.source.id)?.size ?? 1, this.adjacency.get(l.target.id)?.size ?? 1))),
      )
      .force('charge', forceManyBody<SimNode>().strength((d) => -(46 + d.r * 8) * o.repel * scale).distanceMax(320))
      .force('collide', forceCollide<SimNode>((d) => d.r + 6).strength(0.9))
      .force('x', forceX(0).strength(gravity))
      .force('y', forceY(0).strength(gravity))
      .alpha(1)
      .alphaDecay(0.028)
      .velocityDecay(0.42)
    s.stop()
    this.sim = s

    const reframe = changedMode || !this.fitted || (!sameNodes && Math.abs(nodes.length - previousCount) > previousCount * 0.25)
    if (this.reduced) {
      this.settleFirst(320, () => {
        if (reframe) { this.fit(); this.fitted = true }
      })
      return
    }
    if (sameNodes) {
      s.alpha(0.32)
      if (reframe) { this.fit(); this.fitted = true; this.refitOnSettle = true }
      this.wake()
      return
    }
    this.settleFirst(90, () => {
      s.alpha(0.55)
      if (reframe) { this.fit(); this.fitted = true; this.refitOnSettle = true }
    })
  }

  updateVisuals(state: GraphVisualState) {
    this.options = state.options
    this.query = state.query
    this.insetLeft = state.insetLeft
    this.wake()
  }

  resize(width: number, height: number, dpr: number) {
    if (!width || !height) return
    const wasUnsized = !this.width || !this.height
    this.width = width
    this.height = height
    this.dpr = dpr
    this.canvas.width = Math.round(width * dpr)
    this.canvas.height = Math.round(height * dpr)
    if (wasUnsized || !this.userFramed) this.fit()
    else this.wake()
  }

  fit(paddingOverride?: number) {
    if (!this.nodes.length || !this.width || !this.height) return
    const padding = paddingOverride ?? Math.max(14, Math.min(44, Math.min(this.width, this.height) * 0.09))
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const n of this.nodes) {
      minX = Math.min(minX, n.x - n.r); maxX = Math.max(maxX, n.x + n.r)
      minY = Math.min(minY, n.y - n.r); maxY = Math.max(maxY, n.y + n.r)
    }
    const left = padding + this.insetLeft
    const top = this.documents ? Math.max(64, padding) : padding
    const availW = Math.max(this.width - left - padding, 80)
    const availH = Math.max(this.height - top - (this.documents ? 136 : padding), 80)
    const w = Math.max(maxX - minX, 1)
    const h = Math.max(maxY - minY, 1)
    this.view.k = Math.min(Math.min(availW / w, availH / h), 1.6)
    this.view.x = left + availW / 2 - ((minX + maxX) / 2) * this.view.k
    this.view.y = top + availH / 2 - ((minY + maxY) / 2) * this.view.k
    this.userFramed = false
    this.wake()
  }

  zoomBy(factor: number, cx = this.width / 2, cy = this.height / 2) {
    this.userFramed = true
    const next = Math.min(Math.max(this.view.k * factor, 0.12), 4)
    const ratio = next / this.view.k
    this.view.x = cx - (cx - this.view.x) * ratio
    this.view.y = cy - (cy - this.view.y) * ratio
    this.view.k = next
    this.wake()
  }

  panBy(x: number, y: number) {
    this.userFramed = true
    this.view.x += x
    this.view.y += y
    this.wake()
  }

  clearFocus() {
    this.hoveredEdge = -1
    this.hovered = null
    this.pinned = null
    this.notifyFocus()
    this.wake()
  }

  centerNode(id: string, bounds: { right: number; bottom: number }) {
    const n = this.nodes.find((node) => node.id === id)
    if (!n) return
    this.userFramed = true
    this.view.x = (this.insetLeft + bounds.right) / 2 - n.x * this.view.k
    this.view.y = bounds.bottom / 2 - n.y * this.view.k
    this.pinned = n
    this.notifyFocus()
    this.wake()
  }

  private settleFirst(ticks: number, then: () => void) {
    this.presettle = ticks
    this.afterPresettle = then
    this.wake()
  }

  private wake() {
    if (this.running || this.disposed) return
    this.running = true
    this.lastFrame = performance.now()
    this.frameHandle = this.schedule((now) => this.frame(now))
  }

  private frame(now: number) {
    if (this.disposed) return
    const s = this.sim
    if (s && this.presettle > 0) {
      const until = performance.now() + TICK_BUDGET_MS
      do {
        s.tick()
        this.presettle--
      } while (this.presettle > 0 && performance.now() < until)
      if (this.presettle > 0) {
        this.frameHandle = this.schedule((time) => this.frame(time))
        return
      }
      const then = this.afterPresettle
      this.afterPresettle = null
      then?.()
      this.lastFrame = now
    }

    const settling = this.advanceSimulation(now, s)
    const target = this.focusId || this.hoveredEdge >= 0 || this.query ? 1 : 0
    const delta = target - this.focusMix
    this.focusMix += delta * (this.reduced ? 0.5 : 0.22)
    if (Math.abs(delta) < 0.004) this.focusMix = target

    this.draw()
    this.notifyFrameReady(settling)

    if (settling || this.focusMix !== target) this.frameHandle = this.schedule((time) => this.frame(time))
    else this.running = false
  }

  private notifyFrameReady(settling: boolean) {
    if (this.readyPending && this.width && this.height) {
      this.readyPending = false
      this.hooks.ready()
    }
    if (!settling && this.settledPending && this.width && this.height) {
      this.settledPending = false
      this.hooks.settled()
    }
  }

  private advanceSimulation(now: number, s: Simulation<SimNode, SimEdge> | null) {
    const elapsed = Math.min(now - this.lastFrame, 200)
    this.lastFrame = now
    const settling = !!s && s.alpha() > s.alphaMin()
    if (s && settling) {
      const steps = Math.min(Math.max(Math.round(elapsed / 16.7), 1), 6)
      const until = performance.now() + TICK_BUDGET_MS
      for (let i = 0; i < steps && s.alpha() > s.alphaMin() && (i === 0 || performance.now() < until); i++) s.tick()
    }
    if (!settling && this.refitOnSettle) {
      this.refitOnSettle = false
      if (!this.userFramed) this.fit()
    }
    return settling
  }

  private matches(n: SimNode) {
    const q = this.query.trim().toLowerCase()
    return !!q && n.label.toLowerCase().includes(q)
  }

  private draw() {
    const ctx = this.ctx
    const p = this.palette
    if (!this.width || !this.height) return

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, this.width, this.height)
    ctx.lineCap = 'round'

    const lit = this.litNodes()
    const hasFocus = lit.size > 0
    const dim = 1 - this.focusMix * 0.9
    const strength = (id: string) => (!hasFocus || lit.has(id) ? 1 : dim)
    const k = this.view.k

    this.drawEdges(lit, strength)

    const labels: NodeLabel[] = []
    for (const n of this.nodes) {
      const x = this.toScreenX(n.x)
      const y = this.toScreenY(n.y)
      const r = n.r * k
      if (x < -r - 80 || x > this.width + r + 80 || y < -r - 60 || y > this.height + r + 60) continue

      const isRoot = n.id === this.rootId
      const isFocus = n.id === this.focusId
      const a = strength(n.id)
      const base = n.kind === 'document'
        ? this.options.colorByCommunity && n.community ? communityColor(p, n.community) : p.primary
        : entityColor(p, n.entityType)

      if ((isRoot || isFocus) && a > 0.5 && r > 2) {
        const halo = ctx.createRadialGradient(x, y, r * 0.8, x, y, r * 4.2)
        halo.addColorStop(0, rgba(base, 0.3))
        halo.addColorStop(1, rgba(base, 0))
        ctx.globalAlpha = isFocus ? this.focusMix : 0.85
        ctx.fillStyle = halo
        ctx.beginPath()
        ctx.arc(x, y, r * 4.2, 0, Math.PI * 2)
        ctx.fill()
      }

      this.drawNodeShape(n, x, y, r, a, base, isRoot, isFocus)

      const label = this.nodeLabel(n, x, y, r, a, lit.has(n.id))
      if (label) labels.push(label)
    }

    this.drawLabels(labels)
  }

  private drawEdge(e: SimEdge, a: number, isLit: boolean) {
    const { ctx, palette: p } = this
    const k = this.view.k
    ctx.globalAlpha = 1
    if (this.documents) {
      ctx.lineWidth = isLit ? 2 : 1.5
      this.drawConnection(e, isLit ? 1 : a * 3.75)
      return
    }
    const ended = e.change === 'ended'
    const added = e.change === 'added'
    ctx.strokeStyle = added ? rgba(p.added, Math.max(a, 0.6)) : isLit ? rgba(p.primary, ended ? a * 0.6 : a) : rgba(p.foreground, ended ? Math.max(a, 0.32) : a)
    ctx.lineWidth = (isLit || added ? 1.5 : 1) * Math.min(Math.max(k, 0.6), 1.4)
    ctx.setLineDash(ended ? [0.6 * k, 3.2 * k] : e.inferred ? [2.5 * k, 3 * k] : [])
    ctx.lineCap = ended ? 'round' : 'butt'
    ctx.beginPath()
    ctx.moveTo(this.toScreenX(e.source.x), this.toScreenY(e.source.y))
    ctx.lineTo(this.toScreenX(e.target.x), this.toScreenY(e.target.y))
    ctx.stroke()
  }

  private drawConnection(e: SimEdge, alpha: number) {
    const { ctx, view, palette } = this
    const x = this.toScreenX(e.source.x)
    const y = this.toScreenY(e.source.y)
    const dx = this.toScreenX(e.target.x) - x
    const dy = this.toScreenY(e.target.y) - y
    const length = Math.hypot(dx, dy)
    if (!length) return
    const direct = e.forward || e.reverse
    ctx.strokeStyle = ctx.fillStyle = rgba(direct ? palette.primary : palette.foreground, alpha)
    ctx.setLineDash(direct ? [] : [4, 4])
    ctx.beginPath()
    ctx.moveTo(x, y)
    ctx.lineTo(x + dx, y + dy)
    ctx.stroke()

    const arrow = (node: SimNode, sign: number) => {
      const ux = sign * dx / length, uy = sign * dy / length
      const r = (node.r + 2) * view.k
      const tipX = this.toScreenX(node.x) - ux * r
      const tipY = this.toScreenY(node.y) - uy * r
      const size = Math.min(10, view.k * 9)
      ctx.beginPath()
      ctx.moveTo(tipX, tipY)
      ctx.lineTo(tipX - size * (ux + uy / 2), tipY - size * (uy - ux / 2))
      ctx.lineTo(tipX - size * (ux - uy / 2), tipY - size * (uy + ux / 2))
      ctx.fill()
    }
    if (e.forward) arrow(e.target, 1)
    if (e.reverse) arrow(e.source, -1)
  }

  private drawEdges(lit: Set<string>, strength: (id: string) => number) {
    const ctx = this.ctx
    const hasFocus = lit.size > 0
    for (const pass of [0, 1] as const) {
      for (const e of this.edges) {
        const isLit = hasFocus && lit.has(e.source.id) && lit.has(e.target.id)
        if ((pass === 1) !== isLit) continue
        const a = isLit ? 0.55 + this.focusMix * 0.25 : 0.2 * strength(e.source.id) * strength(e.target.id)
        if (a < 0.012) continue
        this.drawEdge(e, a, isLit)
      }
    }
    ctx.setLineDash([])
    ctx.lineCap = 'butt'
  }

  private drawLabels(labels: NodeLabel[]) {
    const { ctx, palette: p } = this
    const size = this.compact ? 10 : 11.5
    const lineH = size + 4
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    labels.sort((a, b) => b.rank - a.rank)

    const placed: { x0: number; y0: number; x1: number; y1: number }[] = []
    let drawn = 0
    for (const l of labels) {
      if (l.a < 0.16 || drawn >= LABEL_BUDGET) continue
      const isDoc = l.n.kind === 'document'
      ctx.font = LABEL_FONT(isDoc ? size + 0.5 : size - 1, isDoc ? 600 : 500)
      const text = this.clip(ctx, l.n.label, this.compact ? 96 : 132)
      const half = ctx.measureText(text).width / 2 + 2
      const box = { x0: l.x - half, y0: l.y - 1, x1: l.x + half, y1: l.y + lineH }
      if (placed.some((other) => box.x0 < other.x1 && box.x1 > other.x0 && box.y0 < other.y1 && box.y1 > other.y0)) continue
      placed.push(box)
      drawn++
      ctx.globalAlpha = l.a
      ctx.strokeStyle = rgba(p.background, 0.92)
      ctx.lineWidth = 3.5
      ctx.strokeText(text, l.x, l.y)
      ctx.fillStyle = rgba(isDoc ? p.foreground : p.muted, isDoc ? 1 : 0.95)
      ctx.fillText(text, l.x, l.y)
    }
    ctx.globalAlpha = 1
  }

  private drawNodeShape(n: SimNode, x: number, y: number, r: number, a: number, base: Rgb, isRoot: boolean, isFocus: boolean) {
    const { ctx, palette: p } = this
    ctx.globalAlpha = 1
    if (n.kind === 'document') {
      ctx.fillStyle = rgba(isRoot ? mix(base, p.foreground, 0.08) : base, a)
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fill()
      const status = n.status === 'indexed' ? null : n.status === 'failed' ? p.status.failed
        : n.status === 'indexing' || n.status === 'finalized' ? p.status.indexing
        : n.status ? null : p.status.draft
      if (status && r > 3) {
        ctx.strokeStyle = rgba(status, a)
        ctx.lineWidth = Math.max(1.4, r * 0.22)
        ctx.beginPath()
        ctx.arc(x, y, r + ctx.lineWidth * 0.6, 0, Math.PI * 2)
        ctx.stroke()
      }
      if (isFocus || isRoot) {
        ctx.strokeStyle = rgba(p.background, Math.min(a, 0.9))
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.arc(x, y, r + 2.5, 0, Math.PI * 2)
        ctx.stroke()
      }
    } else {
      ctx.fillStyle = rgba(p.background, a)
      ctx.beginPath()
      if (isOperationType(n.entityType)) ctx.roundRect(x - r * 0.9, y - r * 0.9, r * 1.8, r * 1.8, r * 0.3)
      else ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = rgba(base, a * (isFocus ? 1 : 0.85))
      ctx.lineWidth = Math.max(1.2, r * 0.34)
      ctx.stroke()
    }
  }

  private nodeLabel(n: SimNode, x: number, y: number, r: number, a: number, isLit: boolean): NodeLabel | undefined {
    const isFocus = n.id === this.focusId
    const isRoot = n.id === this.rootId
    const showAll = this.view.k >= this.options.labelZoom
    const loud = isRoot || isFocus || isLit || (n.degree ?? 0) >= 6 || this.matches(n)
    if ((showAll || loud) && r > 1.5) {
      const rank =
        (isFocus ? 4000 : 0) +
        (isRoot ? 3000 : 0) +
        (isLit ? 2000 : 0) +
        (this.matches(n) ? 1500 : 0) +
        (n.kind === 'document' ? 400 : 0) +
        (n.degree ?? 0)
      return { n, x, y: y + r + (this.compact ? 8 : 10), a, rank }
    }
  }

  private litNodes() {
    const q = this.query.trim().toLowerCase()
    const lit = new Set<string>()
    const focusId = this.focusId
    const edge = this.edges[this.hoveredEdge]
    if (edge) return new Set([edge.source.id, edge.target.id])
    if (focusId) {
      lit.add(focusId)
      for (const id of this.adjacency.get(focusId) ?? []) lit.add(id)
    } else if (q) {
      for (const n of this.nodes) if (this.matches(n)) lit.add(n.id)
    }
    return lit
  }

  private clip(ctx: GraphContext, text: string, max: number) {
    const key = `${ctx.font}|${max}|${text}`
    const hit = this.clipCache.get(key)
    if (hit !== undefined) return hit
    let out = text
    if (ctx.measureText(text).width > max) {
      let lo = 1
      let hi = text.length
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (ctx.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid
        else hi = mid - 1
      }
      out = `${text.slice(0, lo).trimEnd()}…`
    }
    if (this.clipCache.size > 4000) this.clipCache.clear()
    this.clipCache.set(key, out)
    return out
  }

  private pick(px: number, py: number): SimNode | null {
    let best: SimNode | null = null
    let bestD = Infinity
    for (const n of this.nodes) {
      const dx = px - this.toScreenX(n.x)
      const dy = py - this.toScreenY(n.y)
      const d = dx * dx + dy * dy
      const hit = Math.max(n.r * this.view.k + 6, 11)
      if (d <= hit * hit && d < bestD) { best = n; bestD = d }
    }
    return best
  }

  private pickEdge(x: number, y: number) {
    if (!this.documents) return -1
    let best = -1, distance = 12 ** 2
    for (const [i, { source, target }] of this.edges.entries()) {
      const dx = (target.x - source.x) * this.view.k
      const dy = (target.y - source.y) * this.view.k
      const px = x - this.toScreenX(source.x), py = y - this.toScreenY(source.y)
      const t = (px * dx + py * dy) / (dx * dx + dy * dy)
      if (t <= 0 || t >= 1) continue
      const d = (px - t * dx) ** 2 + (py - t * dy) ** 2
      if (d < distance) { distance = d; best = i }
    }
    return best
  }

  private notifyFocus() {
    this.hooks.focus({
      edge: this.hoveredEdge,
      hovered: snapshot(this.hovered),
      pinned: snapshot(this.pinned),
      point: this.hovered ? { x: this.toScreenX(this.hovered.x), y: this.toScreenY(this.hovered.y) } : null,
    })
  }

  pointerDown(x: number, y: number) {
    const node = this.pick(x, y)
    this.drag = { node, startX: x, startY: y, ox: this.view.x, oy: this.view.y, moved: false }
    if (node && !this.reduced) {
      this.settledPending = true
      this.sim?.alphaTarget(0.32)
      node.fx = node.x
      node.fy = node.y
    }
    this.wake()
  }

  pointerMove(x: number, y: number) {
    const drag = this.drag
    if (!drag) {
      this.hovered = this.pick(x, y)
      this.hoveredEdge = this.hovered ? -1 : this.pickEdge(x, y)
      this.notifyFocus()
      this.hooks.cursor(this.hovered || this.hoveredEdge >= 0 ? 'pointer' : 'grab')
      this.wake()
      return
    }
    if (Math.abs(x - drag.startX) + Math.abs(y - drag.startY) > 3) drag.moved = true
    if (drag.node) {
      drag.node.fx = (x - this.view.x) / this.view.k
      drag.node.fy = (y - this.view.y) / this.view.k
      if (this.reduced || !this.sim) { drag.node.x = drag.node.fx; drag.node.y = drag.node.fy }
    } else {
      this.userFramed = true
      this.view.x = drag.ox + (x - drag.startX)
      this.view.y = drag.oy + (y - drag.startY)
      this.hooks.cursor('grabbing')
    }
    this.wake()
  }

  pointerUp(modifiers: { metaKey: boolean; ctrlKey: boolean }, cancelled = false) {
    const drag = this.drag
    this.drag = null
    this.hooks.cursor('grab')
    if (!drag) return
    if (drag.node) {
      if (!this.reduced) this.sim?.alphaTarget(0)
      drag.node.fx = null
      drag.node.fy = null
    }
    if (cancelled) { this.wake(); return }
    if (drag.moved) { this.wake(); return }

    const node = drag.node
    if (!node) {
      const index = this.pickEdge(drag.startX, drag.startY)
      this.clearFocus()
      this.hooks.action(index < 0 ? { type: 'clear' } : { type: 'connection', index })
      return
    }
    if (node.kind === 'document' && (modifiers.metaKey || modifiers.ctrlKey)) {
      this.hooks.action({ type: 'new-tab', node: snapshot(node)! })
      return
    }
    if (node.kind === 'document' && node.id !== this.rootId) {
      this.pinned = node
      this.notifyFocus()
      this.hooks.action({ type: 'preview', node: snapshot(node)! })
      this.wake()
      return
    }
    if (node.kind === 'entity' && isOperationType(node.entityType)) {
      this.hooks.action({ type: 'operation', node: snapshot(node)! })
      return
    }
    this.pinned = this.pinned?.id === node.id ? null : node
    this.notifyFocus()
    this.hooks.action({ type: 'select', node: snapshot(this.pinned) })
    this.wake()
  }

  auxClick(x: number, y: number) {
    const node = this.pick(x, y)
    if (node?.kind === 'document') this.hooks.action({ type: 'new-tab', node: snapshot(node)! })
    else this.hooks.action({ type: 'cancel-navigation' })
  }

  leave() {
    this.hoveredEdge = -1
    this.hovered = null
    this.notifyFocus()
    this.wake()
  }

  dispose() {
    this.disposed = true
    this.cancel(this.frameHandle)
    this.running = false
    this.sim?.stop()
  }
}
