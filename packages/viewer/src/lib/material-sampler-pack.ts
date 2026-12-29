import {
  DataTexture,
  NoColorSpace,
  RedFormat,
  RGBAFormat,
  type Texture,
  UnsignedByteType,
} from 'three'
import type { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'

export type Pack = 'ormh' | 'tier4'
export const tier4Slots = [
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
] as const

// The source swizzles match r187 MaterialNode and Pascal's RGB film/height masks.
const channels = { ormh: [0, 1, 2, 0], tier4: [0, 1, 0, 1] } as const

export function sharesPomUvs(map: Texture | null, source: Texture) {
  if (!map || map.channel !== source.channel) return false
  if (map.matrixAutoUpdate) map.updateMatrix()
  if (source.matrixAutoUpdate) source.updateMatrix()
  return map.matrix.equals(source.matrix)
}

function copyChannel(
  texture: Texture,
  channel: number,
  output: Uint8Array,
  dest: number,
  width: number,
  height: number,
) {
  const image = texture.image as { data?: unknown }
  let pixels: Uint8Array | Uint8ClampedArray
  let stride = 4
  if (image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray) {
    pixels = image.data
    if (texture.format === RedFormat) {
      stride = 1
      channel = 0
    }
    if (pixels.length !== width * height * stride) return false
  } else {
    if (typeof OffscreenCanvas === 'undefined') return false
    const canvas = new OffscreenCanvas(width, height)
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return false
      ctx.drawImage(image as CanvasImageSource, 0, 0)
      pixels = ctx.getImageData(0, 0, width, height).data
      // Drawing a translucent source through premultiplied canvas can corrupt RGB.
      for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return false
    } finally {
      canvas.width = canvas.height = 0
    }
  }
  for (let i = channel, j = dest; i < pixels.length; i += stride, j += 4) output[j] = pixels[i]!
  return true
}

function pack(kind: Pack, sources: Texture[]) {
  const first = sources[0]!
  const { width, height } = first.image as { width: number; height: number }
  if (!width || !height || width * height > 4096 * 4096) return
  for (const map of sources) {
    const image = map.image as { width: number; height: number }
    if (
      image.width !== width ||
      image.height !== height ||
      map.colorSpace !== NoColorSpace ||
      map.type !== UnsignedByteType ||
      (map.format !== RGBAFormat && map.format !== RedFormat) ||
      map.premultiplyAlpha ||
      map.mipmaps?.length ||
      map.isRenderTargetTexture ||
      map.wrapS !== first.wrapS ||
      map.wrapT !== first.wrapT ||
      map.flipY !== first.flipY ||
      map.mapping !== first.mapping ||
      map.minFilter !== first.minFilter ||
      map.magFilter !== first.magFilter ||
      map.generateMipmaps !== first.generateMipmaps ||
      map.anisotropy !== first.anisotropy
    )
      return
  }

  const bytes = new Uint8Array(width * height * 4)
  try {
    for (const [i, source] of sources.entries()) {
      if (!copyChannel(source, channels[kind][i]!, bytes, i, width, height)) return
    }
  } catch {
    // Cross-origin, closed or otherwise unreadable bitmaps use the unpacked shader.
    return
  }
  const result = new DataTexture(bytes, width, height, RGBAFormat)
  result.name = kind === 'ormh' ? 'PBR.ORMH' : 'PBR.Tier4'
  result.channel = first.channel
  result.mapping = first.mapping
  result.wrapS = first.wrapS
  result.wrapT = first.wrapT
  result.minFilter = first.minFilter
  result.magFilter = first.magFilter
  result.generateMipmaps = first.generateMipmaps
  result.anisotropy = first.anisotropy
  result.flipY = first.flipY
  result.matrixAutoUpdate = false
  result.matrix.copy(first.matrix)
  result.needsUpdate = true
  return result
}

type Entry = {
  sources: Texture[]
  versions: number[]
  texture?: DataTexture
  release: () => void
}

const packs = new WeakMap<object, Partial<Record<Pack, Entry>>>()

export function packedTexture(material: object | null | undefined, kind: Pack) {
  return material && packs.get(material)?.[kind]?.texture
}

/** Prepare only for constrained draws. Export, clones and other renderers keep the original maps. */
export function prepareSamplerPacks(material: MeshStandardNodeMaterial, height?: Texture) {
  const physical = material as MeshPhysicalNodeMaterial
  const uv = material.map ?? material.normalMap ?? height
  const prepare = (kind: Pack, inputs: (Texture | null | undefined)[]) => {
    const previous = packs.get(material)?.[kind]
    // CompressedTexture.image is dimensions only. WebGLBackend.copyTextureToTexture
    // cannot swizzle compressed blocks into individual destination channels.
    // UV changes do not increment Texture.version, so check placement on cache hits too.
    const reference = height ? uv : inputs[0]
    if (
      !reference ||
      !inputs.every(
        (map): map is Texture =>
          !!map?.image && !('isCompressedTexture' in map) && sharesPomUvs(map, reference),
      )
    ) {
      previous?.release()
      return
    }
    if (
      previous &&
      inputs.every((map, i) => map === previous.sources[i] && map.version === previous.versions[i])
    ) {
      if (previous.texture) {
        previous.texture.channel = reference.channel
        previous.texture.matrix.copy(reference.matrix)
      }
      return previous.texture
    }
    previous?.release()
    const texture = pack(kind, inputs)
    const entries = packs.get(material) ?? {}
    const owner = new WeakRef(material)
    const release = () => {
      owner.deref()?.removeEventListener('dispose', release)
      for (const map of inputs) map.removeEventListener('dispose', release)
      delete entries[kind]
      texture?.dispose()
    }
    entries[kind] = {
      sources: inputs,
      versions: inputs.map((map) => map.version),
      texture,
      release,
    }
    packs.set(material, entries)
    material.addEventListener('dispose', release)
    for (const map of inputs) map.addEventListener('dispose', release)
    return texture
  }
  return {
    ormh: prepare('ormh', [material.aoMap, material.roughnessMap, material.metalnessMap, height]),
    tier4: prepare(
      'tier4',
      tier4Slots.map((slot) => physical[slot]),
    ),
  }
}

export function releaseSamplerPacks(material: object) {
  const entries = packs.get(material)
  entries?.ormh?.release()
  entries?.tier4?.release()
  packs.delete(material)
}
