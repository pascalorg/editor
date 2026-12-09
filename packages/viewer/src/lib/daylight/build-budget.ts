import type { BatchedMesh, InstancedMesh, Mesh, Object3D } from 'three'
import type { RoomSceneInput } from './rooms'

/** Only bounded inputs may spend a frame's CPU budget on the first task. */
export function firstRoomBuildBudget(input: RoomSceneInput): 8 | 48 {
  const roots = [...input.walls, ...input.covers, ...input.openings]
  if (input.zones.length > 64 || roots.length + (input.documentWalls?.length ?? 0) > 512) return 8
  // The map samples the enclosing floor rectangle on each level, including gaps between rooms.
  const area =
    (input.bounds.max.x - input.bounds.min.x) *
    (input.bounds.max.z - input.bounds.min.z) *
    Math.max(1, input.levels.length)
  if (!Number.isFinite(area) || area < 0 || area > 1000) return 8

  // A merged baked wall can be one root with millions of vertices. Count its storage and
  // instances without copying geometry, and stop the scan as soon as it exceeds the gate.
  const visited = new Set<Object3D>()
  // Document opening getters build detailed geometry; their snapshots only use tiny bounds.
  const stack = roots
    .filter((root) => !Object.getOwnPropertyDescriptor(root, 'object')?.get)
    .map(({ object }) => object)
  let vertices = 0
  let indices = 0
  while (stack.length) {
    const object = stack.pop()!
    if (visited.has(object)) continue
    visited.add(object)
    if (visited.size > 512) return 8
    const mesh = object as Mesh
    if (mesh.isMesh && mesh.geometry) {
      const instances = (mesh as BatchedMesh).isBatchedMesh
        ? (mesh as BatchedMesh).maxInstanceCount
        : (mesh as InstancedMesh).isInstancedMesh
          ? (mesh as InstancedMesh).count
          : 1
      vertices += (mesh.geometry.getAttribute('position')?.count ?? 0) * instances
      indices += (mesh.geometry.index?.count ?? 0) * instances
      if (vertices > 100_000 || indices > 300_000) return 8
    }
    for (const child of object.children) if (child.visible) stack.push(child)
  }
  return 48
}
