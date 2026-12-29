import {
  type AnyNode,
  type AnyNodeId,
  isNativeWall,
  resolveWallExteriorSide,
  sceneRegistry,
} from '@pascal-app/core'
import { Box3, Color, type Object3D, Vector3 } from 'three'
import { CompilerStandIn } from '../../engine/compiler/stand-in'
import { type NodePart, visitNodeParts } from './node-parts'
import type { RoomLamp, RoomLighting } from './rooms'
import { meshAlbedo, partsAlbedo } from './surface-albedo'
import {
  BOX_CATEGORY_PROP,
  BOX_CATEGORY_STAIR,
  BOX_CATEGORY_STRUCTURAL,
  BOX_FLAG_POOL,
  extractRawBoxes,
  RAW_BOX_STRIDE,
  type RawBoxBatch,
} from './ultra-sdf-extract'

/** Cascade 0 (Near): ~12.5 cm voxels over 12 m × 6 m × 12 m for bathroom/interior detail. */
export const CELL_NEAR = 0.125
export const GRID_NEAR = [96, 48, 96] as const
export const MAX_BOXES_NEAR = 192
export const DEADZONE_NEAR = 1.75

/** Cascade 1 (Far): 50 cm voxels over 48 m × 32 m × 48 m for atrium & exterior terrace reach. */
export const CELL_FAR = 0.5
export const GRID_FAR = [96, 64, 96] as const
export const MAX_BOXES_FAR = 224
export const DEADZONE_FAR = 5.0

/** Structural quota guarantees walls/slabs/ceilings are never starved by stairs or small props. */
export const STRUCTURAL_QUOTA_RATIO = 0.72
export const MAX_STAIR_PROPS = 16

export const MAX_LAMPS = 24
export const MAX_PORTALS = 8

type Nodes = Record<AnyNodeId, AnyNode>

export type SdfBox = {
  id: string
  center: Vector3
  extent: Vector3
  cos: number
  sin: number
  solid: boolean
  category: number
  color: Color
}

/** 8 m vertical Y-slab spatial index built once per immutable snapshot so packing runs < 0.5 ms. */
export const Y_SLAB_SIZE = 8
export type SdfSpatialIndex = Readonly<{
  boxes: readonly SdfBox[]
  slabs: ReadonlyMap<number, readonly number[]>
}>

export function buildSdfSpatialIndex(boxes: readonly SdfBox[]): SdfSpatialIndex {
  const slabs = new Map<number, number[]>()
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!
    const lo = Math.floor((b.center.y - b.extent.y) / Y_SLAB_SIZE)
    const hi = Math.floor((b.center.y + b.extent.y) / Y_SLAB_SIZE)
    for (let s = lo; s <= hi; s++) {
      let list = slabs.get(s)
      if (!list) {
        list = []
        slabs.set(s, list)
      }
      list.push(i)
    }
  }
  return { boxes, slabs }
}

export type SdfPackResult = {
  count: number
  inBounds: number
  structuralInBounds: number
  packedStructural: number
  packedProps: number
  packedStairs: number
}

export type SdfCoverageStats = {
  geometryRevision: number
  snapshotReady: boolean
  pendingBuild: boolean
  rawStripCount: number
  totalBoxes: number
  near: SdfPackResult
  far: SdfPackResult
  lampCount: number
  portalCount: number
  lastExtractMs: number
  lastPackMs: number
}

const _halfNear = new Vector3(
  GRID_NEAR[0] * CELL_NEAR * 0.5,
  GRID_NEAR[1] * CELL_NEAR * 0.5,
  GRID_NEAR[2] * CELL_NEAR * 0.5,
)
const _halfFar = new Vector3(
  GRID_FAR[0] * CELL_FAR * 0.5,
  GRID_FAR[1] * CELL_FAR * 0.5,
  GRID_FAR[2] * CELL_FAR * 0.5,
)
const _scratchDir = new Vector3()
const _scratchColor = new Color()

