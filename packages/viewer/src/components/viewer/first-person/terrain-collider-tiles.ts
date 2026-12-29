import {
  boxCrossesTerrainBreak,
  heightAt,
  heightAtSample,
  type TerrainField,
} from '@pascal-app/core'
import { Box3, BufferAttribute, BufferGeometry, Vector3 } from 'three'

/** How far past the field the ground keeps holding the player, in metres, as the whole sheet does. */
const SKIRT_REACH = 1000
/** A tile is at most this many cells, and this many metres, on a side. */
const TILE_CELLS = 32
const TILE_SIZE = 32

/** Cells a break crosses are split this many times each way, so the drop stays at the drawn line. */
const BREAK_SPLIT = 4

/** The grid lines of one axis: where each stands, and the sample its heights are read at. */
type Lines = { at: number[]; sample: number[] }

export type TerrainColliderTile = {
  cols: Lines
  rows: Lines
  bounds: Box3
  /** A break runs through it, so heights are read between the samples too. */
  broken: boolean
}

/** The lines of each tile along one axis. The first and the last also carry the border outward. */
function tileLines(origin: number, spacing: number, last: number, line: Range, span: number) {
  const tiles: Lines[] = []
  for (let from = line.from; from < line.to; from += span) {
    const to = Math.min(from + span, line.to)
    const sample = Array.from({ length: to - from + 1 }, (_, i) => from + i)
    const at = sample.map((i) => origin + i * spacing)
    if (from === 0) {
      sample.unshift(0)
      at.unshift(origin - SKIRT_REACH)
    }
    if (to === last) {
      sample.push(last)
      at.push(origin + last * spacing + SKIRT_REACH)
    }
    tiles.push({ at, sample })
  }
  return tiles
}

type Range = { from: number; to: number }

const rangeOf = ({ sample }: Lines): Range => ({ from: sample[0]!, to: sample.at(-1)! })

/**
 * The ground of `createTerrainColliderGeometry` in tiles, at the field's own resolution whatever its
 * size: each is built only when a walk cell reaches it. A tile's bounds say nothing of its height.
 * One a break crosses comes in parts, each still small enough to publish without waiting for a worker.
 */
export function* terrainColliderTiles(field: TerrainField): Generator<TerrainColliderTile> {
  const { origin, spacing } = field
  const span = Math.max(1, Math.min(TILE_CELLS, Math.floor(TILE_SIZE / spacing)))
  const colsIn = (line: Range, size: number) =>
    tileLines(origin[0], spacing, field.cols - 1, line, size)
  const rowsIn = (line: Range, size: number) =>
    tileLines(origin[1], spacing, field.rows - 1, line, size)

  const columns = colsIn({ from: 0, to: field.cols - 1 }, span)
  for (const rows of rowsIn({ from: 0, to: field.rows - 1 }, span))
    for (const cols of columns) {
      const tile = tileOf(field, cols, rows)
      if (!tile.broken) {
        yield tile
        continue
      }
      const part = Math.max(1, Math.floor(TILE_CELLS / BREAK_SPLIT))
      const across = colsIn(rangeOf(cols), part)
      for (const down of rowsIn(rangeOf(rows), part))
        for (const partCols of across) yield tileOf(field, partCols, down)
    }
}

function tileOf(field: TerrainField, cols: Lines, rows: Lines): TerrainColliderTile {
  const [west, east, north, south] = [cols.at[0]!, cols.at.at(-1)!, rows.at[0]!, rows.at.at(-1)!]
  return {
    cols,
    rows,
    bounds: new Box3(new Vector3(west, 0, north), new Vector3(east, 0, south)),
    broken: Boolean(
      field.terrainBreaks?.some((edge) => boxCrossesTerrainBreak(edge, west, north, east, south)),
    ),
  }
}

/** Where a broken tile is read along one axis: its grid lines and the splits between them. */
function splitLines({ at, sample }: Lines, origin: number, spacing: number) {
  const drawn = [at[0]!]
  const read = [origin + sample[0]! * spacing]
  for (let i = 0; i + 1 < at.length; i++) {
    const [from, to] = [at[i]!, at[i + 1]!]
    const steps = sample[i] === sample[i + 1] ? 1 : BREAK_SPLIT
    for (let step = 1; step <= steps; step++) {
      drawn.push(step === steps ? to : from + ((to - from) * step) / steps)
      read.push(origin + (sample[i]! + (sample[i + 1]! - sample[i]!) * (step / steps)) * spacing)
    }
  }
  return { drawn, read }
}

/** Collision reads the faces, so the normals only point up. */
export function createTileColliderGeometry(
  field: TerrainField,
  { cols, rows, broken }: TerrainColliderTile,
): BufferGeometry {
  if (broken) {
    const x = splitLines(cols, field.origin[0], field.spacing)
    const z = splitLines(rows, field.origin[1], field.spacing)
    return gridGeometry(
      x.drawn,
      z.drawn,
      z.read.map((at) => x.read.map((across) => heightAt(field, across, at))),
    )
  }
  const heights = rows.sample.map((row) =>
    cols.sample.map((col) => heightAtSample(field, col, row)),
  )
  return gridGeometry(cols.at, rows.at, heights)
}

function gridGeometry(xs: number[], zs: number[], heights: number[][]): BufferGeometry {
  const level = heights.every((line) => line.every((y) => y === heights[0]![0]))
  // Level ground is one quad.
  const across = level ? [0, xs.length - 1] : xs.map((_, i) => i)
  const down = level ? [0, zs.length - 1] : zs.map((_, i) => i)

  const vertices = (across.length - 1) * (down.length - 1) * 6
  const positions = new Float32Array(vertices * 3)
  const normals = new Float32Array(vertices * 3)
  let cursor = 0
  const push = (col: number, row: number) => {
    positions.set([xs[col]!, heights[row]![col]!, zs[row]!], cursor)
    normals[cursor + 1] = 1
    cursor += 3
  }
  for (let r = 0; r + 1 < down.length; r++)
    for (let c = 0; c + 1 < across.length; c++) {
      const [west, east, north, south] = [across[c]!, across[c + 1]!, down[r]!, down[r + 1]!]
      push(west, north)
      push(west, south)
      push(east, north)
      push(east, north)
      push(west, south)
      push(east, south)
    }

  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(positions, 3))
  geometry.setAttribute('normal', new BufferAttribute(normals, 3))
  return geometry
}
