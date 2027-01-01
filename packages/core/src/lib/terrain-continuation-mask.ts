import { TERRAIN_TILE_SIZE } from '../schema/nodes/terrain-tile'
import {
  CONTINUATION_TILE_RADIUS,
  TERRAIN_CONTINUATION_DISTANCE,
  type TileField,
  tileGridOf,
  tileInGrid,
} from './terrain-continuation'
import type { ContinuationMask } from './terrain-continuation-scan'
import type { TerrainField } from './terrain-field'

export function tileContinuationMask(
  tile: TileField,
  tiles: Map<string, TileField>,
  base: TerrainField | null,
  fx0: number,
  fz0: number,
  fx1: number,
  fz1: number,
): ContinuationMask {
  const tx0 = tile.field.origin[0]
  const tz0 = tile.field.origin[1]
  const tx1 = tx0 + Math.max(0, tile.field.cols - 1) * tile.field.spacing
  const tz1 = tz0 + Math.max(0, tile.field.rows - 1) * tile.field.spacing
  const baseX0 = base ? base.origin[0] : 0
  const baseZ0 = base ? base.origin[1] : 0
  const baseX1 = base ? baseX0 + Math.max(0, base.cols - 1) * base.spacing : -1
  const baseZ1 = base ? baseZ0 + Math.max(0, base.rows - 1) * base.spacing : -1

  const maxUncoveredRatio = (
    dxLo: number,
    dxHi: number,
    dzLo: number,
    dzHi: number,
    clipX0: number,
    clipZ0: number,
    clipX1: number,
    clipZ1: number,
  ): number => {
    if (clipX1 <= clipX0 || clipZ1 <= clipZ0) return 0
    let maxDist = 0
    for (let dx = dxLo; dx <= dxHi; dx += 1) {
      const nx = tile.ix + dx
      const bx0 = nx * TERRAIN_TILE_SIZE
      const bx1 = bx0 + TERRAIN_TILE_SIZE
      const ix0 = Math.max(bx0, clipX0)
      const ix1 = Math.min(bx1, clipX1)
      if (ix1 <= ix0) continue
      for (let dz = dzLo; dz <= dzHi; dz += 1) {
        const nz = tile.iz + dz
        const bz0 = nz * TERRAIN_TILE_SIZE
        const bz1 = bz0 + TERRAIN_TILE_SIZE
        const iz0 = Math.max(bz0, clipZ0)
        const iz1 = Math.min(bz1, clipZ1)
        if (iz1 <= iz0 || tiles.has(`${nx},${nz}`)) continue
        const parts = base
          ? subtractBox(ix0, iz0, ix1, iz1, baseX0, baseZ0, baseX1, baseZ1)
          : ([[ix0, iz0, ix1, iz1]] as const)
        for (const [ux0, uz0, ux1, uz1] of parts) {
          const distX = Math.max(0, tx0 - ux0, ux1 - tx1)
          const distZ = Math.max(0, tz0 - uz0, uz1 - tz1)
          const dist = Math.hypot(distX, distZ)
          if (dist > maxDist) maxDist = dist
        }
      }
    }
    return Math.min(1, maxDist / TERRAIN_CONTINUATION_DISTANCE)
  }

  return {
    west:
      fx0 < tx0
        ? maxUncoveredRatio(
            -CONTINUATION_TILE_RADIUS,
            -1,
            0,
            0,
            fx0,
            Math.max(fz0, tz0),
            tx0,
            Math.min(fz1, tz1),
          )
        : 0,
    east:
      fx1 > tx1
        ? maxUncoveredRatio(
            1,
            CONTINUATION_TILE_RADIUS,
            0,
            0,
            tx1,
            Math.max(fz0, tz0),
            fx1,
            Math.min(fz1, tz1),
          )
        : 0,
    north:
      fz0 < tz0
        ? maxUncoveredRatio(
            0,
            0,
            -CONTINUATION_TILE_RADIUS,
            -1,
            Math.max(fx0, tx0),
            fz0,
            Math.min(fx1, tx1),
            tz0,
          )
        : 0,
    south:
      fz1 > tz1
        ? maxUncoveredRatio(
            0,
            0,
            1,
            CONTINUATION_TILE_RADIUS,
            Math.max(fx0, tx0),
            tz1,
            Math.min(fx1, tx1),
            fz1,
          )
        : 0,
    nw:
      fx0 < tx0 && fz0 < tz0
        ? maxUncoveredRatio(
            -CONTINUATION_TILE_RADIUS,
            -1,
            -CONTINUATION_TILE_RADIUS,
            -1,
            fx0,
            fz0,
            tx0,
            tz0,
          )
        : 0,
    ne:
      fx1 > tx1 && fz0 < tz0
        ? maxUncoveredRatio(
            1,
            CONTINUATION_TILE_RADIUS,
            -CONTINUATION_TILE_RADIUS,
            -1,
            tx1,
            fz0,
            fx1,
            tz0,
          )
        : 0,
    sw:
      fx0 < tx0 && fz1 > tz1
        ? maxUncoveredRatio(
            -CONTINUATION_TILE_RADIUS,
            -1,
            1,
            CONTINUATION_TILE_RADIUS,
            fx0,
            tz1,
            tx0,
            fz1,
          )
        : 0,
    se:
      fx1 > tx1 && fz1 > tz1
        ? maxUncoveredRatio(
            1,
            CONTINUATION_TILE_RADIUS,
            1,
            CONTINUATION_TILE_RADIUS,
            tx1,
            tz1,
            fx1,
            fz1,
          )
        : 0,
  }
}

