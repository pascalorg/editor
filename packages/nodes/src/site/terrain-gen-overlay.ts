/**
 * Client-side decoding of persisted `SiteNode.terrainGenOverlay` PNG/WebP data URLs into GPU
 * textures (`createTerrainGenOverlayTextures`) plus a single-draw-call `InstancedMesh` builder
 * converting `biomeSplatRgba` semantic vegetation channels into 3D ground tuft instances.
 */

import { loadAssetUrl, type SiteTerrainGenOverlay } from '@pascal-app/core'
import { useEffect, useState } from 'react'
import {
  BufferAttribute,
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  InstancedMesh,
  Matrix4,
  Quaternion,
  StaticDrawUsage,
  Vector3,
} from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import {
  createTerrainGenOverlayTextures,
  type TerrainGenOverlayDescriptor,
  type TerrainGenOverlayHandle,
} from './terrain-overlay-textures'

export interface DecodedSiteTerrainGenOverlay {
  biomeSplatBytes: Uint8Array | null
  handle: TerrainGenOverlayHandle
  height: number
  width: number
}

export interface TerrainMaskInstancesHandle {
  count: number
  drawCalls: number
  group: Group
  mesh: InstancedMesh
  dispose: () => void
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function unfilterPngScanlines(
  raw: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  const stride = width * bpp
  const out = new Uint8Array(height * stride)
  let inOff = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[inOff++]!
    const rowOff = y * stride
    const prevRowOff = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const val = raw[inOff++]!
      const a = x >= bpp ? out[rowOff + x - bpp]! : 0
      const b = y > 0 ? out[prevRowOff + x]! : 0
      const c = y > 0 && x >= bpp ? out[prevRowOff + x - bpp]! : 0
      let recon = val
      if (filter === 1) recon = val + a
      else if (filter === 2) recon = val + b
      else if (filter === 3) recon = val + ((a + b) >> 1)
      else if (filter === 4) recon = val + paethPredictor(a, b, c)
      out[rowOff + x] = recon & 0xff
    }
  }
  return out
}

/** The bytes of `body`, or null once it holds more than `limit`: a scene names what is read here. */
async function readAtMost(
  body: ReadableStream<Uint8Array> | null | undefined,
  limit: number,
): Promise<Uint8Array | null> {
  if (!body) return null
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  return bytes
}

/**
 * Decodes an 8-bit PNG directly via `DecompressionStream('deflate')` WITHOUT passing through a
 * premultiplying 2D `<canvas>`, preserving exact RGB values even when `alpha === 0` (critical for
 * linear splat/data textures such as `biomeSplatRgba` where A stores the road channel).
 */
export async function decodePngRgbaUnpremultiplied(
  pngBytes: Uint8Array,
  expectedWidth?: number,
  expectedHeight?: number,
): Promise<{ width: number; height: number; rgba: Uint8Array } | null> {
  if (
    pngBytes.length < 33 ||
    pngBytes[0] !== 0x89 ||
    pngBytes[1] !== 0x50 ||
    pngBytes[2] !== 0x4e ||
    pngBytes[3] !== 0x47 ||
    typeof DecompressionStream === 'undefined'
  ) {
    return null
  }
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength)
  let off = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idatChunks: Uint8Array[] = []
  while (off + 12 <= pngBytes.length) {
    const len = view.getUint32(off, false)
    const type = String.fromCharCode(
      pngBytes[off + 4]!,
      pngBytes[off + 5]!,
      pngBytes[off + 6]!,
      pngBytes[off + 7]!,
    )
    const dataStart = off + 8
    const dataEnd = dataStart + len
    if (dataEnd + 4 > pngBytes.length) break
    if (type === 'IHDR' && len >= 13) {
      width = view.getUint32(dataStart, false)
      height = view.getUint32(dataStart + 4, false)
      bitDepth = pngBytes[dataStart + 8]!
      colorType = pngBytes[dataStart + 9]!
      interlace = pngBytes[dataStart + 12]!
    } else if (type === 'IDAT') {
      idatChunks.push(pngBytes.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    off = dataEnd + 4
  }
  if (
    width < 1 ||
    height < 1 ||
    bitDepth !== 8 ||
    interlace !== 0 ||
    (colorType !== 6 && colorType !== 2 && colorType !== 0) ||
    idatChunks.length === 0
  ) {
    return null
  }
  if (
    (expectedWidth !== undefined && width !== expectedWidth) ||
    (expectedHeight !== undefined && height !== expectedHeight)
  ) {
    return null
  }

  const totalIdat = idatChunks.reduce((s, ch) => s + ch.byteLength, 0)
  const compressed = new Uint8Array(totalIdat)
  let pos = 0
  for (const ch of idatChunks) {
    compressed.set(ch, pos)
    pos += ch.byteLength
  }

  const decompressedStream = new Response(compressed).body?.pipeThrough(
    new DecompressionStream('deflate'),
  )
  if (!decompressedStream) return null
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1
  const size = height * (width * bpp + 1)
  const raw = await readAtMost(decompressedStream, size)
  if (raw?.byteLength !== size) return null

  const unfiltered = unfilterPngScanlines(raw, width, height, bpp)
  if (bpp === 4) {
    return { width, height, rgba: unfiltered }
  }
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    if (bpp === 3) {
      rgba[i * 4] = unfiltered[i * 3]!
      rgba[i * 4 + 1] = unfiltered[i * 3 + 1]!
      rgba[i * 4 + 2] = unfiltered[i * 3 + 2]!
      rgba[i * 4 + 3] = 255
    } else {
      const g = unfiltered[i]!
      rgba[i * 4] = g
      rgba[i * 4 + 1] = g
      rgba[i * 4 + 2] = g
      rgba[i * 4 + 3] = 255
    }
  }
  return { width, height, rgba }
}

