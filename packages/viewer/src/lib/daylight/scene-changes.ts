import { nodeGeometryChanged, ROOM_TYPES, sceneRegistry, useScene } from '@pascal-app/core'
import type { Object3D } from 'three'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getPendingWallRebuildCount } from '../../systems/wall/wall-system'

export { roomFields } from '@pascal-app/core'

type Node = { type: string; [key: string]: unknown }
type Nodes = Readonly<Record<string, { type: string } | undefined>>
export function nodeRoomChanged(a: Node | undefined, b: Node | undefined, lamp = false): boolean {
  if (!ROOM_TYPES.has(a?.type ?? '') && !ROOM_TYPES.has(b?.type ?? '') && !lamp) return false
  return nodeGeometryChanged(a, b, lamp ? 'lamp' : 'structure')
}
export function roomInputsChanged(
  next: Nodes,
  previous: Nodes,
  lamps: ReadonlySet<string> = new Set(),
): boolean {
  for (const id of new Set([...Object.keys(next), ...Object.keys(previous)]))
    if (nodeRoomChanged(next[id] as Node, previous[id] as Node, lamps.has(id))) return true
  return false
}

export function roomGeometryBusy(): boolean {
  if (getPendingWallRebuildCount() || hasPendingRoofMerges()) return true
  const { nodes, dirtyNodes } = useScene.getState()
  for (const id of dirtyNodes) if (ROOM_TYPES.has(nodes[id]?.type ?? '')) return true
  return false
}

export function registeredRoomObjects() {
  const objects = new Map<string, Object3D>()
  for (const type of ROOM_TYPES)
    for (const id of sceneRegistry.byType[type] ?? []) {
      const object = sceneRegistry.nodes.get(id)
      if (object) objects.set(id, object)
    }
  return objects
}