export function tilesCoverExtent(
  tiles: Map<string, TileField>,
  fx0: number,
  fz0: number,
  fx1: number,
  fz1: number,
): boolean {
  if (tiles.size === 0 || fx1 <= fx0 || fz1 <= fz0) return false
  const tx0 = Math.floor(fx0 / TERRAIN_TILE_SIZE)
  const tz0 = Math.floor(fz0 / TERRAIN_TILE_SIZE)
  const tx1 = Math.ceil(fx1 / TERRAIN_TILE_SIZE) - 1
  const tz1 = Math.ceil(fz1 / TERRAIN_TILE_SIZE) - 1
  if (
    !Number.isSafeInteger(tx0) ||
    !Number.isSafeInteger(tx1) ||
    !Number.isSafeInteger(tz0) ||
    !Number.isSafeInteger(tz1)
  ) {
    return false
  }
  if ((tx1 - tx0 + 1) * (tz1 - tz0 + 1) > tiles.size) return false
  for (let ix = tx0; ix <= tx1; ix += 1) {
    for (let iz = tz0; iz <= tz1; iz += 1) {
      if (!tiles.has(`${ix},${iz}`)) return false
    }
  }
  return true
}

export function baseContinuationMask(
  base: TerrainField,
  tiles: Map<string, TileField>,
  fx0: number,
  fz0: number,
  fx1: number,
  fz1: number,
): ContinuationMask {
  const bx0 = base.origin[0]
  const bz0 = base.origin[1]
  const bx1 = bx0 + Math.max(0, base.cols - 1) * base.spacing
  const bz1 = bz0 + Math.max(0, base.rows - 1) * base.spacing
  const grid = tileGridOf(tiles)
  const uncoveredRatio = (x0: number, z0: number, x1: number, z1: number): number => {
    if (x1 < x0 || z1 < z0 || (x1 === x0 && z1 === z0)) return 0
    if (tiles.size === 0) {
      const distX = Math.max(0, bx0 - x0, x1 - bx1)
      const distZ = Math.max(0, bz0 - z0, z1 - bz1)
      return Math.min(1, Math.hypot(distX, distZ) / TERRAIN_CONTINUATION_DISTANCE)
    }
    if (x1 === x0) {
      const tz0 = Math.floor(z0 / TERRAIN_TILE_SIZE)
      const tz1 = Math.ceil(z1 / TERRAIN_TILE_SIZE) - 1
      const ix = Math.floor(x0 / TERRAIN_TILE_SIZE)
      const onX = x0 === ix * TERRAIN_TILE_SIZE
      if (
        Number.isSafeInteger(ix) &&
        Number.isSafeInteger(tz0) &&
        Number.isSafeInteger(tz1) &&
        tz1 - tz0 + 1 <= 4096
      ) {
        let best = 0
        for (let iz = tz0; iz <= tz1; iz += 1) {
          if (tileInGrid(tiles, grid, ix, iz) || (onX && tileInGrid(tiles, grid, ix - 1, iz)))
            continue
          const cz0 = Math.max(z0, iz * TERRAIN_TILE_SIZE)
          const cz1 = Math.min(z1, (iz + 1) * TERRAIN_TILE_SIZE)
          if (cz1 <= cz0) continue
          const distZ = Math.max(0, bz0 - cz0, cz1 - bz1)
          const ratio = Math.min(1, distZ / TERRAIN_CONTINUATION_DISTANCE)
          if (ratio > best) best = ratio
          if (best >= 1) return 1
        }
        return best
      }
      return Math.min(1, Math.max(0, bz0 - z0, z1 - bz1) / TERRAIN_CONTINUATION_DISTANCE)
    }
    if (z1 === z0) {
      const tx0 = Math.floor(x0 / TERRAIN_TILE_SIZE)
      const tx1 = Math.ceil(x1 / TERRAIN_TILE_SIZE) - 1
      const iz = Math.floor(z0 / TERRAIN_TILE_SIZE)
      const onZ = z0 === iz * TERRAIN_TILE_SIZE
      if (
        Number.isSafeInteger(iz) &&
        Number.isSafeInteger(tx0) &&
        Number.isSafeInteger(tx1) &&
        tx1 - tx0 + 1 <= 4096
      ) {
        let best = 0
        for (let ix = tx0; ix <= tx1; ix += 1) {
          if (tileInGrid(tiles, grid, ix, iz) || (onZ && tileInGrid(tiles, grid, ix, iz - 1)))
            continue
          const cx0 = Math.max(x0, ix * TERRAIN_TILE_SIZE)
          const cx1 = Math.min(x1, (ix + 1) * TERRAIN_TILE_SIZE)
          if (cx1 <= cx0) continue
          const distX = Math.max(0, bx0 - cx0, cx1 - bx1)
          const ratio = Math.min(1, distX / TERRAIN_CONTINUATION_DISTANCE)
          if (ratio > best) best = ratio
          if (best >= 1) return 1
        }
        return best
      }
      return Math.min(1, Math.max(0, bx0 - x0, x1 - bx1) / TERRAIN_CONTINUATION_DISTANCE)
    }
    if (tilesCoverExtent(tiles, x0, z0, x1, z1)) return 0
    const tx0 = Math.floor(x0 / TERRAIN_TILE_SIZE)
    const tx1 = Math.ceil(x1 / TERRAIN_TILE_SIZE) - 1
    const tz0 = Math.floor(z0 / TERRAIN_TILE_SIZE)
    const tz1 = Math.ceil(z1 / TERRAIN_TILE_SIZE) - 1
    if (
      Number.isSafeInteger(tx0) &&
      Number.isSafeInteger(tx1) &&
      Number.isSafeInteger(tz0) &&
      Number.isSafeInteger(tz1) &&
      (tx1 - tx0 + 1) * (tz1 - tz0 + 1) <= 4096
    ) {
      let best = 0
      for (let ix = tx0; ix <= tx1; ix += 1) {
        const bxTile0 = ix * TERRAIN_TILE_SIZE
        const cx0 = Math.max(x0, bxTile0)
        const cx1 = Math.min(x1, bxTile0 + TERRAIN_TILE_SIZE)
        if (cx1 <= cx0) continue
        for (let iz = tz0; iz <= tz1; iz += 1) {
          if (tileInGrid(tiles, grid, ix, iz)) continue
          const bzTile0 = iz * TERRAIN_TILE_SIZE
          const cz0 = Math.max(z0, bzTile0)
          const cz1 = Math.min(z1, bzTile0 + TERRAIN_TILE_SIZE)
          if (cz1 <= cz0) continue
          const distX = Math.max(0, bx0 - cx0, cx1 - bx1)
          const distZ = Math.max(0, bz0 - cz0, cz1 - bz1)
          const ratio = Math.min(1, Math.hypot(distX, distZ) / TERRAIN_CONTINUATION_DISTANCE)
          if (ratio > best) best = ratio
          if (best >= 1) return 1
        }
      }
      return best
    }
    const distX = Math.max(0, bx0 - x0, x1 - bx1)
    const distZ = Math.max(0, bz0 - z0, z1 - bz1)
    return Math.min(1, Math.hypot(distX, distZ) / TERRAIN_CONTINUATION_DISTANCE)
  }
  return {
    west:
      fx0 < bx0
        ? uncoveredRatio(
            Math.max(fx0, bx0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.max(fz0, bz0),
            bx0,
            Math.min(fz1, bz1),
          )
        : 0,
    east:
      fx1 > bx1
        ? uncoveredRatio(
            bx1,
            Math.max(fz0, bz0),
            Math.min(fx1, bx1 + TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fz1, bz1),
          )
        : 0,
    north:
      fz0 < bz0
        ? uncoveredRatio(
            Math.max(fx0, bx0),
            Math.max(fz0, bz0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fx1, bx1),
            bz0,
          )
        : 0,
    south:
      fz1 > bz1
        ? uncoveredRatio(
            Math.max(fx0, bx0),
            bz1,
            Math.min(fx1, bx1),
            Math.min(fz1, bz1 + TERRAIN_CONTINUATION_DISTANCE),
          )
        : 0,
    nw:
      fx0 < bx0 && fz0 < bz0
        ? uncoveredRatio(
            Math.max(fx0, bx0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.max(fz0, bz0 - TERRAIN_CONTINUATION_DISTANCE),
            bx0,
            bz0,
          )
        : 0,
    ne:
      fx1 > bx1 && fz0 < bz0
        ? uncoveredRatio(
            bx1,
            Math.max(fz0, bz0 - TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fx1, bx1 + TERRAIN_CONTINUATION_DISTANCE),
            bz0,
          )
        : 0,
    sw:
      fx0 < bx0 && fz1 > bz1
        ? uncoveredRatio(
            Math.max(fx0, bx0 - TERRAIN_CONTINUATION_DISTANCE),
            bz1,
            bx0,
            Math.min(fz1, bz1 + TERRAIN_CONTINUATION_DISTANCE),
          )
        : 0,
    se:
      fx1 > bx1 && fz1 > bz1
        ? uncoveredRatio(
            bx1,
            bz1,
            Math.min(fx1, bx1 + TERRAIN_CONTINUATION_DISTANCE),
            Math.min(fz1, bz1 + TERRAIN_CONTINUATION_DISTANCE),
          )
        : 0,
  }
}

export function subtractBox(
  cx0: number,
  cz0: number,
  cx1: number,
  cz1: number,
  ex0: number,
  ez0: number,
  ex1: number,
  ez1: number,
): Array<readonly [number, number, number, number]> {
  const ox0 = Math.max(cx0, ex0)
  const oz0 = Math.max(cz0, ez0)
  const ox1 = Math.min(cx1, ex1)
  const oz1 = Math.min(cz1, ez1)
  if (ox1 <= ox0 || oz1 <= oz0) return [[cx0, cz0, cx1, cz1]]
  const parts: Array<readonly [number, number, number, number]> = []
  if (cx0 < ox0) parts.push([cx0, cz0, ox0, cz1])
  if (ox1 < cx1) parts.push([ox1, cz0, cx1, cz1])
  if (cz0 < oz0) parts.push([ox0, cz0, ox1, oz0])
  if (oz1 < cz1) parts.push([ox0, oz1, ox1, cz1])
  return parts
}

export const ZERO_CONTINUATION_MASK: ContinuationMask = {
  west: 0,
  east: 0,
  north: 0,
  south: 0,
  nw: 0,
  ne: 0,
  sw: 0,
  se: 0,
}
