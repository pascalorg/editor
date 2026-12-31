import type { Texture } from 'three'
import { Renderer } from 'three/webgpu'
import { isSupportedThreeRevision } from './three-internals'

/**
 * r187's WebGPU renderer keys a `GPUTexture` by `Texture`, so two placements of one image upload
 * it twice. Its WebGL renderer already keys by `Source` and counts the users (`WebGLTextures`,
 * `usedTimes`): this gives the WebGPU backend the same rule, for the textures that opt in.
 */
type UploadData = Partial<Record<'texture' | 'format' | 'textureDescriptorGPU', unknown>> & {
  initialized?: boolean
  version?: number
}
type UploadOptions = { width?: number; height?: number; depth?: number; levels?: number }
export type TextureBackend = {
  isWebGPUBackend?: boolean
  get(texture: Texture): UploadData
  createTexture(texture: Texture, options?: UploadOptions): void
  updateTexture(texture: Texture, options?: UploadOptions): void
  generateMipmaps(texture: Texture, ...rest: unknown[]): void
  destroyTexture(texture: Texture, isDefaultTexture?: boolean): void
}
type Upload = {
  data: UploadData
  users: number
  /** The image whose pixels, then whose mip levels, the GPU texture holds. */
  image?: unknown
  mipmapped?: unknown
  release: () => void
}

const shareable = new WeakSet<Texture>()
const patched = new WeakSet<object>()

/** For static images only: the GPU texture is written once per image, not once per version. */
export function shareTextureUpload<T extends Texture>(texture: T): T {
  shareable.add(texture)
  return texture
}

/**
 * What r187 reads to create and fill the texture (`WebGPUTextureUtils`: `getFormat`,
 * `createTexture`, `updateTexture`). Wrap, filters and anisotropy belong to the sampler.
 */
function uploadKey(texture: Texture, options: UploadOptions): string {
  return [
    options.width,
    options.height,
    options.depth,
    options.levels,
    texture.format,
    texture.type,
    texture.internalFormat,
    texture.normalized,
    texture.colorSpace,
    texture.flipY,
    texture.premultiplyAlpha,
    texture.generateMipmaps,
    texture.mipmaps?.length ?? 0,
  ].join('|')
}

export function shareBackendUploads(backend: TextureBackend): void {
  if (
    !isSupportedThreeRevision('shared-texture-uploads') ||
    backend.isWebGPUBackend !== true ||
    patched.has(backend)
  )
    return
  patched.add(backend)
  const { createTexture, updateTexture, generateMipmaps, destroyTexture } = backend
  const bySource = new WeakMap<Texture['source'], Map<string, Upload>>()
  const uploads = new WeakMap<Texture, Upload>()

  backend.createTexture = function (texture, options = {}) {
    if (!shareable.has(texture)) return createTexture.call(this, texture, options)
    let siblings = bySource.get(texture.source)
    if (!siblings) {
      siblings = new Map()
      bySource.set(texture.source, siblings)
    }
    const key = uploadKey(texture, options)
    let upload = siblings.get(key)
    if (upload) Object.assign(this.get(texture), upload.data)
    else {
      createTexture.call(this, texture, options)
      const { texture: gpu, format, textureDescriptorGPU, initialized } = this.get(texture)
      // An unsupported format or a refused allocation left three's own default texture here.
      if (!initialized) return
      const owners = siblings
      upload = {
        data: { texture: gpu, format, textureDescriptorGPU, initialized },
        users: 0,
        release: () => owners.delete(key),
      }
      siblings.set(key, upload)
    }
    upload.users++
    uploads.set(texture, upload)
  }

  backend.updateTexture = function (texture, options) {
    const upload = uploads.get(texture)
    if (upload && upload.image === texture.source.data) {
      this.get(texture).version = texture.version
      return
    }
    updateTexture.call(this, texture, options)
    if (upload) upload.image = texture.source.data
  }

  backend.generateMipmaps = function (texture, ...rest) {
    const upload = uploads.get(texture)
    if (upload && upload.mipmapped === upload.image) return
    generateMipmaps.call(this, texture, ...rest)
    if (upload) upload.mipmapped = upload.image
  }

  backend.destroyTexture = function (texture, isDefaultTexture) {
    const upload = uploads.get(texture)
    if (upload) {
      uploads.delete(texture)
      // Three drops the entry of a default texture and leaves its GPU texture to the other users.
      if (--upload.users > 0) return destroyTexture.call(this, texture, true)
      upload.release()
    }
    destroyTexture.call(this, texture, isDefaultTexture)
  }
}

let installed = false

/** Before the first upload of every renderer: `init` creates the backend's texture manager. */
export function installSharedTextureUploads(): void {
  if (installed) return
  installed = true
  const { init } = Renderer.prototype
  Renderer.prototype.init = async function () {
    await init.call(this)
    // Read after `init`, which may have replaced the backend by the WebGL2 fallback.
    shareBackendUploads(this.backend as unknown as TextureBackend)
    return this
  }
}
