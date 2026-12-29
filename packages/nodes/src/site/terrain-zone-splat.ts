import { pointInPolygon2D, type SiteTerrainZone, type TerrainSurfaceKind } from '@pascal-app/core'
import {
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  LinearFilter,
  RGBAFormat,
  UnsignedByteType,
} from 'three'
import { TERRAIN_SURFACE_PALETTE } from './terrain-slope-material'

export interface TerrainZoneSplat {
  texture: DataTexture
  originX: number
  originZ: number
  spanX: number
  spanZ: number
}

function distToPolygonEdge2D(
  x: number,
  z: number,
  polygon: ReadonlyArray<readonly [number, number]>,
): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]!
    const b = polygon[(i + 1) % polygon.length]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const lenSq = dx * dx + dz * dz
    const t =
      lenSq > 1e-12 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq)) : 0
    const d = Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t))
    if (d < best) best = d
  }
  return best
}

/**
 * Rasterizes `site.terrainZones` into a compact linear-RGB + coverage RGBA DataTexture so
 * arbitrary gravel, sand, earth, mulch, moss or rock zones blend softly over sculpted slopes
 * directly in the WebGPU TSL terrain shader without extra meshes or z-fighting.
 */
export function buildTerrainZoneSplat(
  zones: readonly SiteTerrainZone[] | undefined,
): TerrainZoneSplat | null {
  if (!zones?.length) return null
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const z of zones) {
    const pad = (z.softnessM ?? 1) + 1
    if (z.area.kind === 'circle') {
      minX = Math.min(minX, z.area.x - z.area.radiusM - pad)
      maxX = Math.max(maxX, z.area.x + z.area.radiusM + pad)
      minZ = Math.min(minZ, z.area.z - z.area.radiusM - pad)
      maxZ = Math.max(maxZ, z.area.z + z.area.radiusM + pad)
    } else {
      for (const [px, pz] of z.area.polygon) {
        minX = Math.min(minX, px - pad)
        maxX = Math.max(maxX, px + pad)
        minZ = Math.min(minZ, pz - pad)
        maxZ = Math.max(maxZ, pz + pad)
      }
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null
  const spanX = Math.max(2, maxX - minX)
  const spanZ = Math.max(2, maxZ - minZ)
  const res = 256
  const data = new Uint8Array(res * res * 4)
  const zoneColors = zones.map(
    (zone) =>
      new Color(
        zone.color ??
          (Object.hasOwn(TERRAIN_SURFACE_PALETTE, zone.surface)
            ? TERRAIN_SURFACE_PALETTE[zone.surface as TerrainSurfaceKind]
            : TERRAIN_SURFACE_PALETTE.earth),
      ),
  )

  for (let row = 0; row < res; row++) {
    const wz = minZ + ((row + 0.5) / res) * spanZ
    for (let col = 0; col < res; col++) {
      const wx = minX + ((col + 0.5) / res) * spanX
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let zi = 0; zi < zones.length; zi++) {
        const zone = zones[zi]!
        const strength = zone.strength ?? 1
        if (strength <= 0) continue
        const softness = zone.softnessM ?? 1
        let depth: number
        if (zone.area.kind === 'circle') {
          depth = zone.area.radiusM - Math.hypot(wx - zone.area.x, wz - zone.area.z)
        } else {
          const inside = pointInPolygon2D([wx, wz], zone.area.polygon, { includeBoundary: true })
          const edge = distToPolygonEdge2D(wx, wz, zone.area.polygon)
          depth = inside ? edge : -edge
        }
        if (depth <= 0) continue
        const t = softness > 1e-4 ? Math.min(1, depth / softness) : 1
        const smooth = t * t * (3 - 2 * t)
        const w = strength * smooth
        if (w <= 1e-4) continue
        const c = zoneColors[zi]!
        // Porter-Duff source-over compositing in premultiplied linear RGB, unpremultiplied on write.
        const outA = w + a * (1 - w)
        r = (c.r * w + r * a * (1 - w)) / outA
        g = (c.g * w + g * a * (1 - w)) / outA
        b = (c.b * w + b * a * (1 - w)) / outA
        a = outA
      }
      const idx = (row * res + col) * 4
      data[idx] = Math.round(Math.min(1, Math.max(0, r)) * 255)
      data[idx + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255)
      data[idx + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255)
      data[idx + 3] = Math.round(Math.min(1, Math.max(0, a)) * 255)
    }
  }
  const tex = new DataTexture(data, res, res, RGBAFormat, UnsignedByteType)
  tex.minFilter = LinearFilter
  tex.magFilter = LinearFilter
  tex.wrapS = ClampToEdgeWrapping
  tex.wrapT = ClampToEdgeWrapping
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return { texture: tex, originX: minX, originZ: minZ, spanX, spanZ }
}
