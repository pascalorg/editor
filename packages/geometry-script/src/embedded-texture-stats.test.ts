import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  CanvasTexture,
  CompressedTexture,
  DataTexture,
  Group,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  Texture,
} from 'three'
import {
  collectSceneEmbeddedTextureStats,
  compileGeometryScript,
  inspectGlbEmbeddedTextures,
} from './index'

const rgba8 = (width: number, height: number) => Math.round((width * height * 4 * 4) / 3)

/** `length` bytes with the given values written at their offsets. */
function header(length: number, write: (view: DataView, bytes: Uint8Array) => void) {
  const bytes = new Uint8Array(length)
  write(new DataView(bytes.buffer), bytes)
  return bytes
}
const text = (value: string) => new TextEncoder().encode(value)

const png = (width: number, height: number, length = 64) =>
  header(length, (view, bytes) => {
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
    bytes.set(text('IHDR'), 12)
    view.setUint32(16, width)
    view.setUint32(20, height)
  })
const ktx2 = (width: number, height: number, length = 80) =>
  header(length, (view, bytes) => {
    bytes.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a])
    view.setUint32(20, width, true)
    view.setUint32(24, height, true)
  })
/** An APP0 segment, a Huffman table (C4, not a frame), then the frame. */
const jpeg = (width: number, height: number, frame = 0xc0) =>
  header(48, (view, bytes) => {
    bytes.set([0xff, 0xd8, 0xff, 0xe0, 0, 16])
    bytes.set([0xff, 0xc4, 0, 6, 9, 9, 9, 9], 20)
    bytes.set([0xff, 0xff, frame, 0, 17, 8], 28)
    view.setUint16(34, height)
    view.setUint16(36, width)
  })
const webp = (kind: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number) =>
  header(40, (view, bytes) => {
    bytes.set(text('RIFF'))
    bytes.set(text(`WEBP${kind}`), 8)
    if (kind === 'VP8 ') {
      bytes.set([0x9d, 0x01, 0x2a], 23)
      view.setUint16(26, width, true)
      view.setUint16(28, height, true)
    } else if (kind === 'VP8L') {
      bytes[20] = 0x2f
      view.setUint32(21, (width - 1) | ((height - 1) << 14), true)
    } else {
      // The 24-bit height is written first: its low bytes sit past the width's top byte.
      view.setUint32(27, height - 1, true)
      view.setUint16(24, (width - 1) & 0xffff, true)
      bytes[26] = (width - 1) >> 16
    }
  })

type Packed = { bytes: Uint8Array; mimeType?: string }
function glb(images: Packed[], change: (doc: Record<string, any>) => void = () => {}) {
  let end = 0
  const bufferViews = images.map(({ bytes }) => {
    const view = { buffer: 0, byteOffset: end, byteLength: bytes.byteLength }
    end += Math.ceil(bytes.byteLength / 4) * 4
    return view
  })
  const doc = {
    asset: { version: '2.0' },
    bufferViews,
    images: images.map(({ mimeType }, bufferView) => ({ mimeType, bufferView })),
    textures: images.map((_, source): object => ({ source })),
  }
  change(doc)
  const source = JSON.stringify(doc)
  const json = text(source.padEnd(Math.ceil(source.length / 4) * 4))
  return header(28 + json.length + end, (view, bytes) => {
    view.setUint32(0, 0x46546c67, true)
    view.setUint32(4, 2, true)
    view.setUint32(8, bytes.length, true)
    view.setUint32(12, json.length, true)
    view.setUint32(16, 0x4e4f534a, true)
    bytes.set(json, 20)
    view.setUint32(20 + json.length, end, true)
    view.setUint32(24 + json.length, 0x004e4942, true)
    for (const [i, image] of images.entries())
      bytes.set(image.bytes, 28 + json.length + bufferViews[i]!.byteOffset)
  })
}

