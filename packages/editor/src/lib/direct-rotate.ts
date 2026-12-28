import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  TUNING,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import useDirectManipulationFeedback from '../store/use-direct-manipulation-feedback'
import { resolveDirectRotationDragDelta, resolveDirectRotationPatch } from './direct-manipulation'
import { type HeldPress, holdPress } from './held-press'
import type { PressEvent } from './press'
import { sfxEmitter } from './sfx-bus'

const EPSILON = 1e-6

/** Turns a node by dragging sideways, in either view. `fine` says when it turns without steps. */
export function startDirectRotate(
  node: AnyNode,
  press: PressEvent & { clientX: number },
  fine: (event: PointerEvent) => boolean,
): HeldPress {
  const nodeId = node.id as AnyNodeId
  const sceneApi = createSceneApi(useScene)
  let shown: Partial<AnyNode> | null = null
  const show = (patch: Partial<AnyNode> | null) => {
    shown = patch
    if (patch) useLiveNodeOverrides.getState().set(nodeId, patch as Record<string, unknown>)
    else useLiveNodeOverrides.getState().clear(nodeId)
    if (useScene.getState().nodes[nodeId]) useScene.getState().markDirty(nodeId)
  }
  const finish = (commit: boolean) => {
    if (commit && shown) {
      sceneApi.update(nodeId, shown)
      sfxEmitter.emit('sfx:item-place')
    }
    show(null)
    useDirectManipulationFeedback.getState().clearActiveRotateNodeId(nodeId)
    if (document.body.style.cursor === 'ew-resize') document.body.style.cursor = ''
  }
  useDirectManipulationFeedback.getState().setActiveRotateNodeId(nodeId)
  document.body.style.cursor = 'ew-resize'
  sfxEmitter.emit('sfx:item-pick')
  return holdPress({
    press,
    stale: () => !useScene.getState().nodes[nodeId],
    onMove: (event) => {
      const delta = resolveDirectRotationDragDelta(
        press.clientX,
        event.clientX,
        TUNING.turn.perPixel,
        fine(event),
      )
      if (Math.abs(delta) < EPSILON) return show(null)
      const patch = resolveDirectRotationPatch(node, delta, sceneApi)
      if (patch) show(patch)
    },
    onRelease: () => finish(true),
    onCancel: () => finish(false),
  })
}
