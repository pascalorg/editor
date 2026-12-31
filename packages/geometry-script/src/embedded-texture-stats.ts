import type { GeometryEmbeddedTextureStats } from '@pascal-app/core/schema'
import type * as THREE from 'three'
import { assetMeshes } from './auto-uv'

type Size = { width: number; height: number }
type TextureReading = Partial<Size> & { compressed: boolean; encodedBytes?: number }

const RGBA8_WITH_MIPMAPS = (4 * 4) / 3
const KTX2_BYTES_PER_PIXEL = 1

function summarize(textures: TextureReading[]): GeometryEmbeddedTextureStats {
  const stats = {
    count: textures.length,
    uncompressedCount: 0,
    estimatedGpuBytes: 0,
    maxWidth: 0,
    maxHeight: 0,
  }
  for (const { width = 0, height = 0, compressed } of textures) {
    if (!compressed) stats.uncompressedCount++
    const bytesPerPixel = compressed ? KTX2_BYTES_PER_PIXEL : RGBA8_WITH_MIPMAPS
    stats.estimatedGpuBytes += Math.round(width * height * bytesPerPixel)
    stats.maxWidth = Math.max(stats.maxWidth, width)
    stats.maxHeight = Math.max(stats.maxHeight, height)
  }
  return stats
}

/**
 * The textures on a live scene's visible meshes, helpers aside. Texture clones share one image and
 * count once. `envMap` is the surroundings, not part of the asset, and glTF does not carry it.
 * An export can hold fewer images: it packs metalness and roughness into one.
 */
export function collectSceneEmbeddedTextureStats(
  root: THREE.Object3D,
): GeometryEmbeddedTextureStats {
  const textures = new Map<unknown, TextureReading>()
  for (const mesh of assetMeshes(root)) {
    for (const material of [mesh.material].flat()) {
      for (const [slot, value] of Object.entries(material)) {
        const texture = value as THREE.Texture | null
        if (slot === 'envMap' || !texture?.isTexture) continue
        const image = texture.image as Partial<Size> | null | undefined
        if (!image) continue
        textures.set(image, {
          width: image.width,
          height: image.height,
          compressed: (texture as THREE.CompressedTexture).isCompressedTexture === true,
        })
      }
    }
  }
  return summarize([...textures.values()])
}

const GLB_MAGIC = 0x46546c67
const JSON_CHUNK = 0x4e4f534a
const BIN_CHUNK = 0x004e4942

type ImageDocument = {
  images?: { mimeType?: string; uri?: string; bufferView?: number }[]
  textures?: { source?: number; extensions?: Record<string, { source?: number } | undefined> }[]
  bufferViews?: { buffer: number; byteOffset?: number; byteLength: number }[]
}

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

function readGlb(bytes: Uint8Array) {
  const view = viewOf(bytes)
  if (
    bytes.byteLength < 20 ||
    view.getUint32(0, true) !== GLB_MAGIC ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== bytes.byteLength ||
    view.getUint32(16, true) !== JSON_CHUNK
  )
    throw new Error('Expected binary glTF 2.0')
  let doc: ImageDocument = {}
  let bin: Uint8Array = new Uint8Array()
  for (let at = 12; at + 8 <= bytes.byteLength; ) {
    const length = view.getUint32(at, true)
    const type = view.getUint32(at + 4, true)
    const chunk = bytes.subarray(at + 8, at + 8 + length)
    if (at === 12) doc = JSON.parse(new TextDecoder().decode(chunk))
    else if (type === BIN_CHUNK) {
      bin = chunk
      break
    }
    at += 8 + length
  }
  return { doc, bin }
}

const ascii = (bytes: Uint8Array, at: number, text: string) =>
  [...text].every((char, i) => bytes[at + i] === char.charCodeAt(0))

function jpegSize(bytes: Uint8Array): Size | undefined {
  const view = viewOf(bytes)
  for (let at = 2; at + 9 <= bytes.byteLength; ) {
    if (bytes[at] !== 0xff) return
    const marker = bytes[at + 1]!
    if (marker === 0xff) {
      at++
      continue
    }
    // Every start-of-frame marker, baseline to progressive; C4, C8 and CC are tables.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
    at += 2 + view.getUint16(at + 2)
  }
}

function webpSize(bytes: Uint8Array): Size | undefined {
  if (bytes.byteLength < 30) return
  const view = viewOf(bytes)
  if (ascii(bytes, 12, 'VP8X')) {
    const uint24 = (at: number) => view.getUint16(at, true) | (bytes[at + 2]! << 16)
    return { width: uint24(24) + 1, height: uint24(27) + 1 }
  }
  if (ascii(bytes, 12, 'VP8L')) {
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (ascii(bytes, 12, 'VP8 '))
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
}

/** Reads the image's own header, which holds whatever `mimeType` claims. */
function readImage(bytes: Uint8Array, mimeType?: string): TextureReading {
  const view = viewOf(bytes)
  const png = bytes[0] === 0x89 && ascii(bytes, 1, 'PNG') && bytes.byteLength >= 24
  if (png) return { width: view.getUint32(16), height: view.getUint32(20), compressed: false }
  if (bytes[0] === 0xab && ascii(bytes, 1, 'KTX 20') && bytes.byteLength >= 28)
    return { width: view.getUint32(20, true), height: view.getUint32(24, true), compressed: true }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { ...jpegSize(bytes), compressed: false }
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP'))
    return { ...webpSize(bytes), compressed: false }
  return { compressed: mimeType === 'image/ktx2' }
}

/** The image a loader draws: an extension's source replaces the texture's fallback one. */
function textureSource({ source, extensions }: NonNullable<ImageDocument['textures']>[number]) {
  return (
    extensions?.KHR_texture_basisu?.source ??
    extensions?.EXT_texture_avif?.source ??
    extensions?.EXT_texture_webp?.source ??
    source
  )
}

/**
 * The textures packed in a GLB, sized from each image's own header without decoding it. Reads any
 * GLB, compiled here or not. Images no texture uses, and images linked by URL, are not counted.
 */
export function inspectGlbEmbeddedTextures(glbBytes: Uint8Array): GeometryEmbeddedTextureStats {
  const { doc, bin } = readGlb(glbBytes)
  const images = new Map<number | string, TextureReading>()
  for (const texture of doc.textures ?? []) {
    const image = doc.images?.[textureSource(texture) ?? -1]
    if (!image) continue
    const key = image.bufferView ?? image.uri
    if (key === undefined || images.has(key)) continue
    if (typeof key === 'number') {
      const range = doc.bufferViews?.[key]
      if (!range) continue
      const start = range.byteOffset ?? 0
      const bytes =
        range.buffer === 0 ? bin.subarray(start, start + range.byteLength) : new Uint8Array()
      images.set(key, { ...readImage(bytes, image.mimeType), encodedBytes: range.byteLength })
    } else {
      const data = /^data:([^;,]*)[^,]*;base64,(.*)$/s.exec(key)
      if (!data) continue
      const bytes = Uint8Array.from(atob(data[2]!), (char) => char.charCodeAt(0))
      images.set(key, {
        ...readImage(bytes, image.mimeType ?? data[1]),
        encodedBytes: bytes.byteLength,
      })
    }
  }
  const readings = [...images.values()]
  return {
    ...summarize(readings),
    totalEncodedBytes: readings.reduce((sum, { encodedBytes = 0 }) => sum + encodedBytes, 0),
  }
}
