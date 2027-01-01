import { isFullDetailCaptureSessionOn, type LawnNode } from '@pascal-app/core'
import { lod0Locked } from '@pascal-app/viewer'
import {
  Box3,
  type Camera,
  Frustum,
  type Group,
  type InstancedBufferGeometry,
  type Material,
  Matrix4,
  type Mesh,
  type Object3D,
  Sphere,
  Vector3,
} from 'three'
import { LAWN_RING, setLawnBladeView } from './blade-material'
import { setLawnFlowerBudget } from './flower-material'
import { MID_ORDER, NEAR_ORDER } from './tuft-shape'

export type LawnDetailChunk = {
  key: string
  mesh: Mesh<InstancedBufferGeometry>
  count: number
  sphere: Sphere
  bounds: Box3
}
/** What a brush stroke needs to redraw single chunks of a mounted lawn. */
export type LawnLive = {
  nodeId: string
  strokes: LawnNode['strokes']
  ground: Mesh
  groundPainted: boolean
  /** Ground the strokes have redrawn chunk by chunk, taken out of `ground`, and its material. */
  groundChunks: Map<string, Mesh>
  groundMaterial: Material
  blades?: Material
  tuftWidthScale: number
}
export type LawnDetail = {
  group: Group
  chunks: LawnDetailChunk[]
  flowers?: Mesh
  headIndexEnds: Uint32Array
  live?: LawnLive
}
const details = new WeakMap<Object3D, { detail: LawnDetail; ref: WeakRef<LawnDetail> }>()
const registered = new Set<WeakRef<LawnDetail>>()
const sphereScratch = new Sphere()
const boxScratch = new Box3()
const projectionView = new Matrix4()
const frustum = new Frustum()
const eye = new Vector3()
const builds = new Map<string, WeakRef<LawnDetail>[]>()
export function registerLawnDetail(detail: LawnDetail) {
  unregisterLawnDetail(detail.group)
  const ref = new WeakRef(detail)
  details.set(detail.group, { detail, ref })
  registered.add(ref)
  if (!detail.live) return
  const kept = (builds.get(detail.live.nodeId) ?? []).filter((build) => build.deref())
  builds.set(detail.live.nodeId, [...kept, ref])
}
/** The build of a lawn that is in a scene now; exports and replaced builds are not. */
export function mountedLawnDetail(nodeId: string): LawnDetail | undefined {
  for (const build of builds.get(nodeId) ?? []) {
    const detail = build.deref()
    let root: Object3D | null | undefined = detail?.group
    while (root?.parent) root = root.parent
    if (detail && root && 'isScene' in root) return detail
  }
  return undefined
}
export function unregisterLawnDetail(group: Object3D) {
  const ref = details.get(group)?.ref
  if (ref) registered.delete(ref)
  details.delete(group)
}

export const LAWN_VIEW_LIMITS = { near: 64000, mid: 32000, flowers: 1024 } as const

type LawnView = { frustum: Frustum; eye: Vector3; rings: boolean }
type VisibleChunk = { chunk: LawnDetailChunk; distance: number; request: number }
type LawnViewCounts = { near: number; mid: number; flowers: number }

function smooth(low: number, high: number, distance: number) {
  const x = Math.min(1, Math.max(0, (distance - low) / (high - low)))
  return x * x * (3 - 2 * x)
}

function bladeFraction(distance: number) {
  const { full, mid, skirt, midDensity, skirtDensity } = LAWN_RING
  return (
    1 -
    (1 - midDensity) * smooth(full, mid, distance) -
    (midDensity - skirtDensity) * smooth(mid, skirt, distance)
  )
}

// Frustum crossings must not suddenly change the density of every other
// visible chunk. Count a short fringe outside the view against the budget,
// but never submit the offscreen geometry.
function frustumMargin(view: LawnView, sphere: Sphere) {
  let margin = Infinity
  for (const plane of view.frustum.planes) {
    margin = Math.min(margin, plane.distanceToPoint(sphere.center) + sphere.radius)
    if (margin <= -4) break
  }
  return margin
}

