import { TERRAIN_TILE_SIZE, type TerrainTileNode } from '@pascal-app/core'
import { Sphere } from 'three'
import type { TerrainGroundBounds } from './terrain-ground'

export function computeTileBoundsXZ(positions: Float32Array): TerrainGroundBounds | null {
  if (positions.length < 3) return null
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!
    const z = positions[i + 2]!
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ }
}

export function boundsOverlapXZ(a: TerrainGroundBounds | null, b: TerrainGroundBounds): boolean {
  return (
    a !== null &&
    b.maxX >= a.minX - 1e-6 &&
    b.minX <= a.maxX + 1e-6 &&
    b.maxZ >= a.minZ - 1e-6 &&
    b.minZ <= a.maxZ + 1e-6
  )
}

export function computePolygonBoundsXZ(
  polygon: ReadonlyArray<readonly [number, number]>,
): { minX: number; maxX: number; minZ: number; maxZ: number } | null {
  if (polygon.length < 3) return null
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < polygon.length; i++) {
    const [x, z] = polygon[i]!
    if (!(Number.isFinite(x) && Number.isFinite(z))) return null
    if (x < minX) minX = x
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (z > maxZ) maxZ = z
  }
  return { minX, maxX, minZ, maxZ }
}

export function tileMeetsLotBounds(
  tile: Pick<TerrainTileNode, 'ix' | 'iz'>,
  lotBounds: { minX: number; maxX: number; minZ: number; maxZ: number } | null,
): boolean {
  if (!lotBounds) return true
  const margin = 0.5
  const minX = tile.ix * TERRAIN_TILE_SIZE - margin
  const minZ = tile.iz * TERRAIN_TILE_SIZE - margin
  const maxX = (tile.ix + 1) * TERRAIN_TILE_SIZE + margin
  const maxZ = (tile.iz + 1) * TERRAIN_TILE_SIZE + margin
  return !(
    lotBounds.maxX < minX ||
    lotBounds.minX > maxX ||
    lotBounds.maxZ < minZ ||
    lotBounds.minZ > maxZ
  )
}

export function computeBuffersBoundingSphere(positions: Float32Array): Sphere {
  const sphere = new Sphere()
  if (positions.length < 3) return sphere
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!
    const y = positions[i + 1]!
    const z = positions[i + 2]!
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const cz = (minZ + maxZ) * 0.5
  sphere.center.set(cx, cy, cz)
  let maxRadiusSq = 0
  for (let i = 0; i < positions.length; i += 3) {
    const dx = positions[i]! - cx
    const dy = positions[i + 1]! - cy
    const dz = positions[i + 2]! - cz
    const d2 = dx * dx + dy * dy + dz * dz
    if (d2 > maxRadiusSq) maxRadiusSq = d2
  }
  sphere.radius = Math.sqrt(maxRadiusSq)
  return sphere
}
