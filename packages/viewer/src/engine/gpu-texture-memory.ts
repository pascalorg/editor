import type { Texture } from 'three'
import type { WebGPURenderer } from 'three/webgpu'

type AllocatedTexture = {
  format: string
  width: number
  height: number
  depthOrArrayLayers: number
  mipLevelCount: number
  sampleCount: number
  dimension?: string
}

/** The parts of r187's renderer that hold what was allocated. Not in @types/three. */
type RendererInternals = {
  info?: {
    memory: { textures: number; texturesSize: number; total: number }
    memoryMap?: WeakMap<object, unknown>
    _getTextureMemorySize(texture: Texture): number
  }
  backend?: {
    has?(texture: Texture): boolean
    get(texture: Texture): {
      texture?: Partial<AllocatedTexture>
      msaaTexture?: AllocatedTexture
      msaaTextures?: AllocatedTexture[]
    }
  }
  _textures?: { _tracked?: Iterable<WeakRef<Texture>> } | null
}

type Block = { width: number; height: number; bytes: number }

const PACKED_BYTES: Record<string, number> = {
  stencil8: 1,
  depth16unorm: 2,
  depth24plus: 4,
  'depth24plus-stencil8': 4,
  depth32float: 4,
  'depth32float-stencil8': 5,
  rgb9e5ufloat: 4,
  rgb10a2uint: 4,
  rgb10a2unorm: 4,
  rg11b10ufloat: 4,
}

const blocks = new Map<string, Block>()

/** The texel block of a WebGPU format: one texel, unless the format is compressed. */
function blockOf(format: string): Block {
  let block = blocks.get(format)
  if (!block) {
    const plain = /^(r|rg|rgba|bgra)(8|16|32)/.exec(format)
    const astc = /^astc-(\d+)x(\d+)/.exec(format)
    if (plain) block = { width: 1, height: 1, bytes: (plain[1]!.length * Number(plain[2])) / 8 }
    else if (astc) block = { width: Number(astc[1]), height: Number(astc[2]), bytes: 16 }
    else if (/^(bc|etc2|eac)/.test(format)) {
      const half = /^(bc1|bc4|etc2-rgb8|eac-r11)/.test(format)
      block = { width: 4, height: 4, bytes: half ? 8 : 16 }
    } else block = { width: 1, height: 1, bytes: PACKED_BYTES[format] ?? 4 }
    blocks.set(format, block)
  }
  return block
}

/** The texels of a GPU texture in bytes, without the padding a driver may add. */
export function gpuTextureBytes(texture: AllocatedTexture): number {
  const block = blockOf(texture.format)
  let count = 0
  for (let level = 0; level < texture.mipLevelCount; level++) {
    const columns = Math.ceil(Math.max(1, texture.width >> level) / block.width)
    const rows = Math.ceil(Math.max(1, texture.height >> level) / block.height)
    const layers = texture.depthOrArrayLayers
    count += columns * rows * (texture.dimension === '3d' ? Math.max(1, layers >> level) : layers)
  }
  return count * block.bytes * texture.sampleCount
}

/**
 * Corrects `renderer.info` to what the textures hold now. r187 sizes a texture once, when it is
 * first bound: an image that has not loaded yet counts as one texel for good, a compressed texture
 * as one byte, and the samples of a multisampled target not at all. The size is corrected where
 * three keeps it, so that disposing the texture takes the same amount off again.
 *
 * Visits every texture of the renderer: once per reading, not once per frame.
 */
export function reconcileTextureMemory(renderer: WebGPURenderer): void {
  const { info, backend, _textures } = renderer as unknown as RendererInternals
  if (!info?.memoryMap || !backend?.has || !_textures?._tracked) return
  let change = 0
  const seenGpu = new Set<object>()
  for (const ref of _textures._tracked) {
    const texture = ref.deref()
    // Render targets are tracked too. They have no size of their own.
    const counted = texture && info.memoryMap.get(texture)
    if (typeof counted !== 'number') continue
    const data = backend.has(texture!) ? backend.get(texture!) : undefined
    let bytes: number
    if (data?.texture?.format) {
      if (seenGpu.has(data.texture)) {
        bytes = 0
      } else {
        seenGpu.add(data.texture)
        bytes = gpuTextureBytes(data.texture as AllocatedTexture)
        if (data.msaaTexture) bytes += gpuTextureBytes(data.msaaTexture)
        for (const samples of data.msaaTextures ?? []) bytes += gpuTextureBytes(samples)
      }
    } else bytes = info._getTextureMemorySize(texture!)
    if (bytes === counted) continue
    info.memoryMap.set(texture!, bytes)
    change += bytes - counted
  }
  info.memory.texturesSize += change
  info.memory.total += change
}
