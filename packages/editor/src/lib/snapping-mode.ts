import type { SnapProfile } from '@pascal-app/core'
import {
  GROUP_MOVE_DRAG_LABEL,
  GROUP_ROTATE_DRAG_LABEL,
  ROTATE_HANDLE_DRAG_LABEL,
} from './contextual-help'

/**
 * Snapping mode is a single global, user-cyclable control that maps onto the
 * two pre-existing snap knobs (`gridSnapStep` grid snap + `magneticSnap`).
 * Each context chooses its own default. Item movement defaults to magnetic
 * alignment so a picked-up group catches neighboring geometry; grid and off
 * remain explicit alternatives in the contextual chip.
 */
export type SnappingMode = 'grid' | 'lines' | 'angles' | 'off'

export const SNAPPING_MODES: SnappingMode[] = ['grid', 'lines', 'angles', 'off']

export const DEFAULT_SNAPPING_MODE: SnappingMode = 'grid'

export type SnapFlags = {
  grid: boolean
  magnetic: boolean
  angles: boolean
}

/**
 * Pure mapping from the mode enum onto the individual snap knobs. Modes are
 * EXCLUSIVE — each does exactly what its chip label says, one guide at a time,
 * so the HUD is honest:
 *
 * - `grid`   → grid lattice only.
 * - `lines`  → magnetic only: alignment axes + wall corner-join (connectivity
 *   is part of the "lines" magnetic snap, not a separate always-on behaviour).
 * - `angles` → angle lock only (15°/45° rays).
 * - `off`    → nothing snaps (raw cursor).
 */
export function resolveSnapFlags(mode: SnappingMode): SnapFlags {
  switch (mode) {
    case 'grid':
      return { grid: true, magnetic: false, angles: false }
    case 'lines':
      return { grid: false, magnetic: true, angles: false }
    case 'angles':
      return { grid: false, magnetic: false, angles: true }
    case 'off':
      return { grid: false, magnetic: false, angles: false }
  }
}

const SNAPPING_MODE_LABELS: Record<SnappingMode, string> = {
  grid: 'Grid',
  lines: 'Lines',
  angles: 'Angles',
  off: 'Off',
}

export function getSnappingModeLabel(mode: SnappingMode): string {
  return SNAPPING_MODE_LABELS[mode]
}

export function nextSnappingMode(mode: SnappingMode): SnappingMode {
  const index = SNAPPING_MODES.indexOf(mode)
  return SNAPPING_MODES[(index + 1) % SNAPPING_MODES.length] ?? DEFAULT_SNAPPING_MODE
}

// ── Per-context snapping ──────────────────────────────────────────────────────
//
// Snapping is no longer one global value: each *activity* has its own mode set
// and default, because they want different behaviour (drawing a wall wants a
// grid + angle lock; nudging an item wants free movement that only catches on
// alignment lines). The mode is remembered per context and shown live, so it's
// never a silent surprise — it just matches what you're doing.

export type SnapContext = 'wall' | 'item' | 'polygon' | 'rotation'

// The cyclable mode-set for a context (distinct from the node's `SnapProfile`).
type SnapModeSet = { modes: SnappingMode[]; default: SnappingMode }

// `modes[0]` is the cycle's first entry; `default` is what a context starts at.
// The 'wall' set includes angle lock when setting a segment's direction.
// Translating a whole wall, curving it, or drawing/moving a slab can't change an
// angle, so those use the no-angle 'polygon' set.
const SNAP_PROFILES: Record<SnapContext, SnapModeSet> = {
  // Wall / fence drafting + endpoint reshape: direction matters → angle lock.
  wall: { modes: ['grid', 'lines', 'angles', 'off'], default: 'grid' },
  // Item placement / move: magnetic alignment by default; grid is an explicit
  // alternative, and angle lock is meaningless for a footprint.
  item: { modes: ['lines', 'grid', 'off'], default: 'lines' },
  // Structural / surface, no direction to set: slab / ceiling / roof draft+move,
  // whole wall/fence translate, curve reshape, polygon boundary edit. Grid by
  // default, NO angle lock.
  polygon: { modes: ['grid', 'lines', 'off'], default: 'grid' },
  rotation: { modes: ['angles', 'off'], default: 'angles' },
}

export const SNAP_CONTEXTS: SnapContext[] = ['wall', 'item', 'polygon', 'rotation']

export function snappingModesFor(context: SnapContext): SnappingMode[] {
  return SNAP_PROFILES[context].modes
}

export function defaultSnappingModeFor(context: SnapContext): SnappingMode {
  return SNAP_PROFILES[context].default
}

