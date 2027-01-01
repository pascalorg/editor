import { Box3, Vector3 } from 'three'
import type { CompilerPrimitive } from './types'

/**
 * Cells bound float32 error (about 10 µm at 128 m) and give culling its granularity. Smaller cells
 * split spread-out rows into thousands of small pages: a draw and a pipeline build each, per pass.
 */
export const COMPILER_CELL_SIZE = 128

const point = new Vector3()

const index = (value: number, centered: boolean) =>
  Math.floor(value / COMPILER_CELL_SIZE + (centered ? 0.5 : 0))

/** Whether parts gather around the origin, where the plain grid has the corner of four cells. */
function astrideOrigin({ min, max }: Box3) {
  const half = COMPILER_CELL_SIZE / 2
  return (
    min.x >= -half &&
    min.z >= -half &&
    max.x < half &&
    max.z < half &&
    ((min.x < 0 && max.x >= 0) || (min.z < 0 && max.z >= 0))
  )
}

/** Puts parts in cells: hosted parts go with their anchor, everything else by its own place. */
export class CellGrid {
  /** Storeys whose cells sit on the origin instead of beside it. */
  private readonly centered = new Set<string>()

  key(entry: CompilerPrimitive): string {
    const [x, z] = this.at(entry)
    return `${entry.storeyId}:${x}:${z}`
  }

  origin(entry: CompilerPrimitive): [number, number, number] {
    const [x, z] = this.at(entry)
    return [x * COMPILER_CELL_SIZE, 0, z * COMPILER_CELL_SIZE]
  }

  /**
   * A compact building around the origin would otherwise pay for four cells per material on every
   * storey. The grid of a storey is picked once, before its first page, and kept from then on:
   * edits, worker jobs and the packets of a load all place their parts by it.
   */
  settle(arrivals: readonly CompilerPrimitive[], published: ReadonlyMap<string, unknown>): void {
    const footprints = new Map<string, Box3>()
    for (const entry of arrivals) {
      if (published.has(entry.storeyId)) continue
      let box = footprints.get(entry.storeyId)
      if (!box) {
        box = new Box3()
        footprints.set(entry.storeyId, box)
      }
      box.expandByPoint(point.setFromMatrixPosition(entry.cellAnchor ?? entry.matrix))
    }
    for (const [id, box] of footprints) {
      if (astrideOrigin(box)) this.centered.add(id)
      else this.centered.delete(id)
    }
  }

  forget(storeyId: string): void {
    this.centered.delete(storeyId)
  }

  clear(): void {
    this.centered.clear()
  }

  private at({ storeyId, cellAnchor, matrix }: CompilerPrimitive) {
    const centered = this.centered.has(storeyId)
    const { elements } = cellAnchor ?? matrix
    return [index(elements[12]!, centered), index(elements[14]!, centered)] as const
  }
}
