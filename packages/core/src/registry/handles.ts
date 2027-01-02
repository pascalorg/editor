import type { NodePatch } from '../lib/structure-kernel'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneApi } from './types'

/**
 * Editor-facing verbs that handle descriptors can invoke.
 *
 * Parallel to {@link SceneApi} but exposes EDITOR state mutations (move
 * tools, endpoint dragging, etc.) instead of scene-data writes. Descriptors
 * receive a concrete implementation from the editor at drag time — `core`
 * only carries the interface so node definitions can call into editor
 * affordances without importing the editor package.
 *
 * Minimal verb set today; grow it as new descriptor variants land
 * (engageCurve for wall/fence curving, etc.).
 */
export type EditorApi = {
  /** The pointer event a handle was pressed with. */
  press?: { pointerId?: number; pointerType?: string; button?: number; target?: unknown }
  /**
   * Hand the node to its registered move tool (the same path the floating
   * menu's Move icon uses). Implementations clear any in-progress endpoint
   * or curving state so the move starts from a clean slate.
   */
  engageMove: (node: AnyNode) => void
  /**
   * Like {@link engageMove}, but for a press-drag gizmo: the move commits on
   * pointer-release instead of waiting for a click, so the on-canvas move cross
   * behaves as press-drag-release while still showing the placement preview.
   */
  engageMoveDrag: (node: AnyNode) => void
  /**
   * Starts the kind's own 'endpoint' reshape (`def.affordanceTools.endpoint`). No-op without one.
   * @deprecated Give the kind a point handle: the drag then needs no tool.
   */
  engageEndpointMove: (node: AnyNode, endpoint: 'start' | 'end') => void
  /**
   * Starts the kind's own 'control-point' reshape. No-op without its tool.
   * @deprecated Give the kind a point handle: the drag then needs no tool.
   */
  engageControlPointMove: (node: AnyNode, index: number) => void
  /**
   * Starts the kind's own 'tangent' reshape. No-op without its tool.
   * @deprecated Give the kind a point handle: the drag then needs no tool.
   */
  engageTangentMove: (node: AnyNode, index: number, side: 'in' | 'out') => void
}

/** `host`: the node draws nothing of its own, and its handles stand in what it is in. */
export type HandlePortal = 'self' | 'parent' | 'grandparent' | 'host'

export type HandlePortalTarget<N> = (node: N, sceneApi: SceneApi) => AnyNodeId | null | undefined

export type HandleAxis = 'x' | 'y' | 'z'

export type HandleAnchor = 'center' | 'min' | 'max'

/** What is held during a tick of a handle's drag, beside where the pointer is. */
export type HandleDragModifiers = {
  readonly altKey: boolean
  readonly shiftKey?: boolean
  /** Held during the tick, for an extent that opts into resizing about its center (`centerResize`). */
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  /**
   * The line of sight through the pointer, in the node's parent frame: what slides on a wall reads
   * its height there from it. None on the plan.
   */
  readonly ray?: { readonly origin: readonly number[]; readonly direction: readonly number[] }
  /** The drag is on the plan: nobody sees a height there, so nothing may change one. */
  readonly inPlan?: boolean
}

export type HandlePreviewSession<N> = {
  preview: (patch: Partial<N>) => void
  commit: (patch?: Partial<N>) => void
  cancel: () => void
}

/** 3D position + rotation of the arrow in its portal target's local space. */
export type HandlePlacement<N> = {
  /**
   * `sceneApi` is supplied so descriptors that depend on cross-node state
   * (elevator height resolving level entries, future cross-kind handles)
   * can compute placement against the live scene. Existing descriptors
   * that only need `node` can ignore the second argument.
   */
  position: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
  /** Optional Y rotation (radians). Defaults to 0. */
  rotationY?: (node: N, sceneApi: SceneApi) => number
}

export type Cursor = 'ew-resize' | 'ns-resize' | 'move' | 'grab' | 'grabbing'

/**
 * Visual decoration shown alongside a handle while the user is hovering
 * or dragging it. Today: a thin horizontal ring at a node-local radius —
 * the curved-stair width / inner-radius arrows use this to trace the
 * outer rim / inner pillar so the user sees what the drag affects.
 *
 * Pure data: the editor's arrow renderer reads it and mounts the visual.
 */
export type HandleDecoration<N> = {
  kind: 'ring'
  /** Node-local radius of the ring (XZ plane). */
  radius: (node: N, sceneApi: SceneApi) => number
  /** Node-local Y of the ring. Defaults to 0. */
  y?: (node: N) => number
  /** Node-local center of the ring. Defaults to the node origin. */
  center?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
}

