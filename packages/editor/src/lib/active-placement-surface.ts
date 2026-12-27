import { Vector3 } from 'three'

// The surface the active placement/move ghost is currently snapped to: a contact
// point (world space) and the surface's outward unit normal. Published each frame
// by the placement tools (the item coordinator + the drawn-kind tools) and read
// by the grid so its snap patch sits at the ghost's height AND orients to the
// surface — horizontal on a floor / shelf top, vertical in a wall plane.
//
// A plain module singleton (not a store): both writer and reader run inside
// `useFrame`, so reactivity would only add overhead. The vectors are reused, so
// readers must consume them within the same frame.
export type PlacementSurface = {
  point: Vector3
  /** Optional stable origin for the construction lattice. */
  anchor?: Vector3
  normal: Vector3
  /** Optional world-space chart tangent axes so oriented grids align with the placement lattice. */
  tangentU?: Vector3
  tangentV?: Vector3
  projection: 'surface' | 'fixed-plane'
}

const surface: PlacementSurface = {
  point: new Vector3(),
  anchor: new Vector3(),
  normal: new Vector3(0, 1, 0),
  projection: 'surface',
}
let active = false

export function publishPlacementSurface(
  point: Vector3,
  normal: Vector3,
  projection: PlacementSurface['projection'] = 'surface',
  anchor?: Vector3,
  tangentU?: Vector3,
  tangentV?: Vector3,
): void {
  surface.point.copy(point)
  if (anchor) {
    surface.anchor ??= new Vector3()
    surface.anchor.copy(anchor)
  } else {
    surface.anchor = undefined
  }
  surface.normal.copy(normal)
  if (tangentU) {
    surface.tangentU ??= new Vector3()
    surface.tangentU.copy(tangentU)
  } else {
    surface.tangentU = undefined
  }
  if (tangentV) {
    surface.tangentV ??= new Vector3()
    surface.tangentV.copy(tangentV)
  } else {
    surface.tangentV = undefined
  }
  surface.projection = projection
  active = true
}

export function clearPlacementSurface(): void {
  active = false
}

export function getPlacementSurface(): PlacementSurface | null {
  return active ? surface : null
}

const HORIZONTAL_NORMAL_TOLERANCE = 1e-5

export function usesOrientedPlacementPlane(normal: Vector3): boolean {
  const length = normal.length()
  if (length < 1e-8) return false
  return Math.abs(normal.y) / length < 1 - HORIZONTAL_NORMAL_TOLERANCE
}