/**
 * Snap a cascade centre to voxel boundaries with deadzone hysteresis and view-forward bias.
 * For Cascade 1 (Far), biasing forward along the view ray keeps exterior terraces & facades
 * (e.g. camera at Y=25 m looking down at terrace Y=0–2 m) inside the 32 m vertical span.
 */
export function clipCenterCascade(
  eye: Vector3,
  cell: number,
  deadzone: number,
  previous?: Vector3,
  forward?: Vector3,
  forwardBias = 0,
  verticalBiasLimit = 0,
): Vector3 {
  const target = eye.clone()
  if (forward && forwardBias > 0) {
    _scratchDir.copy(forward)
    const len = _scratchDir.length()
    if (len > 1e-4) {
      _scratchDir.divideScalar(len)
      target.x += _scratchDir.x * forwardBias
      target.z += _scratchDir.z * forwardBias
      const dy = _scratchDir.y * forwardBias
      const clampedDy =
        verticalBiasLimit > 0 ? Math.max(-verticalBiasLimit, Math.min(verticalBiasLimit, dy)) : dy
      target.y += clampedDy
    }
  }
  if (previous && previous.distanceToSquared(target) <= deadzone * deadzone) return previous
  return target.divideScalar(cell).round().multiplyScalar(cell)
}

export function clipCenter(eye: Vector3, previous?: Vector3, forward?: Vector3): Vector3 {
  return clipCenterCascade(eye, CELL_NEAR, DEADZONE_NEAR, previous, forward, 2.0, 1.0)
}

export function clipCenterFar(
  eye: Vector3,
  previous?: Vector3,
  forward?: Vector3,
  insideRoom = false,
): Vector3 {
  // Indoors, stay centered close to the room (`10 m` forward).
  // Outdoors, anchor Cascade 1 onto the visible focal geometry along the view ray (projecting down
  // to terrace elevation ~2 m when looking down from elevated viewpoints, clamped to [14, 52] m)
  // so distant terraces/pools stay inside Cascade 1 without moving or invalidating Cascade 0.
  const target = eye.clone()
  if (forward) {
    _scratchDir.copy(forward)
    const len = _scratchDir.length()
    if (len > 1e-4) {
      _scratchDir.divideScalar(len)
      if (insideRoom) {
        target.x += _scratchDir.x * 10.0
        target.z += _scratchDir.z * 10.0
        target.y += Math.max(-6.0, Math.min(6.0, _scratchDir.y * 10.0))
      } else if (_scratchDir.y < -0.08 && eye.y > 4.0) {
        const tGround = Math.max(14.0, Math.min(54.0, (2.0 - eye.y) / _scratchDir.y))
        const focusDist = tGround * 0.84
        target.addScaledVector(_scratchDir, focusDist)
        target.y = Math.max(2.0, Math.min(eye.y - 2.0, target.y))
      } else {
        target.x += _scratchDir.x * 22.0
        target.z += _scratchDir.z * 22.0
        target.y += Math.max(-13.0, Math.min(10.0, _scratchDir.y * 28.0))
      }
    }
  }
  if (previous && previous.distanceToSquared(target) <= DEADZONE_FAR * DEADZONE_FAR) return previous
  return target.divideScalar(CELL_FAR).round().multiplyScalar(CELL_FAR)
}

function boxColor(albedo: Color | null, solid: boolean): Color {
  return (
    albedo?.multiplyScalar(0.8) ??
    (solid ? new Color(0.58, 0.55, 0.49) : new Color(0.36, 0.29, 0.22))
  )
}

function surfaceColor(object: Object3D | undefined, solid: boolean, node?: AnyNode): Color {
  const parts: NodePart[] = []
  if (object) visitNodeParts(object, (part) => parts.push(part), true)
  if (node && isNativeWall(node))
    // Each finish of a wall can be a part of its own.
    return boxColor(
      partsAlbedo(parts, -(resolveWallExteriorSide(node) ?? 0), object?.matrixWorld),
      solid,
    )
  for (const part of parts) {
    const albedo = meshAlbedo(part)
    if (albedo) return boxColor(albedo, solid)
  }
  return boxColor(null, solid)
}

