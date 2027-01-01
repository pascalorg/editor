import { expect, test } from 'bun:test'
import { deflateSync } from 'node:zlib'
import { SiteNode } from '@pascal-app/core'
import { decodePngRgbaUnpremultiplied } from './terrain-gen-overlay'

/** An 8-bit RGBA PNG of `raw` scanlines; the decoder reads no checksum. */
function png(width: number, height: number, raw: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const bytes = new Uint8Array(12 + data.length)
    new DataView(bytes.buffer).setUint32(0, data.length)
    bytes.set(new TextEncoder().encode(type), 4)
    bytes.set(data, 8)
    return bytes
  }
  const header = new Uint8Array(13)
  new DataView(header.buffer).setUint32(0, width)
  new DataView(header.buffer).setUint32(4, height)
  header.set([8, 6], 8)
  return new Uint8Array(
    Buffer.concat([
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', header),
      chunk('IDAT', new Uint8Array(deflateSync(raw))),
      chunk('IEND', new Uint8Array()),
    ]),
  )
}

test('an overlay texture keeps its colours under a zero alpha', async () => {
  const decoded = await decodePngRgbaUnpremultiplied(
    png(2, 1, new Uint8Array([0, 10, 20, 30, 0, 40, 50, 60, 255])),
  )
  expect([...decoded!.rgba]).toEqual([10, 20, 30, 0, 40, 50, 60, 255])
})

test('a texture that inflates past its stated size is dropped', async () => {
  const bomb = png(2, 1, new Uint8Array(8 * 1024 * 1024))
  expect(bomb.byteLength).toBeLessThan(64 * 1024)
  expect(await decodePngRgbaUnpremultiplied(bomb)).toBeNull()
})

test('a site takes overlay textures only from where a scene’s assets may come', () => {
  const overlay = { originX: 0, originZ: 0, spanX: 8, spanZ: 8, width: 8, height: 8 }
  const accepts = (albedoUrl: string) =>
    SiteNode.safeParse({ terrainGenOverlay: { ...overlay, albedoUrl } }).success
  expect(accepts('data:image/png;base64,AAAA')).toBe(true)
  expect(accepts('/textures/ground.png')).toBe(true)
  expect(accepts('http://169.254.169.254/latest')).toBe(false)
  expect(accepts('//elsewhere.example/ground.png')).toBe(false)
})