/** What a PNG of the overlay's size may hold beside its pixels: an ICC profile, text. */
const PNG_OVERHEAD_BYTES = 4 * 1024 * 1024

async function decodeUrlToRgbaBytes(
  stored: string,
  expectedWidth: number,
  expectedHeight: number,
  signal: { cancelled: boolean },
): Promise<Uint8Array | null> {
  const url = await loadAssetUrl(stored)
  if (!url || signal.cancelled) return null
  if (typeof fetch === 'function') {
    try {
      const resp = await fetch(url)
      if (signal.cancelled) return null
      if (resp.ok) {
        const limit = expectedHeight * (expectedWidth * 4 + 1) + PNG_OVERHEAD_BYTES
        const bytes = await readAtMost(resp.body, limit)
        if (!bytes || signal.cancelled) return null
        const decoded = await decodePngRgbaUnpremultiplied(bytes, expectedWidth, expectedHeight)
        if (decoded) return decoded.rgba
      }
    } catch {
      // Fall back to DOM Image + Canvas below for non-PNG / cross-origin assets
    }
  }
  if (typeof Image === 'undefined' || typeof document === 'undefined') return null
  return new Promise((resolve, reject) => {
    const img = new Image()
    if (/^https?:\/\//i.test(url)) {
      img.crossOrigin = 'anonymous'
    }
    img.onload = () => {
      if (signal.cancelled) {
        resolve(null)
        return
      }
      try {
        const canvas = document.createElement('canvas')
        canvas.width = expectedWidth
        canvas.height = expectedHeight
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          resolve(null)
          return
        }
        ctx.drawImage(img, 0, 0, expectedWidth, expectedHeight)
        const data = ctx.getImageData(0, 0, expectedWidth, expectedHeight).data
        resolve(
          new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)),
        )
      } catch (err) {
        reject(err)
      }
    }
    img.onerror = () => {
      resolve(null)
    }
    img.src = url
  })
}

/**
 * Decodes `site.terrainGenOverlay` URLs asynchronously in the browser and exposes the GPU
 * `TerrainGenOverlayHandle` + raw `biomeSplatBytes` with clean disposal on change/unmount.
 * Returns `null` immediately when `spec` is absent (100% legacy shader path).
 */
