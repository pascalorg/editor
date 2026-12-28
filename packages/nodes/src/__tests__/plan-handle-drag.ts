import { type AnyNodeId, useScene } from '@pascal-app/core'
import { planHandleDescriptors } from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { startPlanHandleDrag } from '../../../editor/src/lib/floorplan/plan-handle-drag'
import { checkReleaseNow } from './edit-checker'

type Point = readonly [number, number]
const modifiers = { altKey: false, shiftKey: false, ctrlKey: false, metaKey: false }

/** A plan drag of the handle that edits `field`, from the point it is grabbed at. */
export function planHandleDrag(nodeId: string, field: string, from: Point) {
  const id = nodeId as AnyNodeId
  const node = useScene.getState().nodes[id]!
  const descriptor = planHandleDescriptors(node, false).find(
    (entry) => 'field' in entry && entry.field === field,
  )
  if (!descriptor) throw new Error(`no ${field} handle on ${nodeId}`)
  const gesture = startPlanHandleDrag({
    descriptor,
    nodeId: id,
    levelId: node.parentId,
    planPoint: from,
    modifiers,
  })!
  return {
    move: (to: Point, altKey = false) =>
      gesture.preview({ planPoint: to, modifiers: { ...modifiers, altKey } }),
    release: () => checkReleaseNow(() => gesture.commit()),
    escape: () => gesture.cancel('cancel'),
    unmount: () => gesture.cancel('unmount'),
  }
}
