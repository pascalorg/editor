import type { BatchedMesh, BufferGeometry, DataTexture, Material, Texture } from 'three'
import {
  batchColor,
  batchIndirectIndex,
  drawIndex,
  Fn,
  float,
  instanceIndex,
  int,
  ivec2,
  mat3,
  mat4,
  normalLocal,
  OnAfterObjectUpdate,
  OnObjectUpdate,
  positionLocal,
  positionPrevious,
  subBuild,
  tangentLocal,
  textureLoad,
  textureSize,
  vec3,
} from 'three/tsl'
import { DataTexture as DataTextureClass, NodeMaterial, TextureNode } from 'three/webgpu'
import {
  type ProjectionCameraLike,
  withJitterSafeFrustum,
  writeUnjitteredProjection,
} from './camera-projection'
import { SCENE_LAYER } from './layers'
import { disableTextureMatrix } from './three-internals'

/**
 * Shader builds shared by every BatchedMesh of one material and pass, or of any façade pane.
 *
 * three (r187) keys a BatchedMesh's node build on its own matrices and colours textures and
 * bakes those textures into the build as constants, so every BatchedMesh pays a full TSL build
 * per pass the first frame it draws — 20–50 ms each, seconds for the hundreds of pages a
 * 50k-element scene compiles into, all on the main thread. Its InstancedMesh path already reads
 * instance data per object; this does the same for BatchedMesh: the batch textures resolve from
 * the drawn object at build and at every draw, and the build key leaves their identities out.
 * The generated shader is unchanged, so the picture is too.
 */

type BatchInternals = BatchedMesh & {
  _matricesTexture: DataTexture
  _indirectTexture: DataTexture
  _colorsTexture: DataTexture | null
  _previousMatricesTexture: DataTexture | null
  _updateDrawParameters: (...args: unknown[]) => void
}
type Resolve = (object: BatchInternals) => Texture | null | undefined
type ResolveAny = (object: BatchInternals | undefined) => Texture | null | undefined
type Builder = {
  object: BatchInternals
  geometry: BufferGeometry
  getDrawIndex(): unknown
  needsPreviousData(): boolean
  hasGeometryAttribute(name: string): boolean
  renderer: { backend: { isWebGPUBackend?: boolean } }
}

/** A texture node whose texture is read from the object being built or drawn. */
class ObjectTextureNode extends TextureNode {
  readonly isPascalObjectTextureNode = true
  resolve: ResolveAny = () => null
  constructor(...args: ConstructorParameters<typeof TextureNode>) {
    super(...args)
    ;(this as { updateType: string }).updateType = 'object'
    // Integer texel loads: no uv transform (three's own batch passes coordinates directly).
    disableTextureMatrix(this)
  }
  override updateReference(state?: unknown): Texture {
    const texture = this.resolve((state as { object?: BatchInternals } | undefined)?.object)
    if (texture) this.value = texture
    return this.value
  }
  override update(): undefined {
    return undefined
  }
  override clone(): this {
    const node = super.clone() as this
    node.resolve = this.resolve
    disableTextureMatrix(node)
    return node
  }
}
function objectTexture(resolve: Resolve): ObjectTextureNode {
  const node = new ObjectTextureNode()
  node.resolve = (object) => (object?.isBatchedMesh ? resolve(object) : null)
  return node
}

/** three's previous-frame matrices texture (motion vectors), created on first use. */
function previousMatrices(mesh: BatchInternals): DataTexture {
  let previous = mesh._previousMatricesTexture
  if (previous === null) {
    const { image, format, type, version } = mesh._matricesTexture
    previous = new DataTextureClass(
      (image.data as Float32Array).slice(),
      image.width,
      image.height,
      format as N,
      type,
    )
    previous.version = version
    mesh._previousMatricesTexture = previous
  }
  return previous
}

