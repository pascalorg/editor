import {
  type AnyNode,
  type AnyNodeId,
  type CanonicalHandleDescriptor,
  createSceneApi,
  useScene,
} from '@pascal-app/core'
import useFloorplanMode from '../store/use-floorplan-mode'
import { deleteHandleListPoint } from './polygon-point-handles'
import { runGesture } from './run-gesture'

/**
 * A double-click on a handle, the same in both views and one undo step: a list's point goes, a
 * value returns to the one its handle resets it to. False when the handle takes none.
 */
export function doubleClickHandle(node: AnyNode, descriptor: CanonicalHandleDescriptor): boolean {
  const list = descriptor.kind === 'point' ? descriptor.list : undefined
  const reset = descriptor.kind === 'extent' ? descriptor.reset : undefined
  if (!list && reset === undefined) return false
  runGesture<void>(
    {
      begin() {},
      preview: () => ({}),
      cancel() {},
      commit: () => {
        const scene = createSceneApi(useScene)
        const live = scene.get(node.id as AnyNodeId) ?? node
        if (descriptor.kind === 'point') {
          const reason = deleteHandleListPoint(live, descriptor, scene)
          if (reason) useFloorplanMode.getState().showNotice(reason)
          return
        }
        if (descriptor.kind !== 'extent' || descriptor.currentValue(live) === reset) return
        const patch = descriptor.apply(live, reset!, scene)
        if (descriptor.commit) descriptor.commit(live, patch, scene)
        else scene.update(live.id as AnyNodeId, patch)
      },
    },
    { kind: 'handle-double-click' },
  ).commit()
  return true
}
