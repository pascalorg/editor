import type { AnyNode, AnyNodeId } from '@pascal-app/core'
import { Box3, type Mesh, type Object3D, Vector3 } from 'three'
import { create } from 'zustand'

/**
 * Isolated painting: the user picks one object, everything else hides, and the
 * camera looks at it square-on from one of its own sides. The sides follow the
 * object's own orientation (a wall's face, an item's front), not the plan axes,
 * so an angled wall reads flat from Front exactly as a straight one does.
 */
export type PaintIsolationView = 'front' | 'back' | 'left' | 'right' | 'top'

export const PAINT_ISOLATION_VIEWS: PaintIsolationView[] = ['front', 'back', 'left', 'right', 'top']

type PaintIsolationState = {
  /** Isolated painting is chosen; with no `targetId` the next click picks the object. */
  enabled: boolean
  targetId: AnyNodeId | null
  view: PaintIsolationView
  /** Bumps on every view request, so asking for the current view again re-frames it. */
  viewRequest: number
  setEnabled: (enabled: boolean) => void
  setTarget: (id: AnyNodeId | null) => void
  setView: (view: PaintIsolationView) => void
}

export const usePaintIsolation = create<PaintIsolationState>((set) => ({
  enabled: false,
  targetId: null,
  view: 'front',
  viewRequest: 0,
  setEnabled: (enabled) => set({ enabled, targetId: null }),
  setTarget: (targetId) =>
    set((state) => ({ targetId, view: 'front', viewRequest: state.viewRequest + 1 })),
  setView: (view) => set((state) => ({ view, viewRequest: state.viewRequest + 1 })),
}))

/** Isolated painting is on and waiting for the click that picks its object. */
export function paintIsolationAwaitingTarget(): boolean {
  const { enabled, targetId } = usePaintIsolation.getState()
  return enabled && targetId === null
}

/** Leaving paint mode lets the object go (the camera returns); the choice of mode stays. */
export function releasePaintIsolationTarget(): void {
  if (usePaintIsolation.getState().targetId !== null) usePaintIsolation.setState({ targetId: null })
}

/**
 * The object's own facing, as a yaw about +Y: the direction its front looks.
 * A wall's front is the +normal side of start → end (its geometry is built in
 * plan coordinates, so its group carries no rotation); anything else faces
 * along its local +Z, read off the rendered object so parents' turns count.
 */
export function paintIsolationYaw(node: AnyNode | undefined, object: Object3D): number {
  if (node?.type === 'wall' && 'start' in node && 'end' in node) {
    const [sx, sz] = node.start as [number, number]
    const [ex, ez] = node.end as [number, number]
    const dx = ex - sx
    const dz = ez - sz
    // The normal perp(end - start) = (-dz, dx), as a yaw: atan2(x, z).
    if (dx !== 0 || dz !== 0) return Math.atan2(-dz, dx)
  }
  object.updateWorldMatrix(true, false)
  const forward = new Vector3(0, 0, 1).transformDirection(object.matrixWorld)
  return Math.atan2(forward.x, forward.z)
}

const corner = new Vector3()

/**
 * The object's bounds in its own frame (turned by `yaw` about +Y): centre in
 * world space, size along its width (x), height (y) and depth (z).
 */
export function paintIsolationBounds(
  object: Object3D,
  yaw: number,
): { center: Vector3; size: Vector3 } | null {
  const cos = Math.cos(-yaw)
  const sin = Math.sin(-yaw)
  const local = new Box3()
  object.updateWorldMatrix(true, true)
  object.traverse((child) => {
    const mesh = child as Mesh
    if (!mesh.isMesh || !mesh.geometry) return
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
    const box = mesh.geometry.boundingBox
    if (!box || box.isEmpty()) return
    for (let i = 0; i < 8; i++) {
      corner
        .set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
        .applyMatrix4(mesh.matrixWorld)
      // Into the object's frame: undo its yaw.
      local.expandByPoint(
        new Vector3(corner.x * cos + corner.z * sin, corner.y, -corner.x * sin + corner.z * cos),
      )
    }
  })
  if (local.isEmpty()) return null
  const c = local.getCenter(new Vector3())
  const size = local.getSize(new Vector3())
  // Back to world: redo the yaw.
  const center = new Vector3(
    c.x * Math.cos(yaw) + c.z * Math.sin(yaw),
    c.y,
    -c.x * Math.sin(yaw) + c.z * Math.cos(yaw),
  )
  return { center, size }
}

/**
 * Where the camera sits for a view: a unit direction from the object's centre,
 * and which of its extents fill the screen's width and height and how deep it is.
 */
export function paintIsolationViewDirection(
  view: PaintIsolationView,
  yaw: number,
  size: Vector3,
): { direction: Vector3; width: number; height: number; depth: number } {
  const side = (turn: number) =>
    new Vector3(Math.sin(yaw + turn), 0, Math.cos(yaw + turn))
  switch (view) {
    case 'front':
      return { direction: side(0), width: size.x, height: size.y, depth: size.z }
    case 'back':
      return { direction: side(Math.PI), width: size.x, height: size.y, depth: size.z }
    case 'right':
      return { direction: side(Math.PI / 2), width: size.z, height: size.y, depth: size.x }
    case 'left':
      return { direction: side(-Math.PI / 2), width: size.z, height: size.y, depth: size.x }
    case 'top': {
      // Straight down, nudged toward the front so the screen's "up" is the
      // object's back: the top view keeps the object's own orientation.
      const nudge = side(0).multiplyScalar(0.001)
      return {
        direction: new Vector3(nudge.x, 1, nudge.z).normalize(),
        width: size.x,
        height: size.z,
        depth: size.y,
      }
    }
  }
}