/** TSL node chains are untyped here. */
type N = any
const load = textureLoad as N
const sizeOf = textureSize as N
function batchingMatrix(texture: ObjectTextureNode, id: N): N {
  const size = int(sizeOf(load(texture), 0).x).toConst()
  const j = float(id).mul(4).toInt().toConst()
  const x = j.mod(size).toConst()
  const y = j.div(size).toConst()
  return mat4(
    load(texture, ivec2(x, y)),
    load(texture, ivec2(x.add(1), y)),
    load(texture, ivec2(x.add(2), y)),
    load(texture, ivec2(x.add(3), y)),
  )
}
/** A texel by linear index (`shared` reuses the integer index, as three's colour lookup does). */
function texel(texture: ObjectTextureNode, id: N, shared = false): N {
  const size = int(sizeOf(load(texture), 0).x).toConst()
  const j = shared ? int(id).toConst() : null
  const x = (j ?? int(id)).mod(size).toConst()
  const y = (j ?? int(id)).div(size).toConst()
  return load(texture, ivec2(x, y))
}

/** three's `batch` with per-object textures. */
const sharedBatch = (Fn as N)(([batchMesh]: [BatchInternals], builder: Builder) => {
  const batchingId = builder.getDrawIndex() === null ? instanceIndex : drawIndex
  const indirectId = texel(
    objectTexture((o) => o._indirectTexture),
    int(batchingId as N),
  ).x
  batchIndirectIndex.assign(indirectId)
  const matrix = batchingMatrix(
    objectTexture((o) => o._matricesTexture),
    indirectId,
  )
  if (batchMesh._colorsTexture !== null)
    batchColor.assign(
      texel(
        objectTexture((o) => o._colorsTexture),
        indirectId,
        true,
      ),
    )
  const bm = (mat3 as N)(matrix)
  positionLocal.assign(matrix.mul(positionLocal))
  if (builder.needsPreviousData()) {
    const syncPrev = OnAfterObjectUpdate(({ object }) => {
      const mesh = object as BatchInternals
      const previous = previousMatrices(mesh)
      const current = mesh._matricesTexture
      if (previous.version !== current.version) {
        ;(previous.image.data as Float32Array).set(current.image.data as Float32Array)
        previous.version = current.version
      }
    })
    ;(syncPrev as unknown as { isPascalBatchPrevMatrices?: boolean }).isPascalBatchPrevMatrices =
      true
    const previous = batchingMatrix(objectTexture(previousMatrices), indirectId)
    positionPrevious.assign(previous.mul(positionPrevious).xyz)
  }
  const transformed = normalLocal.div(
    vec3(bm[0].dot(bm[0]), bm[1].dot(bm[1]), bm[2].dot(bm[2])) as N,
  )
  normalLocal.assign(bm.mul(transformed).xyz)
  if (builder.hasGeometryAttribute('tangent')) (tangentLocal as N).mulAssign(bm)
  const drawFormat = builder.renderer.backend.isWebGPUBackend === true ? 'merged' : 'multiDraw'
  const syncDraw = OnObjectUpdate(({ object, camera, material }) => {
    updateDrawParameters(
      object as BatchInternals,
      camera as DrawCamera,
      material as DrawMaterial,
      drawFormat,
    )
  })
  ;(syncDraw as unknown as { isPascalBatchDrawUpdate?: boolean }).isPascalBatchDrawUpdate = true
  ;(syncDraw as unknown as { pascalBatchDrawFormat?: string }).pascalBatchDrawFormat = drawFormat
}, 'void')

/** Opaque repeated geometry stays consecutive, so WebGPU emits one instanced draw per shape. */
export function sortBatchByGeometryThenDepth(list: { start: number; z: number }[]): void {
  // Most repeated batches arrive in geometry order. Skip Array.sort's scratch
  // storage only when the depth tie-break is already satisfied too.
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1]!,
      b = list[i]!
    if (a.start > b.start || (a.start === b.start && a.z > b.z)) {
      list.sort((x, y) => x.start - y.start || x.z - y.z)
      return
    }
  }
}