function allocateBlades(lawns: LawnDetail[], view: LawnView, counts: LawnViewCounts) {
  const { full, flat, end } = LAWN_RING
  const visible: VisibleChunk[] = []
  let near = 0
  let mid = 0
  for (const detail of lawns) {
    const matrix = detail.group.matrixWorld
    for (const chunk of detail.chunks) {
      chunk.mesh.visible = false
      const sphere = sphereScratch.copy(chunk.sphere).applyMatrix4(matrix)
      if (view.rings && sphere.distanceToPoint(view.eye) >= end + 4) continue
      const margin = frustumMargin(view, sphere)
      if (margin < (view.rings ? -4 : 0)) continue
      // The closest point bounds all roots, including altitude, transformed
      // parents and edge slivers of otherwise empty 8 m cells.
      const distance = view.rings
        ? boxScratch.copy(chunk.bounds).applyMatrix4(matrix).distanceToPoint(view.eye)
        : 0
      if (distance >= end + 4) continue
      const request = Math.ceil(chunk.count * bladeFraction(distance))
      const weight = request * smooth(-4, 0, margin) * (1 - smooth(end, end + 4, distance))
      // Reserve room on both sides of the mesh handoff as well.
      near += weight * (1 - smooth(flat, flat + 4, distance))
      mid += weight * smooth(full, flat, distance)
      if (margin >= 0 && distance < end) visible.push({ chunk, distance, request })
    }
  }
  const nearBudget = Math.min(1, LAWN_VIEW_LIMITS.near / Math.max(1, near))
  const midBudget = Math.min(nearBudget, LAWN_VIEW_LIMITS.mid / Math.max(1, mid))
  for (const detail of lawns) {
    const material = detail.live?.blades
    if (material) setLawnBladeView(material, view.rings, view.rings ? nearBudget : 1, midBudget)
  }
  const requested = { near: 0, mid: 0 }
  for (const { chunk, distance, request } of visible) {
    const isNear = distance < flat
    const tier = isNear ? 'near' : 'mid'
    const budget = nearBudget + (midBudget - nearBudget) * smooth(full, flat, distance)
    requested[tier] += request * budget
    const count = Math.floor(requested[tier] + 1e-8) - counts[tier]
    const { mesh } = chunk
    const geometry = mesh.geometry
    const start = isNear ? 0 : NEAR_ORDER.length
    if (start !== geometry.drawRange.start) {
      geometry.setDrawRange(start, isNear ? NEAR_ORDER.length : MID_ORDER.length)
      mesh.name = `lawn-blades-${tier}-${chunk.key}`
    }
    geometry.instanceCount = count
    mesh.visible = count > 0
    counts[tier] += count
  }
}

function allocateFlowers(lawns: LawnDetail[], view: LawnView, counts: LawnViewCounts) {
  let total = 0
  const requests = lawns.map(({ flowers, group, headIndexEnds }) => {
    if (!flowers || !headIndexEnds.length) return 0
    const { boundingSphere, boundingBox } = flowers.geometry
    if (!boundingSphere || !boundingBox) return 0
    const margin = frustumMargin(
      view,
      sphereScratch.copy(boundingSphere).applyMatrix4(group.matrixWorld),
    )
    if (margin < (view.rings ? -4 : 0)) return 0
    const distance = view.rings
      ? boxScratch.copy(boundingBox).applyMatrix4(group.matrixWorld).distanceToPoint(view.eye)
      : 0
    const request = Math.ceil(
      headIndexEnds.length * (1 - smooth(LAWN_RING.full, LAWN_RING.skirt, distance)),
    )
    total += request * smooth(-4, 0, margin)
    return margin >= 0 ? request : 0
  })
  const budget = Math.min(1, LAWN_VIEW_LIMITS.flowers / Math.max(1, total))
  let requested = 0
  lawns.forEach(({ flowers, headIndexEnds }, index) => {
    if (!flowers) return
    requested += requests[index] ?? 0
    const heads = Math.floor(requested * budget + 1e-8) - counts.flowers
    flowers.visible = heads > 0
    flowers.geometry.setDrawRange(0, headIndexEnds[heads - 1] ?? 0)
    if (!Array.isArray(flowers.material))
      setLawnFlowerBudget(flowers.material, view.rings ? budget : -1)
    counts.flowers += heads
  })
}

