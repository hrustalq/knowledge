import { GraphRenderer, type GraphBuildState, type GraphVisualState } from './graph-renderer'
import type { GraphPalette } from './graph-theme'

type Command =
  | { type: 'init'; generation: number; canvas: OffscreenCanvas; palette: GraphPalette; reduced: boolean }
  | { type: 'build'; generation: number; revision: number; state: GraphBuildState }
  | { type: 'visual'; generation: number; state: GraphVisualState }
  | { type: 'resize'; generation: number; width: number; height: number; dpr: number }
  | { type: 'palette'; generation: number; palette: GraphPalette }
  | { type: 'fit'; generation: number }
  | { type: 'clear-focus' | 'invalidate'; generation: number; interaction: number }
  | { type: 'zoom'; generation: number; factor: number; cx?: number; cy?: number }
  | { type: 'pan'; generation: number; x: number; y: number }
  | { type: 'center'; generation: number; id: string; right: number; bottom: number }
  | { type: 'down' | 'leave'; generation: number; x?: number; y?: number }
  | { type: 'move'; generation: number; x: number; y: number }
  | { type: 'up'; generation: number; metaKey: boolean; ctrlKey: boolean; cancelled: boolean }
  | { type: 'aux'; generation: number; x: number; y: number }

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<Command>) => void) | null
  postMessage: (message: unknown) => void
}

let renderer: GraphRenderer | null = null
let generation = -1
let revision = -1
let interaction = 0

function reply(type: string, value: unknown) {
  scope.postMessage({ type, generation, revision, interaction, value })
}

scope.onmessage = ({ data: message }) => {
  if (message.type === 'init') {
    generation = message.generation
    renderer?.dispose()
    renderer = new GraphRenderer({
      canvas: message.canvas,
      palette: message.palette,
      reduced: message.reduced,
      hooks: {
        focus: (value) => reply('focus', value),
        action: (value) => reply('action', value),
        cursor: (value) => reply('cursor', value),
        ready: () => reply('ready', null),
        settled: () => reply('settled', null),
      },
      schedule: (callback) => setTimeout(() => callback(performance.now()), 16) as unknown as number,
      cancel: (handle) => clearTimeout(handle),
    })
    return
  }
  if (message.generation !== generation || !renderer) return
  switch (message.type) {
    case 'build':
      revision = message.revision
      renderer.build(message.state)
      break
    case 'visual': renderer.updateVisuals(message.state); break
    case 'resize': renderer.resize(message.width, message.height, message.dpr); break
    case 'palette': renderer.updatePalette(message.palette); break
    case 'fit': renderer.fit(); break
    case 'clear-focus':
      interaction = message.interaction
      renderer.clearFocus()
      break
    case 'invalidate': interaction = message.interaction; break
    case 'zoom': renderer.zoomBy(message.factor, message.cx, message.cy); break
    case 'pan': renderer.panBy(message.x, message.y); break
    case 'center': renderer.centerNode(message.id, { right: message.right, bottom: message.bottom }); break
    case 'down': renderer.pointerDown(message.x!, message.y!); break
    case 'move': renderer.pointerMove(message.x, message.y); break
    case 'up': renderer.pointerUp(message, message.cancelled); break
    case 'aux': renderer.auxClick(message.x, message.y); break
    case 'leave': renderer.leave(); break
  }
}