type DrawCamera = ProjectionCameraLike & {
  isArrayCamera?: boolean
  matrixWorld: { elements: ArrayLike<number> }
  coordinateSystem?: number
  reversedDepth?: boolean
}
type DrawMaterial = { transparent?: boolean; wireframe?: boolean }
type DrawState = BatchInternals & {
  perObjectFrustumCulled: boolean
  sortObjects: boolean
  customSort: unknown
  _visibilityChanged: boolean
  _multiDrawCount: number
  _mergedDrawCount: number
  _multiDrawBytesPerElement: number
  _multiDrawCounts: Int32Array
  _multiDrawStarts: Int32Array
  _mergedDrawCounts: Int32Array
  _mergedDrawStarts: Int32Array
  _mergedDrawInstanceCounts: Int32Array
}
/** One camera's draw list for one batched mesh, and everything three computed it from. */
type DrawEntry = {
  key: Float64Array
  multiDrawCount: number
  mergedDrawCount: number
  bytesPerElement: number
  indirect: Uint32Array
  first: Int32Array
  second: Int32Array
  third: Int32Array
}
const KEY = 16 * 3 + 12
const drawEntries = new WeakMap<object, WeakMap<object, DrawEntry>>()
const appliedEntries = new WeakMap<object, DrawEntry>()
const drawVersions = new WeakMap<object, number>()
const trackedDraws = new WeakSet<object>()
const keyScratch = new Float64Array(KEY)

function buildDrawKey(
  m: DrawState,
  camera: DrawCamera,
  material: DrawMaterial,
  drawFormat: string,
  key: Float64Array,
): boolean {
  const geometry = m.geometry
  // Instance and geometry layout changes raise `_visibilityChanged`, which three clears after
  // one pass: a version kept here outlives it for every other camera.
  const version = (drawVersions.get(m) ?? 0) + (m._visibilityChanged ? 1 : 0)
  const jittered = writeUnjitteredProjection(camera, key, 0)
  key.set(camera.matrixWorld.elements, 16)
  key.set(m.matrixWorld.elements, 32)
  key[48] = version
  key[49] = m._matricesTexture.version
  key[50] = geometry.index === null ? 1 : geometry.index.array.BYTES_PER_ELEMENT
  key[51] =
    (material.transparent ? 1 : 0) |
    (material.wireframe ? 2 : 0) |
    (m.sortObjects ? 4 : 0) |
    (m.perObjectFrustumCulled ? 8 : 0) |
    (drawFormat === 'merged' ? 16 : 0) |
    (camera.reversedDepth ? 32 : 0) |
    (m.customSort === sortBatchByGeometryThenDepth ? 64 : 0) |
    (jittered ? 128 : 0)
  key[52] = camera.coordinateSystem ?? 0
  key[53] = geometry.attributes.position?.count ?? 0
  key[54] = m._multiDrawCounts.length
  const indirect = m._indirectTexture.image.data as Uint32Array
  key[55] = indirect.length
  // Viewport dimensions determine the 1 px jitter-safe frustum pad; resizing proportionally
  // keeps the unjittered projection identical while changing how much world space 1 px spans.
  key[56] = jittered ? camera.view!.fullWidth : 0
  key[57] = jittered ? camera.view!.fullHeight : 0
  key[58] = m._matricesTexture.id
  key[59] = m._indirectTexture.id
  return jittered
}

/**
 * True when `mesh`'s resident draw buffers and indirect texture already match
 * what `updateDrawParameters` would produce for `(camera, material, drawFormat)`.
 */