const previousProjection = new Matrix4()
const previousCamera = new Matrix4()
const snapshots = new WeakMap<
  LawnDetail,
  { matrix: Matrix4; strokes?: LawnLive['strokes']; heads: Uint32Array }
>()
let previousRoot: WeakRef<Object3D> | undefined
let previousHeight = -1
let previousRings = false
let previousCoordinateSystem: Camera['coordinateSystem'] | undefined
let previousReversedDepth: boolean | undefined
let previousLawns: WeakRef<LawnDetail>[] = []
let previousCounts: LawnViewCounts = { near: 0, mid: 0, flowers: 0 }

/** A single allocation pass over every lawn in the view; camera motion changes counts only. */
export function updateLawnLOD(
  root: Object3D,
  camera: Camera,
  viewportHeight = 900,
): LawnViewCounts {
  const lawns: LawnDetail[] = []
  for (const ref of registered) {
    const detail = ref.deref()
    if (!detail) {
      registered.delete(ref)
      continue
    }
    let ancestor: Object3D | null = detail.group
    while (ancestor?.visible && ancestor !== root) ancestor = ancestor.parent
    if (ancestor !== root || !root.visible) continue
    lawns.push(detail)
  }
  if (!lawns.length) return { near: 0, mid: 0, flowers: 0 }
  camera.updateWorldMatrix(true, false)
  projectionView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  const rings =
    camera.projectionMatrix.elements[15] === 0 && !lod0Locked() && !isFullDetailCaptureSessionOn()
  let changed =
    rings !== previousRings ||
    root !== previousRoot?.deref() ||
    viewportHeight !== previousHeight ||
    !previousProjection.equals(projectionView) ||
    !previousCamera.equals(camera.matrixWorld) ||
    previousCoordinateSystem !== camera.coordinateSystem ||
    previousReversedDepth !== camera.reversedDepth
  for (const detail of lawns) {
    detail.group.updateWorldMatrix(true, false)
    const previous = snapshots.get(detail)
    if (
      !previous?.matrix.equals(detail.group.matrixWorld) ||
      previous.strokes !== detail.live?.strokes ||
      previous.heads !== detail.headIndexEnds
    ) {
      snapshots.set(detail, {
        matrix: detail.group.matrixWorld.clone(),
        strokes: detail.live?.strokes,
        heads: detail.headIndexEnds,
      })
      changed = true
    }
  }
  if (
    !changed &&
    lawns.length === previousLawns.length &&
    lawns.every((detail, i) => detail === previousLawns[i]?.deref())
  )
    return previousCounts
  previousRoot = new WeakRef(root)
  previousHeight = viewportHeight
  previousRings = rings
  previousCoordinateSystem = camera.coordinateSystem
  previousReversedDepth = camera.reversedDepth
  previousProjection.copy(projectionView)
  previousCamera.copy(camera.matrixWorld)
  previousLawns = lawns.map((detail) => new WeakRef(detail))
  const view: LawnView = {
    frustum: frustum.setFromProjectionMatrix(
      projectionView,
      camera.coordinateSystem,
      camera.reversedDepth,
    ),
    eye: eye.setFromMatrixPosition(camera.matrixWorld),
    rings,
  }
  const counts = { near: 0, mid: 0, flowers: 0 }
  allocateBlades(lawns, view, counts)
  allocateFlowers(lawns, view, counts)
  previousCounts = counts
  return counts
}