export function useSiteTerrainGenOverlay(
  spec: SiteTerrainGenOverlay | undefined,
): DecodedSiteTerrainGenOverlay | null {
  const [state, setState] = useState<DecodedSiteTerrainGenOverlay | null>(null)

  useEffect(() => {
    if (!spec) {
      setState(null)
      return
    }
    const { albedoUrl, erosionUrl, biomeSplatUrl, fogMaskUrl } = spec
    if (!(albedoUrl || erosionUrl || biomeSplatUrl || fogMaskUrl)) {
      setState(null)
      return
    }
    if (typeof Image === 'undefined' || typeof document === 'undefined') {
      return
    }

    const signal = { cancelled: false }
    let createdHandle: TerrainGenOverlayHandle | null = null

    void (async () => {
      const [albedoRgba, erosionChannelsRgba, biomeSplatRgba, fogMaskRgba] = await Promise.all([
        albedoUrl ? decodeUrlToRgbaBytes(albedoUrl, spec.width, spec.height, signal) : null,
        erosionUrl ? decodeUrlToRgbaBytes(erosionUrl, spec.width, spec.height, signal) : null,
        biomeSplatUrl ? decodeUrlToRgbaBytes(biomeSplatUrl, spec.width, spec.height, signal) : null,
        fogMaskUrl ? decodeUrlToRgbaBytes(fogMaskUrl, spec.width, spec.height, signal) : null,
      ])
      if (signal.cancelled) return
      if (!(albedoRgba || erosionChannelsRgba || biomeSplatRgba || fogMaskRgba)) {
        setState(null)
        return
      }

      const descriptor: TerrainGenOverlayDescriptor = {
        originX: spec.originX,
        originZ: spec.originZ,
        spanX: spec.spanX,
        spanZ: spec.spanZ,
        width: spec.width,
        height: spec.height,
        albedoRgba,
        erosionChannelsRgba,
        biomeSplatRgba,
        fogMaskRgba,
        fogParams: spec.fogParams ?? null,
      }
      createdHandle = createTerrainGenOverlayTextures(descriptor, {
        albedoStrength: spec.albedoStrength,
        erosionStrength: spec.erosionStrength,
        undergrowthStrength: spec.undergrowthStrength,
        snowStrength: spec.snowStrength,
        microGrainStrength: spec.microGrainStrength,
      })
      if (signal.cancelled) {
        createdHandle.dispose()
        createdHandle = null
        return
      }
      setState((prev) => {
        prev?.handle.dispose()
        return {
          handle: createdHandle!,
          biomeSplatBytes: biomeSplatRgba,
          width: spec.width,
          height: spec.height,
        }
      })
    })().catch((err) => {
      if (!signal.cancelled) {
        console.warn('[site-terrain-gen-overlay] decode failed:', err)
        setState(null)
      }
    })

    return () => {
      signal.cancelled = true
      setState((prev) => {
        prev?.handle.dispose()
        return null
      })
    }
  }, [spec])

  return state
}

function buildCoastalTuftGeometry(): BufferGeometry {
  // 3 crossed tapered grass blades rooted at y = -0.02 -> y = 1.0 (unit height, 6 triangles total).
  const positions: number[] = []
  const normals: number[] = []
  const indices: number[] = []
  const bladeAngles = [0, (Math.PI * 1) / 3, (Math.PI * 2) / 3]
  const baseHalfW = 0.18
  const midHalfW = 0.11

  for (let b = 0; b < bladeAngles.length; b++) {
    const theta = bladeAngles[b]!
    const cos = Math.cos(theta)
    const sin = Math.sin(theta)
    const nx = -sin
    const nz = cos
    const lean = 0.14 + (b % 2) * 0.08
    const vBase = b * 5
    // Bottom left / right, mid left / right, tip
    positions.push(
      -cos * baseHalfW,
      -0.02,
      -sin * baseHalfW,
      cos * baseHalfW,
      -0.02,
      sin * baseHalfW,
      -cos * midHalfW + nx * lean * 0.4,
      0.52,
      -sin * midHalfW + nz * lean * 0.4,
      cos * midHalfW + nx * lean * 0.4,
      0.52,
      sin * midHalfW + nz * lean * 0.4,
      nx * lean,
      1.0,
      nz * lean,
    )
    for (let k = 0; k < 5; k++) {
      // Blend normal slightly upward so flat zenith light reads volume softly without harsh planes.
      normals.push(nx * 0.42, 0.91, nz * 0.42)
    }
    indices.push(
      vBase,
      vBase + 1,
      vBase + 3,
      vBase,
      vBase + 3,
      vBase + 2,
      vBase + 2,
      vBase + 3,
      vBase + 4,
    )
  }

  const geom = new BufferGeometry()
  geom.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  geom.setAttribute('normal', new BufferAttribute(new Float32Array(normals), 3))
  geom.setIndex(indices)
  geom.computeBoundingSphere()
  return geom
}

