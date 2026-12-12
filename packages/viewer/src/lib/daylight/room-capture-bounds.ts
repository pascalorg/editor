import { intersection } from '@pascal-app/core'
import {
  Box3,
  type BufferGeometry,
  type InstancedMesh,
  type Material,
  type Mesh,
  type Object3D,
  StaticDrawUsage,
  Vector3,
} from 'three'

type Ring = [number, number][]
export type CaptureRoom = {
  bounds: Box3
  levelIndex: number
  zone: { polygon: Ring; holes?: Ring[]; group?: string }
  portals: {
    width: number
    height: number
    normal: Vector3
    center: Vector3
    gain: number
    kind: number
    neighbor: number
  }[]
  enclosed: boolean
}

export type VerticalOpening = {
  levelIndex: number
  direction: 1 | -1
  polygon: Ring
  holes?: Ring[]
}
export type CaptureTopology = {
  openings?: readonly { a: number; b: number; width: number; center: Vector3; normal: Vector3 }[]
  verticalOpenings?: readonly VerticalOpening[]
  levels?: readonly { y: number; building: number }[]
}

function overlaps(a: CaptureRoom['zone'], b: CaptureRoom['zone']) {
  return (
    intersection(
      { outer: a.polygon, holes: a.holes ?? [] },
      { outer: b.polygon, holes: b.holes ?? [] },
    ).length > 0
  )
}

// Clip the horizontal rectangle against both portal depth planes, including
// edge/plane intersections for oblique doors. The vertical interval stays intact.
function clipDoor(box: Box3, center: Vector3, outward: Vector3, depth: number) {
  const { min, max } = box
  const corners = [
    new Vector3(min.x, 0, min.z),
    new Vector3(max.x, 0, min.z),
    new Vector3(max.x, 0, max.z),
    new Vector3(min.x, 0, max.z),
  ]
  const clipped = new Box3()
  const distance = (p: Vector3) => (p.x - center.x) * outward.x + (p.z - center.z) * outward.z
  for (const [i, a] of corners.entries()) {
    const b = corners[(i + 1) % 4]!
    const da = distance(a),
      db = distance(b)
    if (da >= 0 && da <= depth) clipped.expandByPoint(a)
    for (const plane of [0, depth]) {
      if ((da < plane && db >= plane) || (db < plane && da >= plane))
        clipped.expandByPoint(a.clone().lerp(b, (plane - da) / (db - da)))
    }
  }
  clipped.min.y = min.y
  clipped.max.y = max.y
  return clipped
}

export function roomCaptureBounds(
  rooms: readonly CaptureRoom[],
  index: number,
  topology: CaptureTopology = {},
  offsets: readonly number[] = [],
) {
  const room = rooms[index]!
  const offset = offsets[room.levelIndex] ?? 0
  const bounds = room.bounds.clone()
  bounds.min.sub(new Vector3(1, 0.6 - offset, 1))
  bounds.max.add(new Vector3(1, 0.75 + offset, 1))
  const neighborBox = (neighbor: CaptureRoom, margin = 0.5) => {
    const box = neighbor.bounds.clone()
    const y = offsets[neighbor.levelIndex] ?? 0
    box.min.sub(new Vector3(margin, 0.35 - y, margin))
    box.max.add(new Vector3(margin, 0.6 + y, margin))
    return box
  }
  const includeDoor = (other: number, width: number, center: Vector3, outward: Vector3) => {
    const neighbor = rooms[other]
    if (!neighbor) return
    const box = neighborBox(neighbor, width >= 2 ? 0.5 : 0)
    const visible = width >= 2 ? box : clipDoor(box, center, outward, Math.max(6, 3 * width))
    if (!visible.isEmpty()) bounds.union(visible)
  }
  for (const p of room.portals) {
    if (p.gain <= 0.01) continue
    const outward = p.normal.clone().negate()
    if (p.kind === 1) {
      includeDoor(p.neighbor, p.width, p.center, outward)
    } else {
      const lateral = new Vector3(outward.z, 0, -outward.x).multiplyScalar(p.width / 2 + 2)
      const apron = new Box3()
      for (const depth of [0, 5]) {
        const c = p.center.clone().addScaledVector(outward, depth)
        apron.expandByPoint(c.clone().add(lateral))
        apron.expandByPoint(c.sub(lateral))
      }
      apron.min.y = room.bounds.min.y - 1 + offset
      apron.max.y = Math.max(room.bounds.max.y + 1, p.center.y + p.height / 2 + 1.5) + offset
      bounds.union(apron)
    }
  }
  for (const op of topology.openings ?? []) {
    if (op.a !== index && op.b !== index) continue
    const other = op.a === index ? op.b : op.a
    // Walkable openings to terraces are exterior portals, with the bounded apron above.
    if (rooms[other]?.enclosed)
      includeDoor(
        other,
        op.width,
        op.center,
        op.normal.clone().multiplyScalar(op.a === index ? 1 : -1),
      )
  }
  const levels = topology.levels
  for (const neighbor of rooms) {
    if (neighbor === room) continue
    if (neighbor.levelIndex === room.levelIndex) {
      if (room.zone.group && neighbor.zone.group === room.zone.group)
        bounds.union(neighborBox(neighbor))
      continue
    }
    const a = levels?.[room.levelIndex],
      b = levels?.[neighbor.levelIndex]
    if (!a || !b || a.building !== b.building || a.y === b.y) continue
    const direction = Math.sign(b.y - a.y)
    if (
      levels!.some(
        (level) =>
          level.building === a.building &&
          level.y > Math.min(a.y, b.y) &&
          level.y < Math.max(a.y, b.y),
      )
    )
      continue
    const lower = direction > 0 ? room : neighbor
    const upper = direction > 0 ? neighbor : room
    const spans = lower.bounds.max.y > upper.bounds.min.y && overlaps(lower.zone, upper.zone)
    const connected = topology.verticalOpenings?.some(
      (op) =>
        ((op.levelIndex === room.levelIndex && op.direction === direction) ||
          (op.levelIndex === neighbor.levelIndex && op.direction === -direction)) &&
        overlaps(room.zone, op) &&
        overlaps(neighbor.zone, op),
    )
    if (spans || connected) bounds.union(neighborBox(neighbor))
  }
  return bounds
}