/**
 * Hydrate a worker-produced RawBoxBatch into main-thread SdfBox records by resolving
 * per-nodeId material albedo once (cached by nodeId) and appending unshaped catalogue meshes.
 */
export function hydrateRawBoxes(
  batch: RawBoxBatch,
  nodes: Nodes,
  scene?: Object3D,
): { boxes: SdfBox[]; rawStripCount: number } {
  const boxes: SdfBox[] = []
  const shaped = new Set<string>()
  const colorCache = new Map<string, Color>()
  const poolColor = new Color(0.03, 0.42, 0.5)
  const { data, nodeIds, boxCount } = batch

  for (let i = 0; i < boxCount; i++) {
    const base = i * RAW_BOX_STRIDE
    const id = nodeIds[i]!
    const category = data[base + 8]!
    const flags = data[base + 9]!
    const solid = category === BOX_CATEGORY_STRUCTURAL
    shaped.add(id)

    let color: Color
    if ((flags & BOX_FLAG_POOL) !== 0) {
      color = poolColor
    } else {
      let cached = colorCache.get(id)
      if (!cached) {
        cached = surfaceColor(sceneRegistry.nodes.get(id), solid, nodes[id as AnyNodeId])
        colorCache.set(id, cached)
      }
      color = cached
    }

    boxes.push({
      id,
      center: new Vector3(data[base]!, data[base + 1]!, data[base + 2]!),
      extent: new Vector3(data[base + 4]!, data[base + 5]!, data[base + 6]!),
      cos: data[base + 3]!,
      sin: data[base + 7]!,
      solid,
      category,
      color,
    })
  }

  // Fallback for missing catalogue bodies and published scenes without document nodes.
  const bounds = new Box3()
  function partBox(part: NodePart, id: string) {
    const { geometry, matrixWorld, mesh } = part
    if (
      mesh &&
      ('isBatchedMesh' in mesh ||
        'isInstancedMesh' in mesh ||
        mesh.userData.compilerPage ||
        !mesh.layers.isEnabled(0))
    ) {
      return
    }
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    if (!geometry.boundingBox) return
    bounds.copy(geometry.boundingBox).applyMatrix4(matrixWorld)
    const extent = bounds.getSize(new Vector3()).multiplyScalar(0.5)
    if (extent.x * extent.y * extent.z < 0.001 || extent.length() > 22) return
    boxes.push({
      id,
      center: bounds.getCenter(new Vector3()),
      extent,
      cos: 1,
      sin: 0,
      solid: false,
      category: BOX_CATEGORY_PROP,
      color: boxColor(meshAlbedo(part), false),
    })
  }

  const whole = boxCount === 0 && scene
  if (whole) visitNodeParts(scene, (part) => partBox(part, part.mesh!.uuid), true)
  for (const node of Object.values(nodes)) {
    if (node.type !== 'item' || node.visible === false || shaped.has(node.id)) continue
    const object = sceneRegistry.nodes.get(node.id)
    // The walk of the scene has met every item but the compiled ones, whose frames hang nowhere.
    if (object && (!whole || object instanceof CompilerStandIn))
      visitNodeParts(object, (part) => partBox(part, node.id), true)
  }

  return { boxes, rawStripCount: batch.rawStripCount }
}

/** Synchronous convenience entry point (used by unit tests & non-Worker fallback). */
export function extractBoxes(nodes: Nodes, scene?: Object3D): SdfBox[] {
  const batch = extractRawBoxes(nodes)
  return hydrateRawBoxes(batch, nodes, scene).boxes
}

let _visitStamp = 0
let _visited = new Uint32Array(0)
const _structIdx: number[] = []
const _structScore: number[] = []
const _propIdx: number[] = []
const _propScore: number[] = []
const _stairIdx: number[] = []
const _stairScore: number[] = []
const _heapIdx = new Int32Array(256)
const _heapVal = new Float64Array(256)