// Cycle within the context's own set (clamps a foreign value to the first entry).
export function cycleSnappingModeIn(context: SnapContext, mode: SnappingMode): SnappingMode {
  const modes = SNAP_PROFILES[context].modes
  const index = modes.indexOf(mode)
  return modes[(index + 1) % modes.length] ?? modes[0] ?? DEFAULT_SNAPPING_MODE
}

// The kind's declared `snapProfile` (from the registry) → the active mode-set
// context. The only behaviour difference is the angle lock, which a `structural`
// kind gets while SETTING DIRECTION (drafting a run/polygon, dragging an endpoint
// or a polygon vertex) — never while translating or curving. A node with no
// declared profile has no snapping UI (chip) yet — returns null.
function contextForProfile(
  profile: SnapProfile | undefined,
  directionSetting: boolean,
): SnapContext | null {
  if (profile === 'item') return 'item'
  if (profile === 'structural') return directionSetting ? 'wall' : 'polygon'
  return null
}

// Tools that are not registered node kinds (no `snapProfile` to look up) but
// still place a whole footprint — the host app's room-preset stamp. A stamp is
// a whole-footprint translate: no direction to set → the no-angle 'polygon'
// set. Without an entry here the tool has no snap context at all, so Shift
// cycling and the HUD chip stay dead while it drives placement.
const TOOL_SNAP_CONTEXTS: Record<string, SnapContext> = { room: 'polygon' }

/**
 * The active snapping context, derived from what the user is doing — fully
 * node-declared: the kind's `snapProfile` (looked up via the injected
 * `profileOf`) supplies the data, and this maps (profile × action) to the
 * mode-set. No per-kind switch lives here. `profileOf` is injected so this stays
 * pure + testable and `snapping-mode` need not import the registry.
 *
 * Prefers the authoritative interaction scope; falls back to the build tool
 * because the `drafting` scope isn't wired yet (wall/slab draw runs idle).
 * Returns null when nothing snappable is active → no chip, safe-default snap.
 */
export function snapContextOf(args: {
  scope: {
    kind: string
    nodeType?: string
    reshape?: string
    nodeId?: string
    tool?: string
    handle?: string
    operator?: string
    directional?: boolean
  }
  mode: string
  tool: string | null
  profileOf: (typeOrTool: string) => SnapProfile | undefined
  profileOfNode?: (nodeId: string) => SnapProfile | undefined
  // Whether drafting a kind sets a direction (angle-lock meaningful). Injected
  // like `profileOf` so `snapping-mode` need not import the registry; defaults
  // to `true` (the structural draw default) when not supplied.
  draftDirectionalOf?: (typeOrTool: string) => boolean
  // The paint tool's region sub-mode draws lines and boxes on a surface: the
  // no-angle 'polygon' set (grid / lines / off), idle or mid-gesture.
  paintRegion?: boolean
}): SnapContext | null {
  const { scope, mode, tool, profileOf, profileOfNode, draftDirectionalOf, paintRegion } = args
  if (paintRegion && mode === 'material-paint') return 'polygon'
  // The group-move gizmo translates the whole selection — same no-angle
  // treatment as a single-node move, so Shift cycles the 'item' modes and the
  // HUD shows the item snapping chips for the drag.
  if (scope.kind === 'handle-drag' && scope.handle === GROUP_MOVE_DRAG_LABEL) {
    return 'item'
  }
  switch (scope.kind) {
    // Dividing a room draws a segment like a wall draft: same modes, same keys.
    case 'room-divide':
      return 'wall'
    case 'mesh-editing':
      return scope.nodeId
        ? contextForProfile(profileOfNode?.(scope.nodeId), scope.operator === 'rotate')
        : null
    case 'handle-drag':
      if (scope.handle === ROTATE_HANDLE_DRAG_LABEL || scope.handle === GROUP_ROTATE_DRAG_LABEL)
        return 'rotation'
      return scope.nodeId
        ? contextForProfile(profileOfNode?.(scope.nodeId), scope.directional ?? false)
        : null
    case 'placing':
    case 'moving':
      // A whole-node translate never sets direction → no angle.
      return scope.nodeType ? contextForProfile(profileOf(scope.nodeType), false) : null
    case 'reshaping':
      // Dragging a wall ENDPOINT sets the segment's direction → angle-bearing
      // 'wall'. Curving, and polygon vertex/edge edits (boundary / hole), don't
      // — they use the no-angle 'polygon' set (grid / lines / off).
      return scope.reshape === 'endpoint' ? 'wall' : 'polygon'
    case 'drafting':
      return scope.tool
        ? contextForProfile(profileOf(scope.tool), draftDirectionalOf?.(scope.tool) ?? true)
        : null
    default:
      return mode === 'build' && tool
        ? (TOOL_SNAP_CONTEXTS[tool] ??
            contextForProfile(profileOf(tool), draftDirectionalOf?.(tool) ?? true))
        : null
  }
}
