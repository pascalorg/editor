/**
 * Terrain contour lines (the site plan's and the 3D view's), from the site's heightfield.
 *
 * Marching squares over the field's samples at a chosen interval: every
 * cell whose four corner heights straddle a level gets one or two segments
 * (the saddle case split by the centre height), and the segments are
 * chained into polylines. Only segments whose midpoint lies inside the lot
 * are kept, so the lines stop at the property line the way a survey's do.
 * Elevations are the field's (relative to the site datum, metres); the
 * caller adds the datum for absolute feet when the terrain sample carries
 * one. Pure.
 *
 * Drawn on the site plan at a user-selectable contour interval (6", 12", …).
 */
import { segmentsIntersect } from './polygon-relations'
import { terrainBreakIsClosed } from './terrain-break-line'
import { terrainBreakSideAt } from './terrain-breaks'
import { heightAt, heightAtSample, type TerrainField } from './terrain-field'

export type Pt = readonly [number, number]

/** Even–odd point-in-polygon (the site plan's rule, copied so core owns the module). */
function pointInPolygon(points: readonly Pt[], x: number, y: number): boolean {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i] as Pt
    const b = points[j] as Pt
    if (a[1] > y !== b[1] > y && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1] || 1e-12) + a[0])
      inside = !inside
  }
  return inside
}

export type Contour = {
  /** The level, site metres above the datum. */
  levelM: number
  points: Pt[]
  /** Every N-th line is an index contour (heavier, labelled). */
  index: boolean
}

type Seg = [Pt, Pt]

/** Interpolate the crossing of `level` between two corners. */
function cross(
  ax: number,
  az: number,
  ah: number,
  bx: number,
  bz: number,
  bh: number,
  level: number,
): Pt {
  const t = bh === ah ? 0.5 : (level - ah) / (bh - ah)
  return [ax + (bx - ax) * t, az + (bz - az) * t]
}

function cellHasTerrainBreak(
  field: TerrainField,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
): boolean {
  const corners: [number, number][] = [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ]
  return (field.terrainBreaks ?? []).some((terrainBreak) => {
    const side = terrainBreakSideAt(terrainBreak, x0, z0)
    if (corners.some(([x, z]) => terrainBreakSideAt(terrainBreak, x, z) !== side)) return true
    if (!terrainBreakIsClosed(terrainBreak)) return false
    if (terrainBreak.line.some(([x, z]) => x >= x0 && x <= x1 && z >= z0 && z <= z1)) return true
    return terrainBreak.line.slice(1).some((to, index) => {
      const from = terrainBreak.line[index]
      return (
        from &&
        corners.some((start, corner) => {
          const end = corners[(corner + 1) % corners.length]
          return end && segmentsIntersect(from, to, start, end)
        })
      )
    })
  })
}

/** The segments of one level across the field (marching squares, 16 cases). */
function levelSegments(field: TerrainField, level: number, lot: readonly Pt[]): Seg[] {
  const out: Seg[] = []
  const { cols, rows, spacing } = field
  const [ox, oz] = field.origin
  for (let row = 0; row + 1 < rows; row++) {
    for (let col = 0; col + 1 < cols; col++) {
      const x0 = ox + col * spacing
      const x1 = x0 + spacing
      const z0 = oz + row * spacing
      const z1 = z0 + spacing
      if (field.terrainBreaks?.length && cellHasTerrainBreak(field, x0, z0, x1, z1)) continue
      // corners: a = (col,row) b = (col+1,row) c = (col+1,row+1) d = (col,row+1)
      const ha = heightAtSample(field, col, row)
      const hb = heightAtSample(field, col + 1, row)
      const hc = heightAtSample(field, col + 1, row + 1)
      const hd = heightAtSample(field, col, row + 1)
      const code =
        (ha >= level ? 8 : 0) |
        (hb >= level ? 4 : 0) |
        (hc >= level ? 2 : 0) |
        (hd >= level ? 1 : 0)
      if (code === 0 || code === 15) continue
      const top = () => cross(x0, z0, ha, x1, z0, hb, level)
      const right = () => cross(x1, z0, hb, x1, z1, hc, level)
      const bottom = () => cross(x0, z1, hd, x1, z1, hc, level)
      const left = () => cross(x0, z0, ha, x0, z1, hd, level)
      const push = (p: Pt, q: Pt) => {
        const mx = (p[0] + q[0]) / 2
        const mz = (p[1] + q[1]) / 2
        if (lot.length < 3 || pointInPolygon(lot, mx, mz)) out.push([p, q])
      }
      switch (code) {
        case 1:
        case 14:
          push(left(), bottom())
          break
        case 2:
        case 13:
          push(bottom(), right())
          break
        case 3:
        case 12:
          push(left(), right())
          break
        case 4:
        case 11:
          push(top(), right())
          break
        case 6:
        case 9:
          push(top(), bottom())
          break
        case 7:
        case 8:
          push(left(), top())
          break
        case 5:
        case 10: {
          // the saddle: split by the cell's centre height
          const centre = (ha + hb + hc + hd) / 4
          const high = centre >= level
          if ((code === 5) === high) {
            push(left(), top())
            push(bottom(), right())
          } else {
            push(left(), bottom())
            push(top(), right())
          }
          break
        }
        default:
          break
      }
    }
  }
  return out
}

