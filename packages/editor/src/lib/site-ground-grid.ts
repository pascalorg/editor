import { Vector3 } from 'three'

// Where a Site-ground tool (tree, rock, hedge, planting, lawn) will land, in world space, after its
// snapping. The grid reads it to lay its lattice on the Site ground at that point, on the Site's
// own axes.
//
// Visual only, on purpose. Unlike `publishPlacementSurface`, this never moves the plane that
// `useGridEvents` raycasts: a garden tool hovering a low point must not leave the editor's
// pointer plane hanging at that height, or a ray aimed uphill can miss it and the move or click
// is dropped. Garden tools read the pointer from the canvas themselves (`installSiteGroundInput`).

const cursor = new Vector3()
let active = false

export function publishGroundGridCursor(x: number, y: number, z: number): void {
  cursor.set(x, y, z)
  active = true
}

export function clearGroundGridCursor(): void {
  active = false
}

/**
 * The shortest step the ground lattice can shift by while every cell line and section line stays
 * where it was: the least common multiple of the two spacings (e.g. 3 for 0.3 m cells in 1 m
 * sections). Null when they share none within a sensible range, so the caller keeps the lattice
 * at its origin.
 */
export function groundLatticeStep(cellSize: number, sectionSize: number): number | null {
  if (!(cellSize > 0 && sectionSize > 0)) return null
  const tolerance = 1e-6 * Math.max(cellSize, sectionSize)
  for (let cells = 1; cells <= 1000; cells++) {
    const step = cells * cellSize
    const sections = Math.round(step / sectionSize)
    if (sections >= 1 && Math.abs(step - sections * sectionSize) <= tolerance) return step
  }
  return null
}

/** The last published landing point, or null. The vector is reused: read it within the frame. */
export function getGroundGridCursor(): Vector3 | null {
  return active ? cursor : null
}
