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

/** The last published landing point, or null. The vector is reused: read it within the frame. */
export function getGroundGridCursor(): Vector3 | null {
  return active ? cursor : null
}
