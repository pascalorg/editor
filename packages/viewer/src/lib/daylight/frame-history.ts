import type { Box3, Camera, Matrix4, Plane, Texture } from 'three'

type HistoryState = {
  revision: number
  depthRevision: number
  reason: string
  depthReason?: string
  bounds?: Box3
}
const views = new WeakMap<object, HistoryState>()

/** The current AO and TRAA targets cover the whole view. Preserve damage bounds for consumers,
 * but invalidate the whole target until partial updates can prove all filter footprints safe. */
export function invalidateHistory(view: object, reason: string, bounds?: Box3) {
  const prior = views.get(view)
  // Room-table publication changes illumination only. Actual structural edits already
  // advance geometryRevision, and the draw signature tracks the resulting geometry.
  const affectsDepth = reason !== 'lighting' && reason !== 'rooms'
  views.set(view, {
    revision: (prior?.revision ?? 0) + 1,
    depthRevision: (prior?.depthRevision ?? 0) + Number(affectsDepth),
    depthReason: affectsDepth ? reason : prior?.depthReason,
    reason,
    bounds: bounds?.clone(),
  })
}

export function historyState(view: object): Readonly<HistoryState> | undefined {
  return views.get(view)
}

type AOEvents = {
  invalidations: Record<string, number>
  rejections: Record<string, number>
  primes: number
}
const aoEvents = new WeakMap<object, AOEvents>()

/** Counters are per camera and survive a scene-pass replacement. A first use isn't a reset. */
export function recordAOEvent(
  view: object,
  event: 'invalidations' | 'rejections' | 'primes',
  reason: string,
) {
  let events = aoEvents.get(view)
  if (!events) {
    events = { invalidations: {}, rejections: {}, primes: 0 }
    aoEvents.set(view, events)
  }
  if (event === 'primes') events.primes++
  else events[event][reason] = (events[event][reason] ?? 0) + 1
}

export function readAOHistory(view: object) {
  const events = aoEvents.get(view)
  const reasons = { ...events?.invalidations }
  return {
    aoInvalidations: Object.values(reasons).reduce((total, count) => total + count, 0),
    aoInvalidationReasons: reasons,
    aoRejections: { ...events?.rejections },
    aoPrimes: events?.primes ?? 0,
  }
}

/** At the pre-jitter boundary compare what the GPU can actually see, including lens shifts. */
export function projectionChanged(before: Matrix4, after: Matrix4) {
  for (let i = 0; i < 16; i++)
    if (Math.fround(before.elements[i]!) !== Math.fround(after.elements[i]!)) return true
  return false
}

/** Order-sensitive 32-bit hash. `NaN` marks state that must never compare equal. */
const HASH_SEED = 0x811c9dc5 | 0
const mixHash = (hash: number, value: number) => Math.imul(hash ^ (value | 0), 0x01000193)
const words = new Int32Array(1)
const floats = new Float32Array(words.buffer)
function mixHashFloat(hash: number, value: number) {
  floats[0] = value
  return mixHash(hash, words[0]!)
}
/** Combines a camera key with a draw signature, keeping a volatile (`NaN`) signature volatile. */
export const combineKeys = (camera: number, draws: number) =>
  Number.isNaN(draws) ? Number.NaN : mixHash(camera, draws)

type HashedObject = {
  id: number
  matrixWorld: { elements: ArrayLike<number> }
  isSkinnedMesh?: boolean
  morphTargetInfluences?: number[]
  isInstancedMesh?: boolean
  count?: number
  instanceMatrix?: { id?: number; version: number }
  _matricesTexture?: { version: number }
  _indirectTexture?: { version: number; image?: { data?: ArrayLike<number> } }
  _multiDrawCount?: number
  getGeometryIdAt?: (index: number) => number
}
type Attribute = { id?: number; version?: number; data?: { version: number } }
type HashedGeometry = {
  id: number
  index?: Attribute | null
  attributes?: Record<string, Attribute>
  drawRange?: { start: number; count: number }
}
type HashedMaterial = {
  id: number
  version: number
  side?: number
  depthWrite?: boolean
  alphaTest?: number
  opacity?: number
  displacementScale?: number
  displacementBias?: number
  normalScale?: { x: number; y: number }
  normalMap?: Texture | null
  bumpMap?: Texture | null
  bumpScale?: number
  displacementMap?: Texture | null
  alphaMap?: Texture | null
  map?: Texture | null
  positionNode?: unknown
  depthNode?: unknown
  maskNode?: unknown
  normalNode?: unknown
  alphaTestNode?: unknown
  alphaHash?: boolean
  vertexNode?: unknown
  clippingPlanes?: Plane[] | null
}

const channels = ['position', 'normal', 'tangent', 'uv', 'uv1', 'uv2', 'uv3', 'color']

function mixMap(hash: number, map?: Texture | null) {
  if (!map) return mixHash(hash, -1)
  let h = mixHash(mixHash(hash, map.id), map.version)
  h = mixHash(mixHash(mixHash(h, map.channel), map.wrapS), map.wrapT)
  for (const value of map.matrix.elements) h = mixHashFloat(h, value)
  return h
}

/** Hash of what one scene render drew; equal hashes mean an unchanged opaque depth/normal set. */
export class DrawSignature {
  private hash = HASH_SEED
  private volatile = false
  private trackNormals = true

  begin(trackNormals = true) {
    this.trackNormals = trackNormals
    this.hash = HASH_SEED
    this.volatile = false
  }

