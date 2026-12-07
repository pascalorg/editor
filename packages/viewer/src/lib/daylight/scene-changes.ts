import {
  changedNodeKeys,
  nodeGeometryChanged,
  ROOM_TYPES,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { Object3D } from 'three'
import { hasPendingRoofMerges } from '../../systems/roof/roof-system'
import { getPendingWallRebuildCount } from '../../systems/wall/wall-system'
import { SCRIPTED_MODEL_FLAG } from '../scripted-opening'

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
  for (const id of changedNodeKeys(previous, next))
    if (nodeRoomChanged(next[id] as Node, previous[id] as Node, lamps.has(id))) return true
  return false
}

export function roomGeometryBusy(): boolean {
  if (getPendingWallRebuildCount() || hasPendingRoofMerges()) return true
  const { nodes, dirtyNodes } = useScene.getState()
  for (const id of dirtyNodes) {
    const node = nodes[id]
    const object = sceneRegistry.nodes.get(id)
    if (!node || !object || !ROOM_TYPES.has(node.type)) continue
    // These producers keep their dirty mark until an external artifact arrives.
    if (
      (node.type === 'door' || node.type === 'window') &&
      node.source &&
      !object.children.some(
        (child) => child.userData[SCRIPTED_MODEL_FLAG] && child.userData.itemModelSettled === true,
      )
    )
      continue
    return true
  }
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