export function isBatchDrawParametersCurrent(
  mesh: BatchInternals,
  camera: DrawCamera,
  material: DrawMaterial,
  drawFormat: string,
): boolean {
  const m = mesh as DrawState
  if (
    m._visibilityChanged ||
    camera.isArrayCamera ||
    (m.customSort !== null && m.customSort !== sortBatchByGeometryThenDepth)
  ) {
    return false
  }
  if (!m.perObjectFrustumCulled && !m.sortObjects) return true
  const entry = drawEntries.get(m)?.get(camera)
  if (!entry || appliedEntries.get(m) !== entry) return false
  buildDrawKey(m, camera, material, drawFormat, keyScratch)
  return sameKey(entry.key, keyScratch)
}

/**
 * three's `_updateDrawParameters` frustum-culls and depth-sorts every instance of every batched
 * mesh for every pass of every frame, then rewrites the mesh's one indirect texture: tens of
 * milliseconds a frame for the pages of a 50k-element scene, all to repeat the last result while
 * neither the camera nor the page changed. Each camera keeps the list it last got here, keyed on
 * every input three reads (unjittered camera, mesh and instance matrices, instance and geometry
 * layout, material sort mode and draw format); an unchanged key restores that list instead, and
 * skips copying or dirtying `_indirectTexture` when its content is already live on the mesh.
 */
// Standalone helper so the installed wrapper never closes over a caller's `camera`.
function trackDrawUpdates(m: DrawState): void {
  if (trackedDraws.has(m)) return
  trackedDraws.add(m)
  const update = m._updateDrawParameters
  m._updateDrawParameters = function (...args) {
    if (m._visibilityChanged) drawVersions.set(m, (drawVersions.get(m) ?? 0) + 1)
    appliedEntries.delete(m)
    update.apply(this, args)
  }
}

export function updateDrawParameters(
  mesh: BatchInternals,
  camera: DrawCamera,
  material: DrawMaterial,
  drawFormat: string,
): void {
  const m = mesh as DrawState
  const geometry = mesh.geometry
  // Non-shared shaders and bypass cameras call this same method directly. Observe them too,
  // before three clears its one-pass visibility flag.
  trackDrawUpdates(m)
  if (
    camera.isArrayCamera ||
    (m.customSort !== null && m.customSort !== sortBatchByGeometryThenDepth) ||
    (!m.perObjectFrustumCulled && !m.sortObjects)
  ) {
    m._updateDrawParameters(camera, geometry, material, drawFormat)
    return
  }
  const key = keyScratch
  const jittered = buildDrawKey(m, camera, material, drawFormat, key)
  const indirect = m._indirectTexture.image.data as Uint32Array
  let cameras = drawEntries.get(m)
  if (!cameras) {
    cameras = new WeakMap()
    drawEntries.set(m, cameras)
  }
  const entry = cameras.get(camera)
  const merged = drawFormat === 'merged'
  if (entry && sameKey(entry.key, key)) {
    if (appliedEntries.get(m) === entry && !m._visibilityChanged) return
    // Two cameras often draw the same instances in the same order: only a list that differs
    // from the resident one is worth an upload.
    let indirectChanged = false
    for (let i = 0; i < entry.multiDrawCount && !indirectChanged; i++)
      indirectChanged = indirect[i] !== entry.indirect[i]
    if (indirectChanged) {
      indirect.set(entry.indirect)
      m._indirectTexture.needsUpdate = true
    }
    if (merged) {
      m._mergedDrawStarts.set(entry.first)
      m._mergedDrawCounts.set(entry.second)
      m._mergedDrawInstanceCounts.set(entry.third)
    } else {
      m._multiDrawStarts.set(entry.first)
      m._multiDrawCounts.set(entry.second)
    }
    m._multiDrawCount = entry.multiDrawCount
    m._mergedDrawCount = entry.mergedDrawCount
    m._multiDrawBytesPerElement = entry.bytesPerElement
    m._visibilityChanged = false
    appliedEntries.set(m, entry)
    return
  }
  if (jittered) {
    withJitterSafeFrustum(camera, () =>
      m._updateDrawParameters(camera, geometry, material, drawFormat),
    )
  } else {
    m._updateDrawParameters(camera, geometry, material, drawFormat)
  }
  const draws = merged ? m._mergedDrawCount : m._multiDrawCount
  // A moving camera frequently changes only the sort order. Refill its private
  // buffers in place. Never reuse another camera's snapshot or a stale tail.
  const next: DrawEntry = entry ?? {
    key: new Float64Array(KEY),
    multiDrawCount: 0,
    mergedDrawCount: 0,
    bytesPerElement: 0,
    indirect: new Uint32Array(m._multiDrawCount),
    first: new Int32Array(draws),
    second: new Int32Array(draws),
    third: new Int32Array(merged ? draws : 0),
  }
  next.key.set(key)
  next.multiDrawCount = m._multiDrawCount
  next.mergedDrawCount = m._mergedDrawCount
  next.bytesPerElement = m._multiDrawBytesPerElement
  if (next.indirect.length !== m._multiDrawCount) next.indirect = new Uint32Array(m._multiDrawCount)
  if (next.first.length !== draws) {
    next.first = new Int32Array(draws)
    next.second = new Int32Array(draws)
  }
  if (next.third.length !== (merged ? draws : 0)) next.third = new Int32Array(merged ? draws : 0)
  for (let i = 0; i < m._multiDrawCount; i++) next.indirect[i] = indirect[i]!
  const starts = merged ? m._mergedDrawStarts : m._multiDrawStarts
  const counts = merged ? m._mergedDrawCounts : m._multiDrawCounts
  for (let i = 0; i < draws; i++) {
    next.first[i] = starts[i]!
    next.second[i] = counts[i]!
    if (merged) next.third[i] = m._mergedDrawInstanceCounts[i]!
  }
  cameras.set(camera, next)
  appliedEntries.set(m, next)
}
function sameKey(a: Float64Array, b: Float64Array): boolean {
  for (let i = 0; i < KEY; i++) if (a[i] !== b[i]) return false
  return true
}