/** Chain segments end to end into polylines (a tolerance of a centimetre). */
function chain(segments: Seg[]): Pt[][] {
  const key = (p: Pt) => `${Math.round(p[0] * 100)},${Math.round(p[1] * 100)}`
  const unused = new Set<number>()
  const byEnd = new Map<string, number[]>()
  segments.forEach((s, i) => {
    unused.add(i)
    for (const p of s) {
      const k = key(p)
      const list = byEnd.get(k) ?? []
      list.push(i)
      byEnd.set(k, list)
    }
  })
  const takeFrom = (p: Pt): { seg: Seg; i: number } | null => {
    for (const i of byEnd.get(key(p)) ?? []) {
      if (unused.has(i)) {
        unused.delete(i)
        return { seg: segments[i] as Seg, i }
      }
    }
    return null
  }
  const lines: Pt[][] = []
  while (unused.size > 0) {
    const first = unused.values().next().value as number
    unused.delete(first)
    const seg = segments[first] as Seg
    const line: Pt[] = [seg[0], seg[1]]
    // grow forward
    for (;;) {
      const tail = line[line.length - 1] as Pt
      const next = takeFrom(tail)
      if (!next) break
      const other = key(next.seg[0]) === key(tail) ? next.seg[1] : next.seg[0]
      line.push(other)
    }
    // grow backward
    for (;;) {
      const head = line[0] as Pt
      const prev = takeFrom(head)
      if (!prev) break
      const other = key(prev.seg[0]) === key(head) ? prev.seg[1] : prev.seg[0]
      line.unshift(other)
    }
    lines.push(line)
  }
  return lines
}

/**
 * The contours of a field at `intervalM`, clipped to the lot. Every fifth
 * level (counted from zero) is an index contour. Large virtual extents use a
 * coarser view grid, never more than 256² cells; stored terrain is not resampled.
 */
export function terrainContours(
  field: TerrainField,
  intervalM: number,
  lot: readonly Pt[],
): Contour[] {
  if (!(intervalM > 0)) return []
  field = contourSampleField(field)
  let lo = Number.POSITIVE_INFINITY
  let hi = Number.NEGATIVE_INFINITY
  for (let row = 0; row < field.rows; row++) {
    for (let col = 0; col < field.cols; col++) {
      const h = heightAtSample(field, col, row)
      if (h < lo) lo = h
      if (h > hi) hi = h
    }
  }
  if (!Number.isFinite(lo) || hi - lo < 1e-6) return []
  const first = Math.ceil(lo / intervalM)
  const last = Math.floor(hi / intervalM)
  if (last - first > 400) return [] // an absurd interval for the relief — refuse rather than draw a blot
  const out: Contour[] = []
  for (let k = first; k <= last; k++) {
    const level = k * intervalM
    const segs = levelSegments(field, level, lot)
    if (segs.length === 0) continue
    for (const points of chain(segs)) {
      if (points.length < 2) continue
      out.push({ levelM: level, points, index: k % 5 === 0 })
    }
  }
  return out
}

/** `field` moved up by whole storage steps. */
export function raisedTerrainField(field: TerrainField, steps: number): TerrainField {
  if (steps === 0) return field
  const read = field.readHeightAt
  if (!read) return { ...field, heights: field.heights.map((height) => height + steps) }
  return { ...field, readHeightAt: (x, z) => read(x, z) + steps * field.step }
}

function contourSampleField(field: TerrainField): TerrainField {
  const maxCells = 256 * 256
  const cellsX = field.cols - 1
  const cellsZ = field.rows - 1
  if (!field.readHeightAt) return field
  let stride = Math.max(
    1,
    Math.ceil(Math.sqrt((cellsX * cellsZ) / maxCells)),
    Math.ceil(Math.max(cellsX, cellsZ) / maxCells),
  )
  while (Math.ceil(cellsX / stride) * Math.ceil(cellsZ / stride) > maxCells) stride *= 2
  const samples = new Map<string, number>()
  return {
    ...field,
    spacing: field.spacing * stride,
    cols: Math.ceil(cellsX / stride) + 1,
    rows: Math.ceil(cellsZ / stride) + 1,
    readHeightAt: (x, z) => {
      const key = `${x},${z}`
      const cached = samples.get(key)
      if (cached !== undefined) return cached
      const height = heightAt(field, x, z)
      samples.set(key, height)
      return height
    },
  }
}