// Allocation-free O(N log K) bounded max-heap to pick the K smallest scores without full Array.sort.
function topKIndices(
  indices: readonly number[],
  scores: readonly number[],
  k: number,
  out: number[],
): void {
  const n = indices.length
  if (n === 0 || k <= 0) return
  if (n <= k) {
    for (let i = 0; i < n; i++) out.push(indices[i]!)
    return
  }
  const cap = Math.min(k, _heapIdx.length)
  let size = 0
  for (let i = 0; i < n; i++) {
    const val = scores[i]!
    const idx = indices[i]!
    if (size < cap) {
      let cur = size++
      while (cur > 0) {
        const parent = (cur - 1) >> 1
        if (_heapVal[parent]! >= val) break
        _heapVal[cur] = _heapVal[parent]!
        _heapIdx[cur] = _heapIdx[parent]!
        cur = parent
      }
      _heapVal[cur] = val
      _heapIdx[cur] = idx
    } else if (val < _heapVal[0]!) {
      let cur = 0
      while (true) {
        const left = (cur << 1) + 1
        if (left >= cap) break
        const right = left + 1
        const largest = right < cap && _heapVal[right]! > _heapVal[left]! ? right : left
        if (_heapVal[largest]! <= val) break
        _heapVal[cur] = _heapVal[largest]!
        _heapIdx[cur] = _heapIdx[largest]!
        cur = largest
      }
      _heapVal[cur] = val
      _heapIdx[cur] = idx
    }
  }
  // Extract in ascending score order so GPU box table stays nearest-first.
  const base = out.length
  for (let i = size - 1; i >= 0; i--) {
    out[base + i] = _heapIdx[0]!
    const lastVal = _heapVal[i]!
    const lastIdx = _heapIdx[i]!
    let cur = 0
    while (true) {
      const left = (cur << 1) + 1
      if (left >= i) break
      const right = left + 1
      const largest = right < i && _heapVal[right]! > _heapVal[left]! ? right : left
      if (_heapVal[largest]! <= lastVal) break
      _heapVal[cur] = _heapVal[largest]!
      _heapIdx[cur] = _heapIdx[largest]!
      cur = largest
    }
    _heapVal[cur] = lastVal
    _heapIdx[cur] = lastIdx
  }
}

/**
 * Quota-aware SDF box packing with optional Y-slab spatial index (keeps main-thread pack < 0.5 ms
 * even on 28-storey / 23k-box scenes):
 * - Reserves `STRUCTURAL_QUOTA_RATIO` (72%) of slots for structural occluders (walls/floors/ceilings/columns)
 *   so stairs and dense furniture never starve architectural enclosure.
 * - Caps stair treads to `MAX_STAIR_PROPS` (16).
 */