let sharedSetupPosition: ((this: NodeMaterial, builder: Builder) => unknown) | null = null

/**
 * Whether a BatchedMesh build goes through `sharedBatch`: three's setupPosition otherwise, for
 * the inputs it orders before batching (morphs, skinning, displacement) and for material
 * classes with their own setupPosition.
 */
function sharesBuild(
  object: unknown,
  geometry: BufferGeometry | undefined,
  material: unknown,
  library?: MaterialLibrary,
) {
  const mesh = object as Partial<BatchInternals> | null
  if (!mesh?.isBatchedMesh || (mesh as { isSkinnedMesh?: boolean }).isSkinnedMesh) return false
  const morphs = geometry?.morphAttributes
  if (morphs?.position || morphs?.normal || morphs?.color) return false
  const m = material as {
    isNodeMaterial?: boolean
    type?: string
    setupPosition?: unknown
    displacementMap?: unknown
  } | null
  if (!m || sharedSetupPosition === null || m.displacementMap) return false
  // A classic material builds as the node material class three converts it to.
  const setupPosition = m.isNodeMaterial
    ? m.setupPosition
    : library?.getMaterialNodeClass(m.type ?? '')?.prototype.setupPosition
  return setupPosition === sharedSetupPosition
}

/** Installs the shared BatchedMesh vertex setup on NodeMaterial (once, process-wide). */
export function installSharedBatchSetup(): void {
  if (sharedSetupPosition) return
  const prototype = NodeMaterial.prototype as unknown as {
    setupPosition: (this: NodeMaterial, builder: Builder) => unknown
  }
  const original = prototype.setupPosition
  sharedSetupPosition = function setupPosition(this: NodeMaterial, builder: Builder) {
    if (!sharesBuild(builder.object, builder.geometry, this)) return original.call(this, builder)
    sharedBatch(builder.object)
    const positionNode = (this as { positionNode: N }).positionNode
    if (positionNode !== null) positionLocal.assign(subBuild(positionNode, 'POSITION', 'vec3'))
    return positionLocal
  }
  prototype.setupPosition = sharedSetupPosition
}

