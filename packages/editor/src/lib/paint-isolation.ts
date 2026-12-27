import {
  type AnyNode,
  type AnyNodeId,
  intersection,
  isFloorPlate,
  isNativeSlab,
  type MultiPolygon,
  pointInPolygon2D,
  roomFloorElevation,
  type SlabNode,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { isTypingTarget } from '@pascal-app/viewer'
import { Box3, type Camera, type Mesh, type Object3D, Vector3 } from 'three'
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
  // Choosing the mode already on keeps its object: the control reports a
  // re-click on the selected option too, which must not let the object go.
  setEnabled: (enabled) =>
    set((state) => (state.enabled === enabled ? {} : { enabled, targetId: null })),
  setTarget: (targetId) =>
    set((state) => ({ targetId, view: 'front', viewRequest: state.viewRequest + 1 })),
  setView: (view) => set((state) => ({ view, viewRequest: state.viewRequest + 1 })),
}))

/**
 * The isolated object gone from the scene (deleted, or undone away): let it go
 * and wait for the next pick. Kept, the viewer would isolate a node that no
 * longer exists, which hides everything.
 */
export function releaseMissingPaintIsolationTarget(): void {
  const { targetId } = usePaintIsolation.getState()
  // One indexed lookup: reading `nodes` here would enumerate the scene on every write.
  if (targetId !== null && !useScene.document.get(targetId)) {
    usePaintIsolation.getState().setTarget(null)
  }
}

useScene.subscribe(() => releaseMissingPaintIsolationTarget())

/** Back to regular painting with nothing isolated, as a new project starts. */
export function resetPaintIsolation(): void {
  const { enabled, targetId, view } = usePaintIsolation.getState()
  if (enabled || targetId !== null || view !== 'front')
    usePaintIsolation.setState({ enabled: false, targetId: null, view: 'front' })
}

/** Isolated painting is on and waiting for the click that picks its object. */
export function paintIsolationAwaitingTarget(): boolean {
  const { enabled, targetId } = usePaintIsolation.getState()
  return enabled && targetId === null
}

/**
 * Whether what isolation shows changed: turned on or off (even before an
 * object is picked, the next click is about to hide the rest), or another
 * object taken. A paint draft begun under the old boundary must not finish
 * under the new one. A change of view alone keeps it.
 */
export function paintIsolationBoundaryChanged(
  state: { enabled: boolean; targetId: AnyNodeId | null },
  previous: { enabled: boolean; targetId: AnyNodeId | null },
): boolean {
  return state.enabled !== previous.enabled || state.targetId !== previous.targetId
}

/** The rendered root of the isolated object, while one is isolated and mounted. */
export function isolatedPaintObject(): Object3D | null {
  const { targetId } = usePaintIsolation.getState()
  return targetId ? (sceneRegistry.nodes.get(targetId) ?? null) : null
}

/**
 * Whether paint may reach `id`: always without isolation; under it, only what
 * the viewer still shows — the isolated object's rendered subtree (a wall's
 * doors and windows included). Falls back to the scene graph for a node whose
 * object has not mounted.
 */
export function paintIsolationContains(
  id: string,
  nodes: Record<string, AnyNode> = useScene.getState().nodes,
): boolean {
  const { targetId } = usePaintIsolation.getState()
  if (!targetId || id === targetId) return true
  const root = sceneRegistry.nodes.get(targetId)
  const object = sceneRegistry.nodes.get(id)
  if (root && object) {
    for (let at: Object3D | null = object.parent; at; at = at.parent) if (at === root) return true
    return false
  }
  for (let at = nodes[id]?.parentId; at; at = nodes[at]?.parentId ?? null)
    if (at === targetId) return true
  return false
}

/** The paint targets that stay inside the isolation boundary. */
export function withinPaintIsolation<T extends { nodeId: string }>(targets: T[]): T[] {
  if (usePaintIsolation.getState().targetId === null) return targets
  const nodes = useScene.getState().nodes
  return targets.filter((target) => paintIsolationContains(target.nodeId, nodes))
}

/**
 * The scopes a hovered surface may offer under isolation: those whose whole
 * spread stays inside it. "All matching" with its other copy hidden, or
 * "Whole room" reaching hidden walls, is not offered — the click then paints
 * no more than what the user can see.
 */
