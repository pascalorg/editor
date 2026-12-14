import type { BatchedMesh, DataTexture } from 'three'

type BatchBackend = {
  isWebGPUBackend?: boolean
  get(texture: DataTexture): { texture?: object }
  updateTexture(texture: DataTexture, ...args: unknown[]): unknown
}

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

export function guardBatchUpload(batched: BatchedMesh): void {
  const beforeRender = batched.onBeforeRender
  batched.onBeforeRender = function (...args) {
    const backend = (args[0] as unknown as { backend?: BatchBackend }).backend
    if (backend?.isWebGPUBackend) {
      indirectTextures.add((this as unknown as { _indirectTexture: DataTexture })._indirectTexture)
      guardBackend(backend)
    }
    beforeRender.apply(this, args)
  }
}