export function packBoxesCascade(
  source: readonly SdfBox[] | SdfSpatialIndex,
  center: Vector3,
  data: Float32Array,
  maxBoxes: number,
  half: Vector3,
): SdfPackResult {
  const boxes = Array.isArray(source) ? source : (source as SdfSpatialIndex).boxes
  const slabs = Array.isArray(source) ? null : (source as SdfSpatialIndex).slabs

  _structIdx.length = 0
  _structScore.length = 0
  _propIdx.length = 0
  _propScore.length = 0
  _stairIdx.length = 0
  _stairScore.length = 0

  const cx = center.x
  const cy = center.y
  const cz = center.z
  const hx = half.x
  const hy = half.y
  const hz = half.z

  const testBox = (idx: number) => {
    const box = boxes[idx]!
    const e = box.extent
    const c = box.cos
    const s = box.sin
    const y = Math.abs(cy - box.center.y) - e.y
    if (y > hy) return
    const dx = cx - box.center.x
    const ac = Math.abs(c)
    const as = Math.abs(s)
    if (Math.abs(dx) > hx + ac * e.x + as * e.z) return
    const dz = cz - box.center.z
    if (Math.abs(dz) > hz + as * e.x + ac * e.z) return
    const x = Math.abs(c * dx + s * dz) - e.x
    const z = Math.abs(c * dz - s * dx) - e.z
    const rx = x > 0 ? x : 0
    const ry = y > 0 ? y : 0
    const rz = z > 0 ? z : 0
    const dist = Math.sqrt(rx * rx + ry * ry + rz * rz)
    if (box.solid) {
      const area = e.x * e.y + e.y * e.z + e.x * e.z
      const areaWeight = 1 / (1 + (area < 25 ? area : 25) * 0.04)
      _structIdx.push(idx)
      _structScore.push(dist * 0.68 * areaWeight)
    } else if (box.category === BOX_CATEGORY_STAIR) {
      _stairIdx.push(idx)
      _stairScore.push(dist)
    } else {
      _propIdx.push(idx)
      _propScore.push(dist)
    }
  }

  if (slabs) {
    if (_visited.length < boxes.length) _visited = new Uint32Array(boxes.length)
    _visitStamp = (_visitStamp + 1) >>> 0
    if (_visitStamp === 0) {
      _visited.fill(0)
      _visitStamp = 1
    }
    const stamp = _visitStamp
    const loSlab = Math.floor((cy - hy) / Y_SLAB_SIZE)
    const hiSlab = Math.floor((cy + hy) / Y_SLAB_SIZE)
    for (let s = loSlab; s <= hiSlab; s++) {
      const bucket: readonly number[] | undefined = slabs.get(s)
      if (!bucket) continue
      for (let i = 0; i < bucket.length; i++) {
        const idx = bucket[i]!
        if (_visited[idx] === stamp) continue
        _visited[idx] = stamp
        testBox(idx)
      }
    }
  } else {
    for (let i = 0; i < boxes.length; i++) testBox(i)
  }

  const structuralReserve = Math.floor(maxBoxes * STRUCTURAL_QUOTA_RATIO)
  const pickedStructural = Math.min(
    _structIdx.length,
    Math.max(
      structuralReserve,
      maxBoxes - _propIdx.length - Math.min(_stairIdx.length, MAX_STAIR_PROPS),
    ),
  )
  const remainingAfterStructural = maxBoxes - pickedStructural
  const pickedProps = Math.min(_propIdx.length, remainingAfterStructural)
  const pickedStairs = Math.min(
    _stairIdx.length,
    MAX_STAIR_PROPS,
    Math.max(0, remainingAfterStructural - pickedProps),
  )
  const extraStructural = Math.min(
    _structIdx.length - pickedStructural,
    Math.max(0, maxBoxes - pickedStructural - pickedProps - pickedStairs),
  )
  const finalStructural = pickedStructural + extraStructural
  const count = finalStructural + pickedProps + pickedStairs

  const selected: number[] = []
  topKIndices(_structIdx, _structScore, finalStructural, selected)
  topKIndices(_propIdx, _propScore, pickedProps, selected)
  topKIndices(_stairIdx, _stairScore, pickedStairs, selected)

  for (let outIdx = 0; outIdx < selected.length; outIdx++) {
    const box = boxes[selected[outIdx]!]!
    const { center: p, extent: e, cos, sin, color, solid } = box
    const off = outIdx * 12
    data[off] = p.x - cx
    data[off + 1] = p.y - cy
    data[off + 2] = p.z - cz
    data[off + 3] = cos
    data[off + 4] = e.x
    data[off + 5] = e.y
    data[off + 6] = e.z
    data[off + 7] = sin
    data[off + 8] = color.r
    data[off + 9] = color.g
    data[off + 10] = color.b
    data[off + 11] = solid ? 1 : 0
  }

  return {
    count,
    inBounds: _structIdx.length + _propIdx.length + _stairIdx.length,
    structuralInBounds: _structIdx.length,
    packedStructural: finalStructural,
    packedProps: pickedProps,
    packedStairs: pickedStairs,
  }
}

export function packBoxesNear(
  source: readonly SdfBox[] | SdfSpatialIndex,
  center: Vector3,
  data: Float32Array,
): SdfPackResult {
  return packBoxesCascade(source, center, data, MAX_BOXES_NEAR, _halfNear)
}

export function packBoxesFar(
  source: readonly SdfBox[] | SdfSpatialIndex,
  center: Vector3,
  data: Float32Array,
): SdfPackResult {
  return packBoxesCascade(source, center, data, MAX_BOXES_FAR, _halfFar)
}

