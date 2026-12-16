import type { AnyNode, AnyNodeId } from '../schema/types'
import type {
  Cursor,
  EditorApi,
  HandleAnchor,
  HandleAxis,
  HandleDecoration,
  HandleDescriptor,
  HandleDragModifiers,
  HandlePlacement,
  HandlePortal,
  HandlePortalTarget,
  HandlePreviewSession,
  HandleTarget,
} from './handles'
import type { SceneApi } from './types'

/** Plugin API v1 input. Registry consumers only receive canonical descriptors. */
export type LinearResizeHandle<N> = {
  kind: 'linear-resize'
  /** Local resize axis. */
  axis: HandleAxis
  /** Local drag direction when the edited dimension follows a rotated path. */
  dragAxis?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
  /** Arrow and clearance direction. Drag growth remains controlled by `anchor`. */
  direction?: 1 | -1
  anchor: HandleAnchor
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
   * Optional committed-write hook. The generic handle renderer previews the
   * selected node with the `apply` patch during drag; on release it normally
   * writes that patch back to the same node. Composite nodes can override the
   * final write here to fan the resize out to siblings / parents while keeping
   * the handle UI generic.
   */
  commit?: (node: N, patch: Partial<N>, sceneApi: SceneApi, modifiers?: HandleDragModifiers) => void
  /** Prepare without writing, before history resumes; null rejects, a closure commits the plan. */
  prepareCommit?: (
    node: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => (() => void) | null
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
  overrideTarget?: (node: N, sceneApi: SceneApi) => AnyNodeId | undefined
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
  shape?: 'arrow' | 'tracker'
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
   * hidden until the user clicks the {@link LatchHandle} cube declaring the
   * same `group` name; clicking the cube again hides it. Lets a node keep a
   * dense cluster (e.g. a dormer's window width/height arrows) collapsed
   * behind a single grip until the user opts in. The latch state is local to
   * the selection and resets when the node is deselected.
   */
  latchGroup?: string
}

export type RadialResizeHandle<N> = {
  kind: 'radial-resize'
  axis: HandleAxis
  currentValue: (node: N) => number
  apply: (node: N, newValue: number, sceneApi: SceneApi) => Partial<N>
  prepareCommit?: (
    node: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => (() => void) | null
  min?: number | ((node: N, sceneApi: SceneApi) => number)
  max?: number | ((node: N, sceneApi: SceneApi) => number)
  placement: HandlePlacement<N>
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
  /** Optional visual guide shown while the arrow is hovered or dragging. */
  decoration?: HandleDecoration<N>
}

export type CornerRadiusHandle<N> = {
  kind: 'corner-radius'
  corner: readonly [x: -1 | 1, y: -1 | 1]
  width: (node: N) => number
  height: (node: N) => number
  currentValue: (node: N) => number
  max: number | ((node: N, sceneApi: SceneApi) => number)
  apply: (
    node: N,
    newValue: number,
    sceneApi: SceneApi,
    modifiers: HandleDragModifiers,
  ) => Partial<N>
  createPreview?: (node: N) => HandlePreviewSession<N>
  visible?: (node: N, sceneApi: SceneApi) => boolean
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
}

export type ArcResizeHandle<N = any> = {
  kind: 'arc-resize'
  /**
   * Marks the drag mode. Only 'angular' uses the polar plane renderer;
   * 'radial' and 'vertical' degenerate to `linear-resize` (axis 'x' /
   * 'y') so descriptors should prefer that for those cases.
   */
  axis: 'angular'
  /** Optional metadata for descriptors that bundle two handles per kind. */
  end?: 'start' | 'end'
  apply: (initialNode: N, delta: number, sceneApi: SceneApi) => Partial<N>
  prepareCommit?: (
    node: N,
    patch: Partial<N>,
    sceneApi: SceneApi,
    modifiers?: HandleDragModifiers,
  ) => (() => void) | null
  visible?: (node: N, sceneApi: SceneApi) => boolean
  placement: HandlePlacement<N>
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

export type EndpointMoveHandle<N> = {
  kind: 'endpoint-move'
  endpoint: 'start' | 'end'
  placement: HandlePlacement<N>
  /** Called with the world-space hit on the ground plane. */
  apply: (node: N, worldPoint: readonly [number, number, number], sceneApi: SceneApi) => Partial<N>
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
}

export type TapActionHandle<N = any> = {
  kind: 'tap-action'
  placement: HandlePlacement<N>
  /**
   * Dispatched on pointer-down. Use scene/editor APIs to read state +
   * trigger the desired action.
   */
  onActivate: (node: N, scene: SceneApi, editor: EditorApi) => void
  /**
   * Visual override; defaults to the standard chevron arrow. `'move-cross'`
   * reuses the 4-way move cross — a tap-to-engage grip that hands the node to
   * its move tool (via `onActivate`) instead of running the generic translate
   * drag, so the move tool's own preview / ticker feedback shows up.
   */
  shape?: 'arrow' | 'corner-picker' | 'move-cross'
  /**
   * `shape: 'corner-picker'` only — render the disc and its outer ring as a
   * circle instead of the default hexagon.
   */
  round?: boolean
  /**
   * Required when `shape: 'corner-picker'` — controls the dashed leader's
   * vertical extent. Pure callback so the descriptor doesn't need to
   * import 3D libs.
   */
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

export type TranslateHandle<N = any> = {
  kind: 'translate'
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
   * `localPos` is the dragged-to position in the node's PARENT-local frame,
   * with the two in-plane axes already grid-snapped (if `snapExtents` is set)
   * and the off-plane axis pinned to its drag-start value. Return the patch
   * that writes it to the node's position field.
   */
  apply: (
    initialNode: N,
    localPos: readonly [number, number, number],
    sceneApi: SceneApi,
  ) => Partial<N>
  /**
   * Optional grid-snap footprint for the two in-plane axes, in order
   * `[alongX, alongOther]` — `alongOther` is Z for the 'horizontal' plane and
   * Y for 'node-normal'. Used to align the node's edges to the grid (rotation-
   * aware: swap the pair at 90°). Omit / return null for free movement.
   * `sceneApi` is supplied for composite nodes whose footprint depends on
   * children, such as straight stairs.
   */
  snapExtents?: (node: N, sceneApi: SceneApi) => readonly [number, number] | null
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
}

export type LatchHandle<N = any> = {
  kind: 'latch'
  /** The `latchGroup` name whose arrows this cube reveals / hides. */
  group: string
  placement: HandlePlacement<N>
  portal?: HandlePortal
  portalTarget?: HandlePortalTarget<N>
}

export type LegacyHandleDescriptor<N = any> =
  | LinearResizeHandle<N>
  | RadialResizeHandle<N>
  | CornerRadiusHandle<N>
  | ArcResizeHandle<N>
  | EndpointMoveHandle<N>
  | TapActionHandle<N>
  | TranslateHandle<N>
  | LatchHandle<N>

export type HandleInput<N = any> = HandleDescriptor<N> | LegacyHandleDescriptor<N>
export type HandleListInput<N> =
  | HandleInput<N>[]
  | ((node: N, sceneApi?: SceneApi, target?: HandleTarget) => HandleInput<N>[])