describe('GLB images', () => {
  test('sums mixed formats, with KTX2 at one byte per pixel', () => {
    const images = [
      { bytes: png(1024, 512, 101), mimeType: 'image/png' },
      { bytes: jpeg(300, 200), mimeType: 'image/jpeg' },
      { bytes: webp('VP8X', 640, 2048), mimeType: 'image/webp' },
      { bytes: ktx2(256, 128), mimeType: 'image/ktx2' },
    ]
    expect(inspectGlbEmbeddedTextures(glb(images))).toEqual({
      count: 4,
      uncompressedCount: 3,
      totalEncodedBytes: 101 + 48 + 40 + 80,
      estimatedGpuBytes: rgba8(1024, 512) + rgba8(300, 200) + rgba8(640, 2048) + 256 * 128,
      maxWidth: 1024,
      maxHeight: 2048,
    })
  })

  test.each([
    ['PNG', png(700, 300)],
    ['baseline JPEG', jpeg(700, 300)],
    ['progressive JPEG', jpeg(700, 300, 0xc2)],
    ['lossy WebP', webp('VP8 ', 700, 300)],
    ['lossless WebP', webp('VP8L', 700, 300)],
    ['extended WebP', webp('VP8X', 700, 300)],
    ['KTX2', ktx2(700, 300)],
  ])('reads the size of a %s without its mimeType', (_, bytes) => {
    const stats = inspectGlbEmbeddedTextures(glb([{ bytes }]))
    expect(stats).toMatchObject({ count: 1, maxWidth: 700, maxHeight: 300 })
  })

  test('five 2048 px RGBA8 images cost the 106.7 MiB a GPU holds for them', () => {
    const bytes = png(2048, 2048)
    const { estimatedGpuBytes } = inspectGlbEmbeddedTextures(glb(Array(5).fill({ bytes })))
    expect(estimatedGpuBytes / 2 ** 20).toBeCloseTo(106.67, 2)
  })

  test('counts a shared image once and leaves unused and linked images out', () => {
    const file = glb([{ bytes: png(64, 32) }, { bytes: png(512, 512) }], (doc) => {
      doc.images.push({ uri: 'https://example.com/linked.png' }, { bufferView: 0 })
      doc.textures = [{ source: 0 }, { source: 0 }, { source: 2 }, { source: 3 }, {}]
    })
    expect(inspectGlbEmbeddedTextures(file)).toMatchObject({ count: 1, maxWidth: 64 })
  })

  test.each(['KHR_texture_basisu', 'EXT_texture_webp'])(
    '%s replaces its fallback image',
    (extension) => {
      const file = glb([{ bytes: png(512, 512) }, { bytes: ktx2(64, 32) }], (doc) => {
        doc.textures = [{ source: 0, extensions: { [extension]: { source: 1 } } }]
      })
      expect(inspectGlbEmbeddedTextures(file)).toMatchObject({
        count: 1,
        uncompressedCount: 0,
        estimatedGpuBytes: 64 * 32,
      })
    },
  )

  test('reads data URIs, and a GLB inside a larger buffer', () => {
    const bytes = png(90, 60)
    const file = glb([], (doc) => {
      doc.images = [{ uri: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` }]
      doc.textures = [{ source: 0 }]
    })
    const buffer = new Uint8Array(file.length + 14)
    buffer.set(file, 7)
    expect(inspectGlbEmbeddedTextures(buffer.subarray(7, 7 + file.length))).toMatchObject({
      count: 1,
      maxWidth: 90,
      totalEncodedBytes: bytes.length,
    })
  })

  test.each([
    ['unknown format', text('not an image')],
    ['truncated PNG', png(64, 64).subarray(0, 10)],
    ['truncated JPEG', jpeg(64, 64).subarray(0, 30)],
    ['truncated WebP', webp('VP8X', 64, 64).subarray(0, 20)],
  ])('counts an image of %s without inventing its size', (_, bytes) => {
    expect(inspectGlbEmbeddedTextures(glb([{ bytes }]))).toEqual({
      count: 1,
      uncompressedCount: 1,
      totalEncodedBytes: bytes.length,
      estimatedGpuBytes: 0,
      maxWidth: 0,
      maxHeight: 0,
    })
  })

  test('rejects bytes that are not a GLB', () => {
    expect(() => inspectGlbEmbeddedTextures(png(64, 64))).toThrow('Expected binary glTF 2.0')
  })
})

describe('live scenes', () => {
  const mesh = (material: MeshStandardMaterial | MeshStandardMaterial[], name = '') => {
    const made = new Mesh(new BoxGeometry(), material)
    made.name = name
    return made
  }

  test('counts each image once across meshes, slots and texture clones', () => {
    const wood = new DataTexture(new Uint8Array(64 * 32 * 4), 64, 32)
    const label = new CanvasTexture({ width: 256, height: 128 } as HTMLCanvasElement)
    const coat = new Texture({ width: 16, height: 512 } as HTMLImageElement)
    const packed = new CompressedTexture([], 1024, 256)
    const root = new Group().add(
      mesh(new MeshStandardMaterial({ map: wood, bumpMap: wood.clone() })),
      mesh([new MeshStandardMaterial({ map: wood }), new MeshStandardMaterial({ map: label })]),
      mesh(new MeshPhysicalMaterial({ clearcoatMap: coat, transmissionMap: packed })),
    )
    expect(collectSceneEmbeddedTextureStats(root)).toEqual({
      count: 4,
      uncompressedCount: 3,
      estimatedGpuBytes: rgba8(64, 32) + rgba8(256, 128) + rgba8(16, 512) + 1024 * 256,
      maxWidth: 1024,
      maxHeight: 512,
    })
  })

  test('leaves out hidden meshes, helpers, surroundings and textures with no image', () => {
    const map = new DataTexture(new Uint8Array(4), 1, 1)
    const hidden = mesh(new MeshStandardMaterial({ map }))
    hidden.visible = false
    const root = new Group().add(
      hidden,
      mesh(new MeshStandardMaterial({ map }), 'collider'),
      mesh(new MeshStandardMaterial({ envMap: map, map: new Texture() })),
    )
    expect(collectSceneEmbeddedTextureStats(root).count).toBe(0)
  })
})

describe('compiled manifests', () => {
  // Bun has no canvas, which GLTFExporter draws textures on: this one encodes a PNG of its size.
  const globals = globalThis as Record<string, unknown>
  const original = { OffscreenCanvas: globals.OffscreenCanvas, ImageData: globals.ImageData }
  beforeAll(() => {
    globals.OffscreenCanvas = class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return { translate() {}, scale() {}, putImageData() {} }
      }
      async convertToBlob() {
        return new Blob([png(this.width, this.height, 70)], { type: 'image/png' })
      }
    }
    globals.ImageData = class {}
  })
  afterAll(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete globals[name]
      else globals[name] = value
    }
  })

  const script = (textured: boolean) => `
    export default function build({ THREE }) {
      const root = new THREE.Group()
      const map = new THREE.DataTexture(new Uint8Array(64 * 32 * 4), 64, 32)
      for (const id of ['a', 'b']) {
        const material = new THREE.MeshStandardMaterial({ name: 'slot_' + id })
        if (${textured}) material.map = map
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material)
        mesh.position.x = id === 'a' ? 0 : 2
        root.add(mesh)
      }
      return root
    }`

  test('report the textures the GLB holds', async () => {
    const { glb: bytes, manifest } = await compileGeometryScript({ code: script(true) })
    expect(manifest.stats?.embeddedTextures).toEqual({
      count: 1,
      uncompressedCount: 1,
      // The exporter pads the 70-byte image to a multiple of four.
      totalEncodedBytes: 72,
      estimatedGpuBytes: rgba8(64, 32),
      maxWidth: 64,
      maxHeight: 32,
    })
    expect(inspectGlbEmbeddedTextures(new Uint8Array(bytes))).toEqual(
      manifest.stats!.embeddedTextures!,
    )
  })

  test('omit the field when the GLB holds none', async () => {
    const { manifest } = await compileGeometryScript({ code: script(false) })
    expect(manifest.stats).toBeDefined()
    expect('embeddedTextures' in manifest.stats!).toBe(false)
  })
})
