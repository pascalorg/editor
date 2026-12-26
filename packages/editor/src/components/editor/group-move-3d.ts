import { type AnyNodeId, groupParticipants, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import type { Camera, Raycaster } from 'three'
import { GROUP_MOVE_DRAG_LABEL } from '../../lib/contextual-help'
import { swallowNextClick } from '../../lib/swallow-click'
import { VIEW_3D } from '../../store/view-layout'
import { suppressBoxSelectForPointer } from '../tools/select/box-select-state'
import { startGroupPickUp } from './group-actions'
import { beginGroupSession, holdGroup } from './group-session'
import { carryPlane, computeGroupBox, levelFrame, type Vec2 } from './group-transform-shared'

/**
 * Pressing any selected member's body in 3D and dragging carries the whole selection on the
 * ground; a plain click picks it up. Returns false (attaching nothing) unless the node is a member
 * of a multi-selection that can be carried.
 */
export function armGroupMove3d(args: {
  nodeId: AnyNodeId
  clientX: number
  clientY: number
  nativeEvent: PointerEvent
  camera: Camera
  raycaster: Raycaster
  domElement: HTMLCanvasElement
}): boolean {
  const { nodeId, clientX, clientY, camera, raycaster, domElement } = args
  const { selectedIds, levelId } = useViewer.getState().selection
  const { nodes } = useScene.getState()
  if (selectedIds.length < 2 || !selectedIds.includes(nodeId)) return false
  if (!groupParticipants(selectedIds, levelId, nodes).includes(nodeId)) return false
  suppressBoxSelectForPointer(args.nativeEvent)

  // Read in the level's own frame: a building can be turned.
  const { inverse } = levelFrame(levelId)
  let carriedTo: ReturnType<typeof carryPlane> | null = null
  const pointAt = (x: number, y: number): Vec2 | null => {
    const hit = carriedTo?.(x, y)?.applyMatrix4(inverse)
    return hit ? [hit.x, hit.z] : null
  }
  let from: Vec2 | null = null
  return holdGroup({
    press: {
      clientX,
      clientY,
      pointerId: args.nativeEvent.pointerId,
      target: args.nativeEvent.target,
    },
    view: VIEW_3D,
    begin: (onEnd) => {
      const ids = groupParticipants(selectedIds, levelId, useScene.getState().nodes)
      if (!computeGroupBox(ids)) return null
      carriedTo = carryPlane(ids, () => ({ camera, raycaster, domElement }))
      from = pointAt(clientX, clientY)
      return (
        from && beginGroupSession({ ids, levelId, nodeId, label: GROUP_MOVE_DRAG_LABEL, onEnd })
      )
    },
    follow: (session, event) => {
      const to = pointAt(event.clientX, event.clientY)
      if (to && from) session.carry([to[0] - from[0], to[1] - from[1]], to)
    },
    onClick: (event) => {
      // The canvas would take the click for one on the member under it.
      swallowNextClick(event ?? null)
      useViewer.getState().setInputDragging(true)
      setTimeout(() => useViewer.getState().setInputDragging(false), 0)
      startGroupPickUp({ grabbed: true })
    },
  })
}