  add(
    object: HashedObject,
    geometry: HashedGeometry,
    material: HashedMaterial,
    group?: { start: number; count: number } | null,
  ) {
    // Skinned/morphed draws deform without touching any hashed field.
    if (
      object.isSkinnedMesh ||
      object.morphTargetInfluences ||
      material.positionNode ||
      material.depthNode ||
      material.maskNode ||
      (this.trackNormals && material.normalNode) ||
      material.alphaTestNode ||
      material.vertexNode
    )
      this.volatile = true
    let h = mixHash(this.hash, object.id)
    h = mixHash(h, geometry.id)
    h = mixHash(h, material.id)
    h = mixHash(h, material.version)
    h = mixHash(h, geometry.index?.version ?? -1)
    h = mixHash(h, geometry.index?.id ?? -1)
    h = mixHash(h, group?.start ?? -1)
    h = mixHash(h, group?.count ?? -1)
    for (const channel of channels) {
      const field = geometry.attributes?.[channel]
      if (!field) continue
      h = mixHash(h, field.id ?? -1)
      h = mixHash(h, field.version ?? field.data?.version ?? -1)
    }
    h = mixHash(h, material.side ?? 0)
    h = mixHash(h, Number(material.depthWrite))
    if (this.trackNormals) {
      h = mixMap(mixMap(h, material.normalMap), material.bumpMap)
      if (material.normalScale)
        h = mixHashFloat(mixHashFloat(h, material.normalScale.x), material.normalScale.y)
      if (material.bumpMap) h = mixHashFloat(h, material.bumpScale ?? 1)
    }
    h = mixMap(h, material.displacementMap)
    if (material.displacementMap)
      h = mixHashFloat(
        mixHashFloat(h, material.displacementScale ?? 1),
        material.displacementBias ?? 0,
      )
    if (material.alphaTest || material.alphaMap || material.alphaHash) {
      h = mixHashFloat(mixHashFloat(h, material.alphaTest ?? 0), material.opacity ?? 1)
      h = mixMap(mixMap(h, material.alphaMap), material.map)
    }
    if (material.clippingPlanes)
      for (const plane of material.clippingPlanes) {
        h = mixHashFloat(mixHashFloat(h, plane.normal.x), plane.normal.y)
        h = mixHashFloat(mixHashFloat(h, plane.normal.z), plane.constant)
      }
    h = mixHash(h, geometry.drawRange?.start ?? 0)
    h = mixHash(h, Number.isFinite(geometry.drawRange?.count) ? geometry.drawRange!.count : -1)
    const e = object.matrixWorld.elements
    for (let i = 0; i < 16; i++) h = mixHashFloat(h, e[i]!)
    if (object.isInstancedMesh) {
      h = mixHash(h, object.count ?? 0)
      h = mixHash(h, object.instanceMatrix?.id ?? -1)
      h = mixHash(h, object.instanceMatrix?.version ?? 0)
    }
    if (object._matricesTexture) h = mixHash(h, object._matricesTexture.version)
    // r187 regenerates this list on every sort. Only the submitted prefix and its
    // geometry assignments affect depth, never the texture's upload version or unused tail.
    const ids = object._indirectTexture?.image?.data
    if (ids) {
      const count = object._multiDrawCount ?? ids.length
      h = mixHash(h, count)
      for (let i = 0; i < count; i++) {
        const id = ids[i]!
        h = mixHash(h, id)
        if (object.getGeometryIdAt) h = mixHash(h, object.getGeometryIdAt(id))
      }
    }
    this.hash = h
  }

  end(): number {
    return this.volatile ? Number.NaN : this.hash
  }
}

export type CameraLike = Camera & {
  near?: number
  far?: number
  projectionMatrix: Matrix4
  projectionMatrixInverse: Matrix4
}

/** Ignore TRAA jitter in the perspective (8/9) or orthographic (12/13) projection. */
export function cameraKey(camera: CameraLike, width: number, height: number): number {
  let h = mixHash(HASH_SEED, width)
  h = mixHash(h, height)
  h = mixHash(h, camera.layers.mask)
  const w = camera.matrixWorld.elements
  for (let i = 0; i < 16; i++) h = mixHashFloat(h, w[i]!)
  const p = camera.projectionMatrix.elements
  const offset = p[15] === 1 ? 12 : 8
  for (let i = 0; i < 16; i++) if (i !== offset && i !== offset + 1) h = mixHashFloat(h, p[i]!)
  return h
}

const CUT_TRANSLATION_M = 5
const CUT_COS = Math.cos((25 * Math.PI) / 180)

/** A camera cut since the AO source frame: reprojected history would be mostly disoccluded. */
export function isCameraCut(source: Matrix4, current: Matrix4): boolean {
  const a = source.elements
  const b = current.elements
  const dx = a[12]! - b[12]!
  const dy = a[13]! - b[13]!
  const dz = a[14]! - b[14]!
  if (dx * dx + dy * dy + dz * dz > CUT_TRANSLATION_M * CUT_TRANSLATION_M) return true
  // Include roll as well as a change of viewing direction.
  for (let i = 4; i <= 8; i += 4) {
    const la = Math.hypot(a[i]!, a[i + 1]!, a[i + 2]!)
    const lb = Math.hypot(b[i]!, b[i + 1]!, b[i + 2]!)
    if (
      !la ||
      !lb ||
      a[i]! * b[i]! + a[i + 1]! * b[i + 1]! + a[i + 2]! * b[i + 2]! < la * lb * CUT_COS
    )
      return true
  }
  return false
}