export type ExtentHandle<N> = {
  kind: 'extent'
  planProjection?: 'auto' | 'omit'
  field?: string
  step?: number
  /** Local resize axis. */
  axis: HandleAxis
  /** Local drag direction when the edited dimension follows a rotated path. */
  dragAxis?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
  /** Arrow and clearance direction. Drag growth remains controlled by `anchor`. */
  direction?: 1 | -1
  anchor?: HandleAnchor
  /**
   * Opt in to resizing about the node's center while Ctrl or Meta is held: the drag value grows
   * twice as fast as the pointer travel (both edges move), and `apply` receives the held
   * modifiers so it keeps the center fixed instead of the anchor edge.
   */
  centerResize?: boolean
  currentValue: (node: N) => number
  apply: (
    node: N,
    newValue: number,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => Partial<N>
  /**
   * Additional live-only patches for geometry owned by related nodes. The
   * editor publishes these during the drag and clears them on release or
   * cancellation; committed scene writes remain the responsibility of
   * `commit` (or the generic selected-node update).
   */
  previewOverrides?: (
    node: N,
    newValue: number,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  /** Optional live-scene visibility gate for context-dependent arrows. */
  visible?: (node: N, sceneApi: SceneApi) => boolean
  /**
   * The whole edit at this value, for an extent whose drag changes more than its own node.
   * Both views show this edit, and a release writes this one and no other.
   */
  plan?: (
    initialNode: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => HandleEditPlan | null
  /** Measures shown beside the drag, each at a point of the node's parent frame. */
  readout?: (
    initialNode: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => readonly HandleReadout[]
  /**
   * Optional committed-write hook. The generic handle renderer previews the
   * selected node with the `apply` patch during drag; on release it normally
   * writes that patch back to the same node. Composite nodes can override the
   * final write here to fan the resize out to siblings / parents while keeping
   * the handle UI generic.
   */
  commit?: (node: N, patch: Partial<N>, sceneApi: SceneApi, modifiers?: HandleDragModifiers) => void
  /**
   * Optional per-tick hook fired while this handle is being dragged, with the
   * live (in-progress, override-merged) node. A pure side-channel for transient
   * feedback — doors/windows use it to publish proximity / sill guides for the
   * edge being resized. The return value is ignored; the resize itself is driven
   * by `apply`.
   */
  onDrag?: (node: N, sceneApi: SceneApi) => void
  /**
   * Cleanup companion to {@link onDrag}. Called for commit, cancellation, and
   * unmount so a descriptor can release transient feedback it owns without the
   * generic renderer knowing which guide store produced it.
   */
  onDragEnd?: (node: N, sceneApi: SceneApi) => void
  /**
   * Cross-node redirect. By default the drag's live override + the
   * committed write both land on the SELECTED node. When this returns
   * another node's id, the editor publishes the override to / commits on
   * THAT node instead (and `apply` should return that node's patch).
   * Used when a node's handle edits a value owned by a sibling — e.g. a
   * downspout's side-move arrows slide its outlet, which lives on the
   * host gutter (`gutter.outlets[].offset`). The selected node is still
   * what `currentValue` / `apply` receive, so the descriptor can read
   * the downspout to find its gutter + outlet.
   */
  target?: (node: N, sceneApi: SceneApi) => AnyNodeId | undefined
  min?: number | ((node: N, sceneApi: SceneApi) => number)
  max?: number | ((node: N, sceneApi: SceneApi) => number)
  /** Snap the resized scalar to the editor's active grid step before apply. */
  gridSnap?: boolean
  /** Kind-owned magnetic snap for the resized scalar, gated by the active snapping mode. */
  magneticSnap?: (node: N, newValue: number, sceneApi: SceneApi) => number
  /**
   * Kind-owned structural connection snap. Unlike alignment snapping, this is
   * active in every snapping mode and is bypassed only by the held Alt force
   * modifier. Use it when the snapped result changes connectivity, such as two
   * lean-to roof edges becoming one continuous run.
   */
  connectionSnap?: (node: N, newValue: number, sceneApi: SceneApi) => number
  placement: HandlePlacement<N> & {
    /**
     * Full XYZ Euler (radians) of the frame the arrow's `axis` lives in, for
     * handles on a tilted sub-frame. Replaces `rotationY`; use it with
     * `dragAxis` so the arrow points where the drag resizes.
     */
    rotation?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
    /** Opt-in minimum center distance from an edge along `direction` (default +1), in scaled arrow units. */
    clearance?: {
      edge: (node: N, sceneApi: SceneApi) => number
      distance: number
    }
  }
  /**
   * Dimension this handle steers (e.g. `'height'`). When set, the editor
   * publishes it to `activeHandleDrag.label` for the duration of the drag
   * so out-of-band overlays (the floating dimension pill) can react, and
   * the handle's own in-world value chip is suppressed to avoid showing
   * the same number twice. Leave unset for handles that keep their inline
   * chip and don't drive any external overlay.
   */
  measureLabel?: string
  /**
   * Defaults to 'self' (arrow lives in the selected node's own mesh).
   * 'parent' uses the parent mesh — used by doors/windows whose handles
   * need to ride the wall's rotation.
   */
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
  cursor?: Cursor
  /** Optional visual guide shown while the arrow is hovered or dragging. */
  decoration?: HandleDecoration<N>
  /**
   * Visual override. Defaults to the standard chevron arrow.
   *
   * `'tracker'` swaps the chevron for a dashed vertical leader + a small
   * cube at `placement.position`. The leader runs from the floor (local
   * y=0) up to the cube; the cube is the drag target and reuses the same
   * linear-resize drag pipeline as the chevron. Intended for vertical
   * height handles where the dashed leader makes the "this is the wall
   * top" relationship readable at a glance — mirrors the `corner-picker`
   * shape on `tap-action` handles but with a draggable cube instead of a
   * one-tap hex disc. Use with `axis: 'y'`; horizontal axes will render
   * the leader vertically and look wrong.
   */
  shape?: 'arrow' | 'tracker' | 'radius'
  corner?: readonly [x: -1 | 1, y: -1 | 1]
  width?: (node: N) => number
  height?: (node: N) => number
  createPreview?: (node: N) => HandlePreviewSession<N>
  /**
   * Optional override for the bottom Y of the tracker leader. Defaults
   * to 0 (floor of the rideObject's local frame). Use when the value
   * being tracked spans a region that doesn't start at the floor — e.g.
   * a chimney's body height runs from the roof deck up to the body top,
   * so the leader should start at the deck plane and not climb through
   * the roof shell below it. Only consulted when `shape === 'tracker'`.
   */
  trackerBaseY?: (node: N, sceneApi: SceneApi) => number
  /**
   * Stand the chevron blade up into the node's facing plane instead of
   * leaving it flat in the local XZ plane. For an `axis: 'x'` handle on a
   * wall-mounted opening (door / window), the local XZ plane is horizontal,
   * so the default blade is seen edge-on from the front — rotating it 90°
   * about its pointing axis lays it in the wall face (local XY) so it reads
   * face-on toward the camera. Chevron shape only; `axis: 'y'` handles are
   * already stood up unconditionally so this is a no-op for them.
   */
  faceNormal?: boolean
  /**
   * Gate this arrow behind a click-to-latch cube. When set, the arrow is
   * hidden until the user clicks the {@link ActionHandle} cube declaring the
   * same `group` name; clicking the cube again hides it. Lets a node keep a
   * dense cluster (e.g. a dormer's window width/height arrows) collapsed
   * behind a single grip until the user opts in. The latch state is local to
   * the selection and resets when the node is deselected.
   */
  latchGroup?: string
  /** The value a double-click takes the handle back to, in one step (a cut corner made whole). */
  reset?: number
}

export type AngleHandle<N = any> = {
  kind: 'angle'
  target?: (node: N, scene: SceneApi) => AnyNodeId | undefined
  planProjection?: 'auto' | 'omit'
  field?: string
  step?: number
  /**
   * Marks the drag mode. Only 'angular' uses the polar plane renderer;
   * 'radial' and 'vertical' degenerate to `linear-resize` (axis 'x' /
   * 'y') so descriptors should prefer that for those cases.
   */
  axis: 'angular'
  /** Optional metadata for descriptors that bundle two handles per kind. */
  end?: 'start' | 'end'
  apply: (initialNode: N, delta: number, sceneApi: SceneApi) => Partial<N>
  /** The committed write, when a turn changes more than the node; as an extent's `commit`. */
  commit?: (node: N, patch: Partial<N>, sceneApi: SceneApi, modifiers?: HandleDragModifiers) => void
  /** The whole edit at this turn, when it changes more than its own node; as an extent's `plan`. */
  plan?: ExtentHandle<N>['plan']
  visible?: (node: N, sceneApi: SceneApi) => boolean
  placement: HandlePlacement<N> & {
    /** Full XYZ Euler (radians) for an arbitrary-axis rotation handle. */
    rotation?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
  }
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
  /** Optional visual guide shown while the arrow is hovered or dragging. */
  decoration?: HandleDecoration<N>
  /**
   * Visual override. Defaults to the standard chevron (used by the
   * stair-sweep extend handles). 'rotate' renders a two-headed curved
   * arrow icon, intended for whole-node rotation handles.
   */
  shape?: 'chevron' | 'rotate'
  /** Disable the default 15° snap for whole-node rotation. */
  continuous?: boolean
  /**
   * Plane the angular drag is measured in:
   *   - 'horizontal' (default): cursor bearing around +Y — whole-node yaw
   *     (floor items, elevator, stair, roof-segment).
   *   - 'node-normal': cursor bearing around the node's local +Z axis, in
   *     the plane perpendicular to it — spins a wall-mounted item flat
   *     against its wall. The descriptor's `apply` writes the roll
   *     component (rotation[2]). The gizmo icon stands up into that plane.
   */
  rotationPlane?: 'horizontal' | 'node-normal'
  /**
   * Node-local spin axis (unit vector) when the rotation plane is neither
   * world-up nor local +Z (e.g. rolling a duct around its run direction or
   * turning a fitting around X/Y/Z). Takes precedence over `rotationPlane`.
   */
  rotationAxis?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
  /** Gate this angle handle behind a click-to-latch cube (`ActionHandle.group`). */
  latchGroup?: string
  /**
   * Pivot point for the angular drag, in the rideObject's local space.
   * The renderer measures cursor angle (atan2 on the drag plane) around
   * this point — descriptors that write `rotation` should anchor it to
   * the node's visual center. Defaults to the rideObject's own origin,
   * which is correct for nodes whose mesh origin coincides with the
   * field they're rotating (roof-segment, elevator). Use this when the
   * node's pose is baked into its geometry (chimney) so the mesh origin
   * sits at the parent frame's origin rather than the rotating shape's
   * center.
   */
  rotationCenter?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
}

/** A measure or a note shown while a handle is dragged. */
export type HandleReadout = { text: string; at: readonly [number, number, number] }

/** One edit at one place of a drag: what is written, and the same edit as it is shown. */
export type HandleEditPlan = {
  changes: {
    create: { node: AnyNode; parentId?: AnyNodeId }[]
    update: { id: AnyNodeId; data: Partial<AnyNode> }[]
    delete: AnyNodeId[]
  }
  /** What nodes already there look like after it. */
  writes: ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  /** What it adds, in the node's parent frame. */
  drafts: readonly AnyNode[]
  /** What the scene itself makes of it, on every storey: rooms, floors and ceilings. */
  rooms?: readonly NodePatch[]
  /** Something it does besides that a person should know of, said beside the pointer. */
  notice?: string | null
  /** Why it stops short of the pointer or cannot be built, said beside the pointer. */
  reason?: string | null
  /** It cannot be built: a release writes nothing. */
  refused?: boolean
}

/**
 * What a point is on the outline or line it belongs to: one of its own points, a place where taking
 * it adds one, or a point of second rank (a tangent's end), drawn small until pointed at.
 */
export type PointRole = 'corner' | 'add' | 'quiet'

export type PointHandle<N = any> = {
  kind: 'point'
  /**
   * Double-click removes a list point while retaining its minimum cardinality. `points` is the list
   * the handles stand on, where the node's own copy of it is derived (see `writes`).
   */
  list?: {
    field: string
    index: number
    minLength: number
    points?: readonly (readonly number[])[]
    /** Points that go when this one is taken away, itself included: those of the curves it ends. */
    along?: readonly number[]
    /** What an outline shaped by hand writes beside its points: it follows nothing else any more. */
    also?: Partial<N>
  }
  /**
   * The field of the closed outline this point shapes. The editor refuses one that crosses itself or
   * encloses nothing: it is shown red, no builder sees it, and it is not written.
   */
  outline?: string
  /** A corner where left out. An `'add'` shows its new point at the press; release alone keeps it. */
  role?: PointRole
  /** `role: 'add'` only: the `field` of the corner it becomes, which is then the one in hand. */
  becomes?: string
  target?: (node: N, scene: SceneApi) => AnyNodeId | undefined
  /** False draws no grip: the node is then picked up by its body, its button or its own handles. */
  visible?: (node: N, sceneApi: SceneApi) => boolean
  planProjection?: 'auto' | 'omit'
  field?: string
  endpoint?: 'start' | 'end'
  placement: HandlePlacement<N>
  /**
   * Plane the drag is constrained to (through the node origin):
   *   - 'horizontal' (default): the ground plane (world-up normal) — slide
   *     across the floor. The free axes are parent-local X / Z.
   *   - 'node-normal': the plane perpendicular to the node's local +Z axis
   *     (its facing direction) — slide across a wall face. The free axes are
   *     parent-local X / Y; depth (Z) stays pinned to the surface.
   */
  plane?: 'horizontal' | 'node-normal'
  /**
   * It moves along one line only, the handle's own X (`placement.rotationY` turns it). A point is
   * drawn as a dot, since it goes anywhere on its plane; with an axis its direction matters, and it
   * is an arrow (the side of an outline, pointing out) or, for a `mover`, a two-headed bar. The
   * framework sets it on a `mover`, with `plane`, from the kind's `placement`.
   */
  axis?: 'x'
  /**
   * `localPos` is the dragged-to position in the node's PARENT-local frame,
   * with the two in-plane axes already grid-snapped (if `snapExtents` is set)
   * and the off-plane axis pinned to its drag-start value. Return the patch
   * that writes it to the node's position field.
   */
  apply: (
    initialNode: N,
    localPos: readonly [number, number, number],
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => Partial<N>
  /**
   * The nodes that own what the point edits, when that is not the selected node: a stair's hole in
   * a slab is its opening's shape. `patch` (from `apply`) then only previews; these writes preview
   * beside it and are what release commits, in one step.
   */
  writes?: (
    initialNode: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  /**
   * The committed write, when a release does more than the drag shows (a wall end dropped on
   * another wall divides that wall); as an extent's `commit`.
   */
  commit?: (node: N, patch: Partial<N>, sceneApi: SceneApi, modifiers?: HandleDragModifiers) => void
  /**
   * The whole edit at this place, for a point whose drag changes more than its own node. Both views
   * show this edit, and a release writes this one and no other.
   */
  plan?: (
    initialNode: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => HandleEditPlan | null
  /** Measures shown beside the drag, each at a point of the node's parent frame. */
  readout?: (
    initialNode: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => readonly HandleReadout[]
  /**
   * Optional grid-snap footprint for the two in-plane axes, in order
   * `[alongX, alongOther]` — `alongOther` is Z for the 'horizontal' plane and
   * Y for 'node-normal'. Used to align the node's edges to the grid (rotation-
   * aware: swap the pair at 90°). Omit / return null for free movement.
   * `sceneApi` is supplied for composite nodes whose footprint depends on
   * children, such as straight stairs.
   */
  snapExtents?: (node: N, sceneApi: SceneApi) => readonly [number, number] | null
  /**
   * The move gizmo: a press hands the node to its registry mover (re-hosting,
   * port and surface snaps, the kind's own plan move) instead of applying a
   * planar position. The framework sets it on the point it draws for movable
   * nodes; `apply` is then not called.
   */
  mover?: true
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
}

export type ActionHandle<N = any> = {
  kind: 'action'
  planProjection?: 'auto' | 'omit'
  group?: string
  placement: HandlePlacement<N>
  /**
   * Dispatched on pointer-down. Use scene/editor APIs to read state +
   * trigger the desired action.
   */
  onActivate?: (node: N, scene: SceneApi, editor: EditorApi) => void
  /**
   * Visual override; defaults to the standard chevron arrow. `'move-cross'`
   * reuses the 4-way move cross — a tap-to-engage grip that hands the node to
   * its move tool (via `onActivate`) instead of running the generic translate
   * drag, so the move tool's own preview / ticker feedback shows up. A
   * `'corner-picker'` is a point that a move takes up: the point control, as a
   * `point` handle's.
   */
  shape?: 'arrow' | 'corner-picker' | 'move-cross'
  /** `shape: 'corner-picker'` only: a corner where left out. */
  role?: Exclude<PointRole, 'add'>
  /** @deprecated A point no longer draws a leader. */
  nodeHeight?: (node: N) => number
  /**
   * `shape: 'move-cross'` only — tilts the flat cross to lie in the right
   * plane. `'horizontal'` (default) leaves it flat on the floor; `'node-normal'`
   * stands it up against the node's facing plane (a wall face).
   */
  plane?: 'horizontal' | 'node-normal'
  visible?: (node: N, sceneApi: SceneApi) => boolean
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
  cursor?: Cursor
}

export type HandleDescriptor<N = any> =
  | PointHandle<N>
  | ExtentHandle<N>
  | AngleHandle<N>
  | ActionHandle<N>

/**
 * Static array, or a function for shape-dependent cases (column
 * crossSection / supportStyle, stair-segment segmentType, etc.).
 */
export type HandleList<N> =
  | HandleDescriptor<N>[]
  | ((node: N, sceneApi?: SceneApi, target?: HandleTarget) => HandleDescriptor<N>[])

/** The selected sub-target (the viewer's `selectedSubId` address), when a kind has them. */
export type HandleTarget = { subId: string | null }
