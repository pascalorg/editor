import {
  type BatchedMesh,
  type Camera,
  DataTexture,
  RedIntegerFormat,
  UnsignedIntType,
} from 'three'

type BatchBackend = {
  isWebGPUBackend?: boolean
  get(texture: DataTexture): { texture?: object }
  updateTexture(texture: DataTexture, ...args: unknown[]): unknown
}
type BatchRenderer = { backend?: BatchBackend; _nodes?: { __pascalSharedBatch?: boolean } }
type BatchInternals = { _indirectTexture: DataTexture }

const indirectTextures = new WeakSet<DataTexture>()
const installed = new WeakSet<BatchBackend>()

/**
 * Three 0.187 dirties each batch's indirect texture on every draw. Compare at the upload
 * boundary: suppressing dirty versions earlier can prevent a full binding refresh when
 * a later camera changes the culling/sort order. All renderer bookkeeping stays intact.
 */
function guardBackend(backend: BatchBackend): void {
  if (installed.has(backend)) return
  installed.add(backend)
  const upload = backend.updateTexture
  // Key by GPU resource, not CPU texture: re-creation/context recovery must upload again.
  const uploaded = new WeakMap<object, Uint32Array>()
  backend.updateTexture = function (texture, ...args) {
    if (!indirectTextures.has(texture)) return upload.call(this, texture, ...args)
    const resource = this.get(texture).texture
    const data = texture.image.data
    if (!resource || !(data instanceof Uint32Array)) return upload.call(this, texture, ...args)
    const previous = uploaded.get(resource)
    if (previous?.length === data.length) {
      let changed = false
      for (let i = 0; i < data.length; i++) {
        if (data[i] !== previous[i]) {
          changed = true
          break
        }
      }
      if (!changed) return
    }
    const result = upload.call(this, texture, ...args)
    if (previous?.length === data.length) previous.set(data)
    else uploaded.set(resource, data.slice())
    return result
  }
}

/** Far more than the passes open at once, whose tables must stay. Some passes clone their camera. */
const MAX_TABLES = 32

/**
 * Gives each camera its own draw indices. Three keeps one table per batch and uploads it on the
 * queue at once, but a pass is submitted when it ends: a water mirror drawn inside the main view
 * replaced the table that the main view was about to read, and trees swapped places for a frame.
 */
function cameraTables(batched: BatchedMesh): (camera: Camera) => void {
  const mesh = batched as unknown as BatchInternals
  /** Least recently drawn first. */
  const tables = new Map<Camera, DataTexture>()
  const dispose = batched.dispose
  batched.dispose = function () {
    // Three disposes the table in use.
    for (const table of tables.values()) if (table !== mesh._indirectTexture) table.dispose()
    tables.clear()
    return dispose.call(this)
  }
  return (camera) => {
    const current = mesh._indirectTexture
    const { data, width, height } = current.image
    let own = tables.get(camera)
    tables.delete(camera)
    if (own && own.image.data!.length !== data!.length) {
      // The batch was resized, and three replaced only the table then in use.
      own.dispose()
      own = undefined
    }
    own ??= [...tables.values()].includes(current)
      ? new DataTexture(
          (data as Uint32Array).slice(),
          width,
          height,
          RedIntegerFormat,
          UnsignedIntType,
        )
      : current
    tables.set(camera, own)
    // Three refreshes a bind group when the version differs, whichever texture it is of.
    own.version = Math.max(own.version, current.version)
    mesh._indirectTexture = own
    if (tables.size <= MAX_TABLES) return
    const [oldest, table] = tables.entries().next().value!
    tables.delete(oldest)
    table.dispose()
  }
}

export function guardBatchUpload(batched: BatchedMesh): void {
  const beforeRender = batched.onBeforeRender
  const useTableOf = cameraTables(batched)
  batched.onBeforeRender = function (...args) {
    const { backend, _nodes: nodes } = args[0] as unknown as BatchRenderer
    if (backend?.isWebGPUBackend) {
      // Only the shared batch program reads the table of the draw; three's own bakes in the first.
      if (nodes?.__pascalSharedBatch && (batched.perObjectFrustumCulled || batched.sortObjects))
        useTableOf(args[2])
      indirectTextures.add((this as unknown as BatchInternals)._indirectTexture)
      guardBackend(backend)
    }
    beforeRender.apply(this, args)
  }
}