export function isolatedPaintScopes<Scope extends string>(
  scopes: Scope[],
  targetsFor: (scope: Scope) => Array<{ nodeId: string }>,
): Scope[] {
  if (usePaintIsolation.getState().targetId === null) return scopes
  return scopes.filter((scope) => {
    const targets = targetsFor(scope)
    return withinPaintIsolation(targets).length === targets.length
  })
}

/** Within this, a plate's top and a room's floor are the same height. */
const FLOOR_ELEVATION_TOLERANCE = 1e-3

/**
 * The isolated slab, when it is the surface that draws `room`'s floor regions:
 * a floor plate of the room's level that carries the room, at the room's floor
 * height. A hand-drawn slab draws no room finish, and a plate above or below
 * the room's floor is another surface, so a region painted "on" either would
 * land on the hidden room and leave the visible slab unchanged.
 */
function isolatedRoomPlate(
  room: { zoneId: string; levelId: string; ceilingId?: string },
  targetId: AnyNodeId,
  nodes: Record<string, AnyNode>,
): SlabNode | null {
  if (room.ceilingId !== undefined) return null
  const target = nodes[targetId]
  if (
    !isNativeSlab(target) ||
    target.parentId !== room.levelId ||
    !isFloorPlate(target) ||
    target.recessed ||
    !target.zoneIds?.includes(room.zoneId)
  )
    return null
  const floor = roomFloorElevation(nodes, room.zoneId)
  return Math.abs(target.elevation - floor) <= FLOOR_ELEVATION_TOLERANCE ? target : null
}

/**
 * Whether a floor or ceiling region at plan `point` stays inside isolation:
 * its ceiling or room is the isolated object (or under it), or the isolated
 * object is the floor plate that draws the room's floor there (not one of its
 * holes). The 3D pointer
 * checks against the rendered surface instead; this is for the plan, where
 * there is no isolated mesh to aim at.
 */
export function paintIsolationAllowsFloorRegion(
  room: { zoneId: string; levelId: string; ceilingId?: string },
  point: readonly [number, number],
  nodes: Record<string, AnyNode> = useScene.getState().nodes,
): boolean {
  const { targetId } = usePaintIsolation.getState()
  if (!targetId) return true
  if (paintIsolationContains(room.ceilingId ?? room.zoneId, nodes)) return true
  const target = isolatedRoomPlate(room, targetId, nodes)
  return (
    target !== null &&
    pointInPolygon2D([point[0], point[1]], target.polygon) &&
    // An opening in the slab (a stairwell) is not slab: the draft bounds
    // clip it too, so a gesture may not start there.
    !(target.holes ?? []).some((hole) => pointInPolygon2D([point[0], point[1]], hole))
  )
}

/**
 * Where a floor or ceiling paint draft may reach under isolation: the room's
 * whole clear area when the room or ceiling is what is isolated (or nothing
 * is), only the part an isolated floor plate of the room covers, and nothing
 * otherwise. The draft
 * keeps this as its bounds, so its preview, snapping and commit all stop at
 * the isolated surface however far the pointer drags.
 */
export function paintIsolationFloorClear(
  room: { zoneId: string; levelId: string; ceilingId?: string; clear: MultiPolygon },
  nodes: Record<string, AnyNode> = useScene.getState().nodes,
): MultiPolygon {
  const { targetId } = usePaintIsolation.getState()
  if (!targetId || paintIsolationContains(room.ceilingId ?? room.zoneId, nodes)) return room.clear
  const target = isolatedRoomPlate(room, targetId, nodes)
  return target
    ? intersection(room.clear, { outer: target.polygon, holes: target.holes ?? [] })
    : []
}

/** Leaving paint mode lets the object go (the camera returns); the choice of mode stays. */
export function releasePaintIsolationTarget(): void {
  if (usePaintIsolation.getState().targetId !== null) usePaintIsolation.setState({ targetId: null })
}

/**
 * Overlays that close on Escape: dialogs, popovers, menus and listboxes. Not
 * tooltips, nor a hover card marked `data-escape-passthrough` — those never
 * take focus or close on Escape, so deferring to them would leave Escape dead.
 */
const ESCAPE_OVERLAY =
  '[role="dialog"]:not([data-escape-passthrough]), [role="alertdialog"], [role="menu"], [role="listbox"]'

/**
 * Whether an overlay is open: not one on its way out (a closed dialog stays in
 * the page while its exit animation runs) nor one mounted but not shown.
 */