type MaterialLibrary = {
  getMaterialNodeClass(type: string): { prototype: { setupPosition?: unknown } } | null
}
type RenderObjectLike = {
  renderer?: { library?: MaterialLibrary }
  object: BatchInternals
  geometry: BufferGeometry
  material: Material
  initialCacheKey: unknown
  getCacheKey(): unknown
}
type NodeManagerLike = {
  getForRenderCacheKey(renderObject: RenderObjectLike): unknown
  __pascalSharedBatch?: boolean
}

/**
 * What stands for the material in the build key. Its own identity, which keeps custom inputs apart,
 * except for a façade pane made of values only: every curtain wall owns its panes, and a build that
 * reads the values of the material it draws serves them all.
 */
function buildIdentity(material: Material): string {
  if (material.userData.isOpeningGlass !== true) return material.uuid
  const custom = Object.values(material).some(
    (value) => typeof value === 'function' || value?.isNode === true || value?.isTexture === true,
  )
  return custom ? material.uuid : 'pascal:opening-glass'
}

/** The render object's build key with the batch textures' identities left out. */
function sharedCacheKey(renderObject: RenderObjectLike): unknown {
  const { _matricesTexture: matrices, _colorsTexture: colors } = renderObject.object
  const matricesUuid = matrices.uuid
  const colorsUuid = colors?.uuid
  matrices.uuid = 'pascal:batch-matrices'
  if (colors) colors.uuid = 'pascal:batch-colors'
  try {
    const material = renderObject.material as Material & {
      roughness?: number
      metalness?: number
      emissive?: { getHex(): number }
      emissiveIntensity?: number
    }
    // Material identity preserves custom node inputs. The remaining values distinguish
    // rebuilds of that same instance and object-dependent daylight branches three omits.
    return JSON.stringify([
      renderObject.getCacheKey(),
      buildIdentity(material),
      material.version,
      // Three's key only says whether there is a depth test. `cutByDepth` depends on which.
      material.depthFunc,
      material.roughness,
      material.metalness,
      material.emissive?.getHex(),
      material.emissiveIntensity,
      material.transparent,
      material.name,
      material.userData.isGlass,
      material.userData.daylightSky,
      material.userData.editorHighlight,
      renderObject.object.userData.slotId === 'glass',
      renderObject.object.layers.isEnabled(SCENE_LAYER),
    ])
  } finally {
    matrices.uuid = matricesUuid
    if (colors) colors.uuid = colorsUuid!
  }
}

/**
 * Lets `renderer` reuse one node build for every BatchedMesh of the same material and pass.
 * Call after the renderer initialised (its node manager exists from then on).
 */
export function shareBatchBuilds(renderer: unknown): void {
  installSharedBatchSetup()
  const nodes = (renderer as { _nodes?: NodeManagerLike } | null)?._nodes
  if (!nodes || nodes.__pascalSharedBatch || typeof nodes.getForRenderCacheKey !== 'function')
    return
  nodes.__pascalSharedBatch = true
  const original = nodes.getForRenderCacheKey.bind(nodes)
  // A render object keeps its key: three also asks for it when the object is disposed, after
  // BatchedMesh.dispose() released the textures.
  const keys = new WeakMap<RenderObjectLike, unknown>()
  nodes.getForRenderCacheKey = (renderObject) => {
    let key = keys.get(renderObject)
    if (key !== undefined) return key
    key = sharesBuild(
      renderObject.object,
      renderObject.geometry,
      renderObject.material,
      renderObject.renderer?.library,
    )
      ? sharedCacheKey(renderObject)
      : original(renderObject)
    keys.set(renderObject, key)
    return key
  }
}
