import type { BatchedMesh, BufferGeometry, DataTexture, Texture } from 'three'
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

/**
 * Shader builds shared by every BatchedMesh of one material and pass.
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
  resolve: ResolveAny = () => null
  constructor(...args: ConstructorParameters<typeof TextureNode>) {
    super(...args)
    ;(this as { updateType: string }).updateType = 'object'
    // Integer texel loads: no uv transform (three's own batch passes coordinates directly).
    this.updateMatrix = false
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
    node.updateMatrix = false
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
    OnAfterObjectUpdate(({ object }) => {
      const mesh = object as BatchInternals
      const previous = previousMatrices(mesh)
      const current = mesh._matricesTexture
      if (previous.version !== current.version) {
        ;(previous.image.data as Float32Array).set(current.image.data as Float32Array)
        previous.version = current.version
      }
    })
    const previous = batchingMatrix(objectTexture(previousMatrices), indirectId)
    positionPrevious.assign(previous.mul(positionPrevious).xyz)
  }
  const transformed = normalLocal.div(
    vec3(bm[0].dot(bm[0]), bm[1].dot(bm[1]), bm[2].dot(bm[2])) as N,
  )
  normalLocal.assign(bm.mul(transformed).xyz)
  if (builder.hasGeometryAttribute('tangent')) (tangentLocal as N).mulAssign(bm)
  const drawFormat = builder.renderer.backend.isWebGPUBackend === true ? 'merged' : 'multiDraw'
  OnObjectUpdate(({ object, camera, material }) => {
    ;(object as BatchInternals)._updateDrawParameters(
      camera,
      (object as BatchInternals).geometry,
      material,
      drawFormat,
    )
  })
}, 'void')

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
  material: unknown
  initialCacheKey: unknown
  getCacheKey(): unknown
}
type NodeManagerLike = {
  getForRenderCacheKey(renderObject: RenderObjectLike): unknown
  __pascalSharedBatch?: boolean
}

/** The render object's build key with the batch textures' identities left out. */
function sharedCacheKey(renderObject: RenderObjectLike): unknown {
  const { _matricesTexture: matrices, _colorsTexture: colors } = renderObject.object
  const matricesUuid = matrices.uuid
  const colorsUuid = colors?.uuid
  matrices.uuid = 'pascal:batch-matrices'
  if (colors) colors.uuid = 'pascal:batch-colors'
  try {
    return renderObject.getCacheKey()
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
