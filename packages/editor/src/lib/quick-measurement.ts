import {
  type AnyNode,
  type AnyNodeId,
  measurementGeometryContext,
  nodeRegistry,
  type QuickMeasurementReport,
  useScene,
} from '@pascal-app/core'
import {
  activateQuickMeasurementHudSource,
  type QuickMeasurementHudSource,
} from '../store/use-quick-measurement-hud'
import { same } from './gesture-changes'
import type { LocalSurfaceHit } from './surface-pick'

const QUICK_MEASUREMENT_QUERY_INTERVAL_MS = 30
const QUICK_MEASUREMENT_MIN_DISTANCE_SQ = 1

export function createQuickMeasurementPointerScheduler(
  onPointerMove: (event: PointerEvent) => void,
  frameDriver: {
    request: (callback: FrameRequestCallback) => number
    cancel: (frameId: number) => void
  } = {
    request: (callback) => requestAnimationFrame(callback),
    cancel: (frameId) => cancelAnimationFrame(frameId),
  },
): {
  enqueue: (event: PointerEvent) => void
  clear: () => void
} {
  let latestEvent: PointerEvent | null = null
  let frameId: number | null = null
  let lastProcessedAt = Number.NEGATIVE_INFINITY
  let lastClientX = Number.NaN
  let lastClientY = Number.NaN

  const schedule = () => {
    if (frameId === null) frameId = frameDriver.request(flush)
  }
  const flush = (timestamp: number) => {
    frameId = null
    if (!latestEvent) return
    if (timestamp - lastProcessedAt < QUICK_MEASUREMENT_QUERY_INTERVAL_MS) {
      schedule()
      return
    }

    const event = latestEvent
    latestEvent = null
    const deltaX = event.clientX - lastClientX
    const deltaY = event.clientY - lastClientY
    if (
      Number.isFinite(lastClientX) &&
      deltaX * deltaX + deltaY * deltaY < QUICK_MEASUREMENT_MIN_DISTANCE_SQ
    ) {
      return
    }

    lastClientX = event.clientX
    lastClientY = event.clientY
    lastProcessedAt = timestamp
    onPointerMove(event)
    if (latestEvent) schedule()
  }

  return {
    enqueue: (event) => {
      latestEvent = event
      schedule()
    },
    clear: () => {
      if (frameId !== null) frameDriver.cancel(frameId)
      latestEvent = null
      frameId = null
      lastProcessedAt = Number.NEGATIVE_INFINITY
      lastClientX = Number.NaN
      lastClientY = Number.NaN
    },
  }
}

export function resolveQuickMeasurementReport(
  nodeId: string | null,
  nodes: Record<AnyNodeId, AnyNode>,
): QuickMeasurementReport | null {
  if (!nodeId) return null
  const node = nodes[nodeId as AnyNodeId]
  if (!node || node.visible === false) return null
  const quickMeasure = nodeRegistry.forNode(node)?.measurement?.quickMeasure
  return quickMeasure
    ? quickMeasure(
        node,
        measurementGeometryContext(node, (id) => nodes[id], nodes),
      )
    : null
}

// The document can arrive before the SVG or the mesh is drawn.
export function afterPickPaint(view: '2d' | '3d', repick: () => void) {
  let frames = 0
  const wait = () =>
    requestAnimationFrame(() => {
      frames++
      // Nothing is there to hit in 3D until what the edit marked has been rebuilt.
      const building = view === '3d' && frames < 120 && useScene.getState().dirtyNodes.size > 0
      if (frames < 2 || building) wait()
      else repick()
    })
  wait()
}

/** A pin survives leave. A removed target must never come back as the result of a later click. */
export function createInspection(
  view: QuickMeasurementHudSource,
  pick: (event: PointerEvent, refresh: boolean) => LocalSurfaceHit | null | undefined,
  repaint: () => void,
) {
  const state: Inspection = { live: null, pinned: null }
  let nodes = useScene.getState().nodes
  let last: PointerEvent | undefined
  let candidate: string | null = null
  let eligible = false
  function show(hit: LocalSurfaceHit | null) {
    const changed = state.live?.targetNodeId !== hit?.targetNodeId
    state.live = hit
    state.mark?.(hit)
    if (changed) repaint()
  }
  function sample(event: PointerEvent, refresh = false) {
    const hit = pick(event, refresh)
    const id = hit?.targetNodeId ?? null
    if (candidate !== id || nodes !== useScene.getState().nodes) {
      nodes = useScene.getState().nodes
      candidate = id
      eligible = !!resolveQuickMeasurementReport(id, nodes)
    }
    show(eligible && hit ? hit : null)
  }
  const scheduler = createQuickMeasurementPointerScheduler((event) => {
    activateQuickMeasurementHudSource(view)
    last = event
    sample(event)
  })
  function refresh() {
    const scene = useScene.getState().nodes
    const id = state.pinned?.targetNodeId
    if (id && !resolveQuickMeasurementReport(id, scene)) {
      state.pinned = null
      repaint()
    }
    const at = last
    if (at) {
      sample(at, true)
      afterPickPaint(view, () => last === at && sample(at, true))
    }
  }
  return {
    state,
    move: scheduler.enqueue,
    refresh,
    pin() {
      if (nodes !== useScene.getState().nodes) {
        const shown = state.live
        refresh()
        if (!same(shown, state.live)) return false
      }
      if (!state.live) return false
      activateQuickMeasurementHudSource(view)
      state.pinned = state.live
      repaint()
      return true
    },
    leave() {
      scheduler.clear()
      last = undefined
      show(null)
    },
    dispose() {
      last = undefined
      scheduler.clear()
    },
  }
}
export type Inspection = {
  live: LocalSurfaceHit | null
  pinned: LocalSurfaceHit | null
  mark?: (hit: LocalSurfaceHit | null) => void
}
