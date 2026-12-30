import {
  type AnyNode,
  enclosureOf,
  furnishingOf,
  getRegistryVersion,
  sceneRegistry,
} from '@pascal-app/core'
import * as THREE from 'three'
import { enclosedFloorRoom } from './enclosing-rooms'
import { declaredMaxExtent, isBelowSlabFurnishing, isStaticFurnishing } from './furnishings'
import { getLevelCullMetadata, type LevelRoom } from './level-metadata'
import { coversRectangle, type FloorPlate } from './plate-coverage'

const identityMatrix = new THREE.Matrix4()

export type FloorRegion = { bounds: THREE.Box3; parts: THREE.Box3[] }
type PackedDetail = {
  belowOnly: boolean
  floorOnly: boolean
  ids: Set<string>
  bounds: THREE.Box3
  radius: number
  regions: FloorRegion[]
  plates?: FloorPlate[]
}
const packedDetails = new WeakMap<
  THREE.Mesh,
  {
    nodes: Readonly<Record<string, AnyNode>>
    levelId: string
    kinds: number
    version: number
    buffer: THREE.BufferAttribute | null
    contents: number
    position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
    positionVersion: number
    count: number
    geometry: THREE.BufferGeometry
    detail?: PackedDetail
  }
>()

// Inspect only live placements on a batch edit. Merged pages zero removed
// slices and reserve a tail. A missing range over real triangles is unsafe.
function packedFootprints(mesh: THREE.Mesh) {
  const { index, attributes, drawRange } = mesh.geometry
  const position = attributes.position
  if (!position || drawRange.start !== 0) return
  const boxes: THREE.Box3[] = []
  if (mesh instanceof THREE.InstancedMesh) {
    const shape = new THREE.Box3().setFromBufferAttribute(position as THREE.BufferAttribute)
    const matrix = new THREE.Matrix4()
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix)
      boxes.push(shape.clone().applyMatrix4(matrix))
    }
    return boxes
  }
  const ranges = mesh.userData.templateRanges as { start: number; count: number }[] | undefined
  if (!ranges?.length) return
  const end = Math.min(index?.count ?? position.count, drawRange.count)
  const point = new THREE.Vector3()
  let cursor = 0
  for (const { start, count } of [...ranges].sort((a, b) => a.start - b.start)) {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(count) ||
      start < cursor ||
      count <= 0 ||
      start % 3 ||
      count % 3 ||
      start + count > end
    )
      return
    while (cursor < start) if (index?.getX(cursor++) !== 0) return
    const box = new THREE.Box3()
    for (; cursor < start + count; cursor++)
      box.expandByPoint(point.fromBufferAttribute(position, index?.getX(cursor) ?? cursor))
    boxes.push(box)
  }
  while (cursor < end) if (index?.getX(cursor++) !== 0) return
  return boxes
}

// A collective draw can be held only when all its occupied regions qualify.
// The shared index/instance buffers stay intact for other physical storeys.
export function packedFloorDetail(
  mesh: THREE.Mesh,
  levelId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): PackedDetail | undefined {
  const { batchVersion: version } = mesh.userData
  if (
    !mesh.userData.nodeBatch ||
    !Number.isInteger(version) ||
    mesh.userData.dynamicPart ||
    mesh.userData.pascalSwingLeaf ||
    mesh.userData.pascalFenceGateLeaf ||
    'isSkinnedMesh' in mesh ||
    mesh.morphTargetInfluences?.length
  )
    return
  // A slice restored later in this frame must not inherit a hold computed
  // from only the remaining visible occupants of a mixed page.
  if ('instanceCount' in mesh && mesh.userData.visibleSlices !== mesh.instanceCount) return
  if (mesh.parent !== sceneRegistry.nodes.get(levelId) || !mesh.matrix.equals(identityMatrix))
    return
  const instanced = mesh instanceof THREE.InstancedMesh
  const buffer = instanced ? mesh.instanceMatrix : mesh.geometry.index
  const position = mesh.geometry.attributes.position
  if (!position || mesh.geometry.drawRange.start !== 0) return
  const contents = buffer?.version ?? 0
  const positionVersion = 'data' in position ? position.data.version : position.version
  const count = instanced ? mesh.count : mesh.geometry.drawRange.count
  const kinds = getRegistryVersion()
  const old = packedDetails.get(mesh)
  if (
    old &&
    old.nodes === nodes &&
    old.kinds === kinds &&
    old.version === version &&
    old.levelId === levelId &&
    old.buffer === buffer &&
    old.contents === contents &&
    old.position === position &&
    old.positionVersion === positionVersion &&
    old.count === count &&
    old.geometry === mesh.geometry
  )
    return old.detail
  const entry = {
    nodes,
    kinds,
    version,
    buffer,
    contents,
    position,
    positionVersion,
    count,
    levelId,
    geometry: mesh.geometry,
  }
  packedDetails.set(mesh, entry)
  const ids = new Set<string>(mesh.userData.templateNodeIds)
  const box = instanced ? mesh.boundingBox : mesh.geometry.boundingBox
  if (!ids.size || !box || box.isEmpty() || !count) return
  let radius = 0
  let floorOnly = false
  let relaxed = false
  for (const id of ids) {
    const node = nodes[id]
    if (!isBelowSlabFurnishing(node, levelId, nodes, true)) return
    relaxed ||= !isStaticFurnishing(node, levelId, nodes)
    floorOnly ||= declaredMaxExtent(node) > 3.5
    radius = Math.max(radius, Math.hypot(...furnishingOf(node)!.size!) / 2)
  }
  const plates = getLevelCullMetadata(nodes).floorPlates.get(levelId)
  const bounds = box.clone()
  // Level-local matrices are baked by the store. The page itself must be
  // an identity child of the level, checked before the cache lookup.
  const byRoom = new Map<LevelRoom | undefined, FloorRegion>()
  const hasSlab = plates?.some((plate) => plate.type === 'slab')
  if (relaxed && !hasSlab) return
  for (const part of packedFootprints(mesh) ?? [bounds]) {
    const room = enclosedFloorRoom(part, levelId, nodes)
    if (!room && !hasSlab) return
    const region = byRoom.get(room)
    if (region) {
      region.bounds.union(part)
      region.parts.push(part)
    } else byRoom.set(room, { bounds: part.clone(), parts: [part] })
  }
  if (!byRoom.size) return
  const belowOnly = relaxed || byRoom.has(undefined)
  // Without a live slice count, a room tag contradicted by the measured
  // occupants cannot establish full membership for the new slab-only path.
  if (belowOnly && !('instanceCount' in mesh) && mesh.userData.roomId) {
    const tagged = nodes[mesh.userData.roomId]
    const room = tagged && enclosureOf(tagged, nodes)
    if (
      room?.part === 'room' &&
      !coversRectangle(room as LevelRoom, bounds.min.x, bounds.min.z, bounds.max.x, bounds.max.z)
    )
      return
  }
  // A slab proof must never grant the small-prop distance heuristic.
  floorOnly ||= belowOnly || byRoom.size > 1 || !enclosedFloorRoom(bounds, levelId, nodes)
  const detail = {
    belowOnly,
    ids,
    bounds,
    radius,
    regions: [...byRoom.values()],
    floorOnly,
    plates,
  }
  packedDetails.set(mesh, { ...entry, detail })
  return detail
}

/** Whether a page that was measured would be measured otherwise now. */
export function packedFloorDrifted(mesh: THREE.Mesh, nodes: Readonly<Record<string, AnyNode>>) {
  const old = packedDetails.get(mesh)
  return !old?.detail || packedFloorDetail(mesh, old.levelId, nodes) !== old.detail
}