function deterministicHash(ix: number, iz: number, salt: number): number {
  let h = Math.imul(ix + 374761393, 668265263) ^ Math.imul(iz + 1274126177, 2246822519) ^ salt
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/**
 * Converts `biomeSplatRgba` (`R: undergrowth/grass, G: moss/scrub, B: snow, A: road`) into a
 * single-draw-call `InstancedMesh` of ground vegetation tufts placed on land pixels.
 * Strictly skips water (`elevation <= waterLevelM + 0.25`) and road cells (`road >= 0.2`).
 */
export function buildTerrainMaskInstances(
  biomeSplatRgba: Uint8Array,
  width: number,
  height: number,
  originX: number,
  originZ: number,
  spanX: number,
  spanZ: number,
  sampleHeight: (x: number, z: number) => number,
  options?: {
    grassColorHex?: string
    maxInstances?: number
    minDensityThreshold?: number
    scrubColorHex?: string
    stridePx?: number
    waterLevelM?: number
  },
): TerrainMaskInstancesHandle | null {
  if (width < 2 || height < 2 || biomeSplatRgba.byteLength < width * height * 4) return null
  if (!Number.isFinite(spanX) || spanX <= 1e-4 || !Number.isFinite(spanZ) || spanZ <= 1e-4) {
    return null
  }

  const maxInstances = Math.max(1, Math.min(8000, options?.maxInstances ?? 2200))
  const threshold = options?.minDensityThreshold ?? 0.36
  const stridePx = Math.max(
    1,
    options?.stridePx ?? Math.max(2, Math.floor(Math.min(width, height) / 72)),
  )
  const waterFloorM =
    typeof options?.waterLevelM === 'number' && Number.isFinite(options.waterLevelM)
      ? options.waterLevelM + 0.25
      : Number.NEGATIVE_INFINITY

  const placements: Array<{
    x: number
    y: number
    z: number
    scaleXZ: number
    scaleY: number
    yaw: number
    tintMix: number
  }> = []

  const cellW = spanX / Math.max(1, width - 1)
  const cellH = spanZ / Math.max(1, height - 1)

  for (let row = 1; row < height - 1; row += stridePx) {
    for (let col = 1; col < width - 1; col += stridePx) {
      const idx = (row * width + col) * 4
      const grass = (biomeSplatRgba[idx] ?? 0) / 255
      const scrub = (biomeSplatRgba[idx + 1] ?? 0) / 255
      const snow = (biomeSplatRgba[idx + 2] ?? 0) / 255
      const road = (biomeSplatRgba[idx + 3] ?? 0) / 255

      if (road >= 0.2 || snow >= 0.5) continue
      const density = Math.max(grass, scrub * 0.9)
      if (density < threshold) continue

      const jx = (deterministicHash(col, row, 17) - 0.5) * stridePx * cellW * 0.85
      const jz = (deterministicHash(col, row, 53) - 0.5) * stridePx * cellH * 0.85
      const prob = deterministicHash(col, row, 97)
      if (prob > density * 0.95) continue

      const x = originX + col * cellW + jx
      const z = originZ + row * cellH + jz
      const y = sampleHeight(x, z)
      if (!Number.isFinite(y) || y <= waterFloorM) continue

      const scaleXZ = 0.85 + density * 0.55 + deterministicHash(col, row, 131) * 0.35
      const scaleY = 0.65 + density * 0.5 + deterministicHash(col, row, 179) * 0.3
      const yaw = deterministicHash(col, row, 211) * Math.PI * 2
      const tintMix = Math.min(
        1,
        Math.max(0, scrub > grass ? 0.65 : deterministicHash(col, row, 241) * 0.5),
      )

      placements.push({ x, y, z, scaleXZ, scaleY, yaw, tintMix })
    }
  }

  if (placements.length === 0) return null

  // Uniform deterministic stride subsampling if placements exceed maxInstances
  const chosen =
    placements.length <= maxInstances
      ? placements
      : placements
          .filter((_, idx) => idx % Math.ceil(placements.length / maxInstances) === 0)
          .slice(0, maxInstances)

  const geometry = buildCoastalTuftGeometry()
  const material = new MeshStandardNodeMaterial({
    color: '#ffffff',
    roughness: 0.88,
    metalness: 0,
    side: DoubleSide,
  })
  material.userData.noRooms = true

  const mesh = new InstancedMesh(geometry, material, chosen.length)
  mesh.name = 'terrain-mask-vegetation-instances'
  mesh.castShadow = false
  mesh.receiveShadow = true
  mesh.instanceMatrix.setUsage(StaticDrawUsage)

  const mat = new Matrix4()
  const pos = new Vector3()
  const quat = new Quaternion()
  const scale = new Vector3()
  const up = new Vector3(0, 1, 0)
  const grassCol = new Color(options?.grassColorHex ?? '#578a3d')
  const scrubCol = new Color(options?.scrubColorHex ?? '#3f6c2c')
  const tmpCol = new Color()

  for (let i = 0; i < chosen.length; i++) {
    const p = chosen[i]!
    pos.set(p.x, p.y, p.z)
    quat.setFromAxisAngle(up, p.yaw)
    scale.set(p.scaleXZ, p.scaleY, p.scaleXZ)
    mat.compose(pos, quat, scale)
    mesh.setMatrixAt(i, mat)
    tmpCol.copy(grassCol).lerp(scrubCol, p.tintMix)
    mesh.setColorAt(i, tmpCol)
  }
  mesh.instanceMatrix.needsUpdate = true
  if (mesh.instanceColor) {
    mesh.instanceColor.setUsage(StaticDrawUsage)
    mesh.instanceColor.needsUpdate = true
  }
  mesh.computeBoundingSphere()

  const group = new Group()
  group.name = 'terrain-mask-instances-group'
  group.add(mesh)

  return {
    group,
    mesh,
    count: chosen.length,
    drawCalls: 1,
    dispose: () => {
      mesh.dispose()
      geometry.dispose()
      material.dispose()
    },
  }
}
