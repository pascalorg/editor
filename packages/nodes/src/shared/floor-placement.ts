import {
  type AnyNode,
  emitter,
  type GridEvent,
  type NodeEvent,
  sceneRegistry,
  snapPointToGrid,
} from '@pascal-app/core'
import { Vector3 } from 'three'

export type FloorPlacementClickTriggerEvent = GridEvent | NodeEvent<AnyNode>

const worldVector = new Vector3()

export function getLevelLocalSnappedPosition(
  levelId: string,
  event: FloorPlacementClickTriggerEvent,
  gridStep: number,
  bypassGrid = false,
): [number, number, number] {
  const levelObject = sceneRegistry.nodes.get(levelId)
  if (!levelObject) {
    const rawPoint = 'node' in event ? event.position : event.localPosition
    const [sx, sz] = bypassGrid
      ? [rawPoint[0], rawPoint[2]]
      : snapPointToGrid([rawPoint[0], rawPoint[2]], gridStep)
    return [sx, 0, sz]
  }

  worldVector.set(event.position[0], event.position[1], event.position[2])
  levelObject.updateWorldMatrix(true, false)
  if (!bypassGrid) {
    const [sx, sz] = snapPointToGrid([worldVector.x, worldVector.z], gridStep)
    worldVector.x = sx
    worldVector.z = sz
  }
  levelObject.worldToLocal(worldVector)
  return [worldVector.x, 0, worldVector.z]
}

// Node-surface clicks (wall/slab/…) are synthesized on pointerup; the
// browser's real `click` fires right after and would re-trigger the same
// placement through the canvas-level `grid:click` listener, which R3F
// stopPropagation cannot reach. Eat that one follow-up click.
function swallowFollowUpBrowserClick() {
  if (typeof window === 'undefined') return
  const swallow = (e: Event) => {
    e.stopPropagation()
    e.preventDefault()
  }
  window.addEventListener('click', swallow, { capture: true, once: true })
  setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 300)
}

export function stopPlacementCommitPropagation(event: FloorPlacementClickTriggerEvent) {
  const native = (event as { nativeEvent?: unknown }).nativeEvent
  const nativeStopPropagation = (native as { stopPropagation?: () => void } | undefined)
    ?.stopPropagation
  if (typeof nativeStopPropagation === 'function') {
    nativeStopPropagation.call(native)
  }
  const direct = (event as { stopPropagation?: () => void }).stopPropagation
  if (typeof direct === 'function') direct.call(event)
  if ('node' in event) swallowFollowUpBrowserClick()
}

export function subscribeFloorPlacementClicks(
  onClick: (event: FloorPlacementClickTriggerEvent) => void,
) {
  emitter.on('grid:click', onClick)
  emitter.on('node:click', onClick)

  return () => {
    emitter.off('grid:click', onClick)
    emitter.off('node:click', onClick)
  }
}

export function subscribeFloorPlacementDoubleClicks(
  onDoubleClick: (event: FloorPlacementClickTriggerEvent) => void,
) {
  emitter.on('grid:double-click', onDoubleClick)
  emitter.on('node:double-click', onDoubleClick)

  return () => {
    emitter.off('grid:double-click', onDoubleClick)
    emitter.off('node:double-click', onDoubleClick)
  }
}