const instanceBoundsVersions = new WeakMap<InstancedMesh, { version: number; count: number }>()

export function outsideRoomCapture(
  object: Object3D,
  geometry: BufferGeometry,
  material: Material,
  captureBounds: Box3,
  objectBounds: Box3,
): boolean {
  const mesh = object as Mesh
  if (
    !mesh.isMesh ||
    !mesh.frustumCulled ||
    mesh.morphTargetInfluences ||
    ('geometryNode' in material && material.geometryNode) ||
    ('positionNode' in material && material.positionNode) ||
    ('vertexNode' in material && material.vertexNode) ||
    ('displacementMap' in material && material.displacementMap)
  )
    return false

  const position = geometry.attributes.position
  const attr = position && ('data' in position ? position.data : position)
  const instances = mesh as InstancedMesh
  if (instances.isInstancedMesh) {
    // Three maintains aggregate local bounds separately from the base geometry.
    // Animated instances can retain stale bounds between matrix/morph uploads.
    const maintainedNodeBatch =
      mesh.userData.nodeBatch === true &&
      instances.boundingBox !== null &&
      mesh.userData.batchPositionAttr === (position ?? null) &&
      mesh.userData.batchPositionData === (attr ?? null) &&
      mesh.userData.batchPositionArray === (attr?.array ?? null) &&
      mesh.userData.batchPositionVersion === (attr?.version ?? 0) &&
      mesh.userData.batchPositionCount === (position?.count ?? 0) &&
      mesh.userData.batchPositionItemSize === (position?.itemSize ?? 0) &&
      mesh.userData.batchPositionNormalized === (position?.normalized ?? false) &&
      mesh.userData.batchPositionOffset ===
        (position && 'offset' in position ? position.offset : 0) &&
      mesh.userData.batchPositionStride ===
        (position && 'data' in position ? position.data.stride : (position?.itemSize ?? 0))
    if (
      instances.instanceMatrix.usage !== StaticDrawUsage ||
      instances.morphTexture ||
      attr?.usage !== StaticDrawUsage ||
      (mesh.userData.nodeBatch === true ? !maintainedNodeBatch : attr.version !== 0) ||
      Object.keys(geometry.morphAttributes).length
    )
      return false
    if (!maintainedNodeBatch) {
      const previous = instanceBoundsVersions.get(instances)
      const version = instances.instanceMatrix.version
      if (previous?.version !== version || previous.count !== instances.count) {
        // setMatrixAt does not invalidate either aggregate. Refit a changed static
        // batch once, including a batch uploaded before its first room capture.
        if (previous || version > 0) instances.computeBoundingBox()
        instanceBoundsVersions.set(instances, { version, count: instances.count })
      }
      if (!instances.boundingBox && !instances.boundingSphere) instances.computeBoundingSphere()
    }
    if (instances.boundingBox) objectBounds.copy(instances.boundingBox)
    else if (instances.boundingSphere && !instances.boundingSphere.isEmpty())
      instances.boundingSphere.getBoundingBox(objectBounds)
    else return false
  } else {
    if (
      'boundingSphere' in object ||
      (attr?.version !== 0 && !(mesh.userData.nodeBatch === true && geometry.boundingBox)) ||
      !geometry.boundingSphere ||
      geometry.boundingSphere.isEmpty()
    )
      return false
    if (geometry.boundingBox) objectBounds.copy(geometry.boundingBox)
    else geometry.boundingSphere.getBoundingBox(objectBounds)
  }
  objectBounds.applyMatrix4(mesh.matrixWorld)
  const { min, max } = objectBounds
  return (
    !objectBounds.isEmpty() &&
    Number.isFinite(min.x + min.y + min.z + max.x + max.y + max.z) &&
    !captureBounds.intersectsBox(objectBounds)
  )
}