export function packLamps(
  rooms: Pick<RoomLighting, 'rooms' | 'exteriorLamps'>,
  center: Vector3,
  data: Float32Array,
): number {
  const lamps = new Set<RoomLamp>(rooms.exteriorLamps)
  for (const room of rooms.rooms) for (const lamp of room.lamps) lamps.add(lamp)
  const active = [...lamps].filter((l) => l.on && l.intensity > 0)
  active.sort((a, b) => a.position.distanceToSquared(center) - b.position.distanceToSquared(center))
  const count = Math.min(MAX_LAMPS, active.length)
  for (let i = 0; i < count; i++) {
    const { position: p, color: c, range, intensity, spot } = active[i]!
    const d = spot?.direction
    const off = i * 12
    data[off] = p.x - center.x
    data[off + 1] = p.y - center.y
    data[off + 2] = p.z - center.z
    data[off + 3] = range > 0 ? range : 10
    data[off + 4] = c.r
    data[off + 5] = c.g
    data[off + 6] = c.b
    data[off + 7] = intensity
    data[off + 8] = d?.x ?? 0
    data[off + 9] = d?.y ?? 0
    data[off + 10] = d?.z ?? 0
    data[off + 11] = spot?.cosOuter ?? -1
  }
  return count
}

type PortalSource = Pick<RoomLighting, 'portals'> & {
  readPortalRadiance?: (index: number, out: Color) => boolean
}

/**
 * Pack nearest exterior daylight window portals (kind 0 window glass / kind 2 exterior opening)
 * for analytical MRP specular reflections (+0 CPU draw calls, +0 extra samplers).
 * Layout per portal (3 RGBA32F texels = 12 floats):
 *   [0]: center - farCentre (xyz), halfWidth (w)
 *   [1]: inwardNormal (xyz), halfHeight (w)
 *   [2]: linearRadiance (rgb), gain (w)
 */
export function packPortals(
  rooms: PortalSource,
  center: Vector3,
  data: Float32Array,
  maxDist = 36,
  radianceScale = 1,
): number {
  const maxDistSq = maxDist * maxDist
  const candidates: {
    idx: number
    distSq: number
    r: number
    g: number
    b: number
    gain: number
  }[] = []
  const portals = rooms.portals ?? []

  for (let i = 0; i < portals.length; i++) {
    const p = portals[i]!
    if (p.kind === 1) continue // Skip interior doorway portals; keep exterior daylight windows/openings.
    const gain = (p.kind === 2 ? p.gain : 1) * radianceScale
    if (gain <= 0.02 || p.width < 0.15 || p.height < 0.15) continue
    const distSq = p.center.distanceToSquared(center)
    if (distSq > maxDistSq) continue
    _scratchColor.setRGB(0, 0, 0)
    const hasRad = rooms.readPortalRadiance?.(i, _scratchColor) ?? false
    if (!hasRad) continue
    const peak = Math.max(_scratchColor.r, _scratchColor.g, _scratchColor.b)
    if (peak <= 0.01) continue
    candidates.push({
      idx: i,
      distSq,
      r: _scratchColor.r,
      g: _scratchColor.g,
      b: _scratchColor.b,
      gain,
    })
  }

  candidates.sort((a, b) => a.distSq - b.distSq)
  const count = Math.min(MAX_PORTALS, candidates.length)
  for (let i = 0; i < count; i++) {
    const item = candidates[i]!
    const p = portals[item.idx]!
    const off = i * 12
    data[off] = p.center.x - center.x
    data[off + 1] = p.center.y - center.y
    data[off + 2] = p.center.z - center.z
    data[off + 3] = p.width * 0.5
    data[off + 4] = p.normal.x
    data[off + 5] = p.normal.y
    data[off + 6] = p.normal.z
    data[off + 7] = p.height * 0.5
    data[off + 8] = item.r
    data[off + 9] = item.g
    data[off + 10] = item.b
    data[off + 11] = item.gain
  }
  return count
}
