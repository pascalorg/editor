import { area, intersection, union } from './polygon-boolean'
import type { Point2D } from './polygon-union'
import { heightAt, heightAtSample, type TerrainField } from './terrain-field'

/** Pieces smaller than this (m²) are the clip's rounding, not ground. */
const MIN_PIECE_AREA = 0.01
/** A plate over this many field cells is left whole rather than walked cell by cell. */
const MAX_CELLS = 90_000

type Corner = { f: number; x: number; z: number }

/** The part of a triangle where the height is positive, by clipping it against `f > 0` (f is linear on it). */
function positivePart(triangle: readonly [Corner, Corner, Corner]): Point2D[] {
  const part: Point2D[] = []
  for (let i = 0; i < 3; i += 1) {
    const a = triangle[i]!
    const b = triangle[(i + 1) % 3]!
    if (a.f > 0) part.push([a.x, a.z])
    if (a.f > 0 !== b.f > 0) {
      const t = a.f / (a.f - b.f)
      part.push([a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t])
    }
  }
  return part
}

/**
 * The part of `plate` (a floor plate in the world plan) over which the ground stands higher than
 * `above` metres. The ground is the rendered terrain, the triangle plane `heightAt` reads (each cell
 * split on its `(c+1,r)`–`(c,r+1)` diagonal), so the cut follows the slope exactly: every triangle
 * of the field gives its piece where it stands over `above`, a run of cells wholly over it in a row
 * is one rectangle, and the pieces are joined and cut to the plate. Past the field's edge the
 * ground is the edge's height, as `heightAt` reads it. Rings only: an island of low ground inside
 * the part is not cut out.
 */
export function groundOverPart(
  plate: readonly Point2D[],
  field: TerrainField,
  above: number,
): Point2D[][] {
  if (plate.length < 3) return []
  const [originX, originZ] = field.origin
  const { spacing } = field
  const xs = plate.map(([x]) => x)
  const zs = plate.map(([, z]) => z)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minZ = Math.min(...zs)
  const maxZ = Math.max(...zs)
  const rawFirstCol = Math.floor((minX - originX) / spacing)
  const rawLastCol = Math.floor((maxX - originX) / spacing)
  const rawFirstRow = Math.floor((minZ - originZ) / spacing)
  const rawLastRow = Math.floor((maxZ - originZ) / spacing)
  const canUseFieldX =
    Number.isSafeInteger(rawFirstCol) &&
    Number.isSafeInteger(rawLastCol + 1) &&
    originX + spacing !== originX
  const canUseFieldZ =
    Number.isSafeInteger(rawFirstRow) &&
    Number.isSafeInteger(rawLastRow + 1) &&
    originZ + spacing !== originZ
  const localFirstCol = Math.floor(minX / spacing)
  const localLastCol = Math.floor(maxX / spacing)
  const localFirstRow = Math.floor(minZ / spacing)
  const localLastRow = Math.floor(maxZ / spacing)
  const canUseLocalX =
    Number.isSafeInteger(localFirstCol) &&
    Number.isSafeInteger(localLastCol + 1) &&
    minX + spacing !== minX &&
    maxX + spacing !== maxX
  const canUseLocalZ =
    Number.isSafeInteger(localFirstRow) &&
    Number.isSafeInteger(localLastRow + 1) &&
    minZ + spacing !== minZ &&
    maxZ + spacing !== maxZ
  if ((!canUseFieldX && !canUseLocalX) || (!canUseFieldZ && !canUseLocalZ)) {
    return heightAt(field, (minX + maxX) / 2, (minZ + maxZ) / 2) > above ? [[...plate]] : []
  }
  const firstCol = canUseFieldX ? rawFirstCol : localFirstCol
  const lastCol = canUseFieldX ? rawLastCol : localLastCol
  const firstRow = canUseFieldZ ? rawFirstRow : localFirstRow
  const lastRow = canUseFieldZ ? rawLastRow : localLastRow
  const gridOriginX = canUseFieldX ? originX : 0
  const gridOriginZ = canUseFieldZ ? originZ : 0
  const colCount = lastCol - firstCol + 1
  const rowCount = lastRow - firstRow + 1
  if (!(colCount > 0 && rowCount > 0) || colCount * rowCount > MAX_CELLS) return [[...plate]]
  const readGrid =
    canUseFieldX && canUseFieldZ
      ? (col: number, row: number) => heightAtSample(field, col, row)
      : (col: number, row: number) =>
          heightAt(field, gridOriginX + col * spacing, gridOriginZ + row * spacing)

  const rowWidth = colCount + 1
  let prevRow = new Float64Array(rowWidth)
  let currRow = new Float64Array(rowWidth)
  for (let i = 0; i < rowWidth; i += 1) {
    prevRow[i] = readGrid(firstCol + i, firstRow) - above
  }

  const pieces: Point2D[][] = []
  for (let row = firstRow; row <= lastRow; row += 1) {
    const z0 = gridOriginZ + row * spacing
    const z1 = z0 + spacing
    for (let i = 0; i < rowWidth; i += 1) {
      currRow[i] = readGrid(firstCol + i, row + 1) - above
    }
    let runStart: number | null = null
    const closeRun = (col: number) => {
      if (runStart === null) return
      const x0 = gridOriginX + runStart * spacing
      const x1 = gridOriginX + col * spacing
      pieces.push([
        [x0, z0],
        [x1, z0],
        [x1, z1],
        [x0, z1],
      ])
      runStart = null
    }
    for (let col = firstCol; col <= lastCol; col += 1) {
      const i = col - firstCol
      const f00 = prevRow[i] ?? 0
      const f10 = prevRow[i + 1] ?? 0
      const f01 = currRow[i] ?? 0
      const f11 = currRow[i + 1] ?? 0
      const over = (f00 > 0 ? 1 : 0) + (f10 > 0 ? 1 : 0) + (f01 > 0 ? 1 : 0) + (f11 > 0 ? 1 : 0)
      if (over === 4) {
        if (runStart === null) runStart = col
        continue
      }
      closeRun(col)
      if (over === 0) continue
      const x0 = gridOriginX + col * spacing
      const x1 = x0 + spacing
      const c00 = { x: x0, z: z0, f: f00 }
      const c10 = { x: x1, z: z0, f: f10 }
      const c01 = { x: x0, z: z1, f: f01 }
      const c11 = { x: x1, z: z1, f: f11 }
      for (const triangle of [
        [c00, c10, c01],
        [c11, c01, c10],
      ] as const) {
        const piece = positivePart(triangle)
        if (piece.length >= 3) pieces.push(piece)
      }
    }
    closeRun(lastCol + 1)
    const swap = prevRow
    prevRow = currRow
    currRow = swap
  }
  if (pieces.length === 0) return []

  return intersection(union(pieces), [...plate] as [number, number][])
    .filter((polygon) => area([polygon]) >= MIN_PIECE_AREA)
    .map((polygon) => polygon.outer as Point2D[])
}
