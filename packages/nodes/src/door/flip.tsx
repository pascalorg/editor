import { type AnyNodeId, doorPositionForFacing, useScene } from '@pascal-app/core'

/** R on a door: face the wall's other side; a sidelit door's centre shifts with its facing. */
export function flipDoor(nodeId: AnyNodeId) {
  const scene = useScene.getState()
  const door = scene.nodes[nodeId]
  if (door?.type !== 'door') return
  const rotation: [number, number, number] = [
    door.rotation[0],
    door.rotation[1] + Math.PI,
    door.rotation[2],
  ]
  scene.updateNode(nodeId, {
    side: door.side === 'front' ? 'back' : 'front',
    rotation,
    position: doorPositionForFacing(door, rotation),
  })
  if (door.parentId) scene.dirtyNodes.add(door.parentId as AnyNodeId)
}
