import {
  type AnyNodeId,
  type DoorNode,
  doorPositionForFacing,
  isNativeDoor,
  isNativeWall,
  useScene,
} from '@pascal-app/core'
import { doorStandsUnderWallTop } from '@pascal-app/core/building'

/**
 * R on a door: face the wall's other side; a sidelit door's centre shifts with its facing. Not
 * done when it would take a door that stood under its wall's top past it (a face-mounted rail
 * turned toward a falling top), as the panel's Flip refuses.
 */
export function flipDoor(nodeId: AnyNodeId) {
  const scene = useScene.getState()
  const door = scene.nodes[nodeId]
  if (!isNativeDoor(door)) return
  const rotation: [number, number, number] = [
    door.rotation[0],
    door.rotation[1] + Math.PI,
    door.rotation[2],
  ]
  const patch = {
    side: door.side === 'front' ? ('back' as const) : ('front' as const),
    rotation,
    position: doorPositionForFacing(door, rotation),
  }
  const wall = door.parentId ? scene.nodes[door.parentId as AnyNodeId] : undefined
  if (
    isNativeWall(wall) &&
    doorStandsUnderWallTop(wall, door, scene.nodes) &&
    !doorStandsUnderWallTop(wall, { ...door, ...patch } as DoorNode, scene.nodes)
  )
    return
  scene.updateNode(nodeId, patch)
  if (door.parentId) scene.dirtyNodes.add(door.parentId as AnyNodeId)
}