function overlayOpen(overlay: Element): boolean {
  if (overlay.getAttribute('data-state') === 'closed') return false
  return overlay.getClientRects().length > 0
}

/**
 * An open dialog, menu or popover owns Escape: it closes that first, and only
 * an Escape with nothing open over the canvas lets the isolated object go.
 */
export function escapeBelongsToOverlay(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true
  const target = event.target as Element | null
  const around = target?.closest?.(ESCAPE_OVERLAY)
  if (around && overlayOpen(around)) return true
  return Array.from(document.querySelectorAll(ESCAPE_OVERLAY)).some(overlayOpen)
}

/**
 * Escape lets the isolated object go (the camera returns), ahead of the
 * editor's other Escape handling. Bound for the whole paint session, not by
 * the paint panel: closed, the panel must not leave isolation without a way out.
 * A paint draft in progress (a rectangle being dragged, a shape being drawn)
 * goes first: Escape cancels only that, through the editor's own cancel.
 */
export function bindPaintIsolationEscape(
  target: EventTarget,
  draftActive: () => boolean,
): () => void {
  const onKeyDown = (event: Event) => {
    const key = event as KeyboardEvent
    if (key.key !== 'Escape' || usePaintIsolation.getState().targetId === null) return
    if (isTypingTarget(key.target) || escapeBelongsToOverlay(key) || draftActive()) return
    key.preventDefault()
    // Immediate: other capture listeners on the window (the panel's own
    // Escape) would otherwise still run, and see isolation already over.
    key.stopImmediatePropagation()
    usePaintIsolation.getState().setTarget(null)
  }
  target.addEventListener('keydown', onKeyDown, true)
  return () => target.removeEventListener('keydown', onKeyDown, true)
}

/**
 * The object's own facing, as a yaw about +Y in world space: the direction its
 * front looks, its local +Z read off the rendered object so every parent's
 * turn counts (a rotated building or level). A wall is no exception: its mesh
 * is turned along start → end, so its +Z is the front face's normal already —
 * deriving that normal from the plan endpoints as well would turn it twice.
 */
export function paintIsolationYaw(object: Object3D): number {
  object.updateWorldMatrix(true, false)
  const forward = new Vector3(0, 0, 1).transformDirection(object.matrixWorld)
  return Math.atan2(forward.x, forward.z)
}

/**
 * The zoom to put back when isolation ends, or null to leave the camera's own.
 * A zoom belongs to its projection: orthographic zoom is scale, perspective
 * zoom narrows the field of view. Switched between the two while isolated, the
 * saved one would be wrong on the other camera, which keeps the zoom it has.
 */
export function paintIsolationRestoreZoom(
  saved: { zoom: number; orthographic: boolean },
  camera: Camera & { zoom: number },
): number | null {
  const orthographic = (camera as { isOrthographicCamera?: boolean }).isOrthographicCamera === true
  if (orthographic !== saved.orthographic || camera.zoom === saved.zoom) return null
  return saved.zoom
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
  const addMesh = (child: Object3D) => {
    const mesh = child as Mesh
    if (!mesh.isMesh || !mesh.geometry) return
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
    const box = mesh.geometry.boundingBox
    if (!box || box.isEmpty()) return
    for (let i = 0; i < 8; i++) {
      corner
        .set(
          i & 1 ? box.max.x : box.min.x,
          i & 2 ? box.max.y : box.min.y,
          i & 4 ? box.max.z : box.min.z,
        )
        .applyMatrix4(mesh.matrixWorld)
      // Into the object's frame: undo its yaw.
      local.expandByPoint(
        new Vector3(corner.x * cos + corner.z * sin, corner.y, -corner.x * sin + corner.z * cos),
      )
    }
  }
  // Only what draws: a hidden helper, collider or alternate part (a joint
  // tree's idle split) must not pull the camera back. The object's own flag is
  // left out: it may be hidden by its level while being isolated.
  const addVisible = (node: Object3D) => {
    addMesh(node)
    for (const child of node.children) if (child.visible) addVisible(child)
  }
  addVisible(object)
  // Nothing drawn yet: frame on every mesh rather than not at all.
  if (local.isEmpty()) object.traverse(addMesh)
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
  const side = (turn: number) => new Vector3(Math.sin(yaw + turn), 0, Math.cos(yaw + turn))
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
