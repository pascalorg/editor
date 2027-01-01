import type { ComponentType, ReactNode } from 'react'
import type { AnimationClip, BufferGeometry, Material, Matrix4, Object3D, Ray, Sphere } from 'three'
import type { ZodObject, z } from 'zod'
import type { JsonValue, PlainGeometryInput, PlainGeometryResult } from '../geometry/types'
import type { MessageDescriptor, PascalI18n } from '../i18n'
import type { Frame } from '../procedural-items/spatial'
import type { NodeSchema } from '../schema/construction'
import type { CutIntent } from '../schema/cut'
import type { BimClass } from '../schema/element-classes'
import type { MaterialSchema, MaterialTarget } from '../schema/material'
import type { ConstructionDrawingType } from '../schema/nodes/construction-dimension'
import type { AssetInput, ItemNode } from '../schema/nodes/item'
import type { MeasurementFeatureReference, MeasurementPoint } from '../schema/nodes/measurement'
import type { SurfacePaintRegion } from '../schema/nodes/surface-paint-region'
import type { SceneMaterial, SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId, Discipline, DisplayFamily, PartKey } from '../schema/types'
import type { SurfaceProvider } from '../services/surface-hosting'
import type { InteractiveState } from '../store/use-interactive'
import type { AssetTiers } from './asset-tiers'
import type { EditRule } from './edit-rules'
import type { EnclosesCapability, FurnishesCapability, RoomProbeParticipation } from './enclosure'
import type { HandleEditPlan, HandleList } from './handles'
import type { HandleListInput } from './legacy-handles'
import type { PlacementDefinition, ToolChoice } from './placement'
import type { CloneNodesIntoOptions, Subtree } from './subtree'
import type { SurfaceHost } from './surface-host'
import type { ExteriorGlazingCapability, TransversalCapability } from './transversal'
import type { WallOpeningContribution } from './wall-opening'

// ─── GeometryContext ─────────────────────────────────────────────────
//
// Read-only scene access passed to `def.geometry(node, ctx)`. Most kinds'
// builders ignore `ctx` and read only `node` (shelf, item, spawn). Kinds
// whose meshes reference other nodes by ID — wall miters with siblings,
// door cutouts read parent wall — use `ctx` to resolve those references
// without importing `useScene`. Builders stay pure and unit-testable.
//
// `levelData` carries level-scoped batch data (wall mitering across an
// entire level) from registry dispatchers into pure builders.

export type GeometryContext = {
  /** Hosted dependents, independent of containment children. */
  hosted?: (hostId: AnyNodeId) => readonly AnyNode[]
  /** Indexed kind lookup from the active scene store when a snapshot record is withheld. */
  byKind?: (kind: AnyNode['type']) => readonly AnyNode[]
  /** Look up any node by ID. Returns undefined if the node doesn't exist. */
  resolve: <N = AnyNode>(id: AnyNodeId) => N | undefined
  /** Resolved children of this node (filters out unresolvable IDs). */
  children: AnyNode[]
  /** Same kind, same parent — drives wall mitering / endpoint-match. */
  siblings: AnyNode[]
  /** Resolved parent (null for root-level nodes). */
  parent: AnyNode | null
  /**
   * **The level base at level-local `x`/`z`** — the surface a node rests on
   * when nothing built is under it. Sculpted ground where terrain supports this
   * node's storey, `0` everywhere else (`levelBaseElevationAt`).
   *
   * This is how a pure builder that bakes its own vertical origin inherits
   * terrain. Without it the only way to ask was to import the scene store,
   * which a builder must not do, so every such kind hardcoded the plane
   * `y = 0` — and stayed flat on a hillside. A kind that resolves its base
   * through here follows the ground with nothing registered and nothing
   * opted into; kinds whose Y comes from a parent group or from
   * `capabilities.floorPlaced` ignore it.
   *
   * Populated by `<GeometrySystem>` for every `def.geometry` call. Absent for
   * `def.floorplan` — the plan view draws no elevation — so builders shared
   * between the two must treat it as optional rather than assume flat ground
   * in 2D.
   */
  levelBaseAt?: (x: number, z: number) => number
  /** Height of a rendered node's upward-facing top at level-local XZ, or null outside it. */
  surfaceHeightAt?: (hostId: AnyNodeId, x: number, z: number) => number | null
  /** Highest terrain, slab, or shaped top at a level-local point. */
  supportHeightAt?: (x: number, z: number, selectedHostId?: AnyNodeId) => number
  /**
   * Pre-computed level-batch data, populated by the dispatcher when the
   * kind declares `def.computeLevelData` (3D) or
   * `def.computeFloorplanLevelData` (2D). Shared across every builder call
   * in the same level batch within a single frame/render pass, so kinds
   * whose geometry depends on cross-sibling data (wall mitering, gradient
   * sky uniforms across a zone, etc.) don't pay an O(N²) recomputation cost.
   *
   * Typed as `unknown` at the framework boundary — kinds cast to their
   * own `LevelData` shape inside `def.geometry` / `def.floorplan` (the
   * same kind owns both the compute hook's return shape and the builder
   * consumer, so the cast is internal).
   */
  levelData?: unknown
  /**
   * The scene's shared material library (`useScene.materials`), passed so a
   * pure geometry builder can resolve `scene:<id>` slot refs without importing
   * `useScene`. Populated by `<GeometrySystem>` for every `def.geometry` call;
   * undefined for `def.floorplan`. `library:<id>` refs resolve against the
   * static catalog and need no store, so builders only consult this for
   * `scene:` refs.
   */
  materials?: Record<SceneMaterialId, SceneMaterial>
  /** Opaque host/plugin context. Core never interprets extension values. */
  extensions?: Readonly<Record<string, unknown>>
  /** Read-only scene snapshot for pure floor-plan and export builders that need to
   *  inspect cross-kind spatial relationships such as connected ports or terrain. */
  sceneNodes?: Readonly<Record<AnyNodeId, AnyNode>>
  /**
   * The committed record `resolve` reads from, offered by the live viewport only while no live
   * node override is active: `resolve(id)` is then `frameNodes[id]` for every node, so a builder
   * may hand it to whole-scene reads that cache per record. Unlike `sceneNodes` it does not mark
   * a captured build: live transforms and live terrain strokes are still the builder's to follow.
   */
  frameNodes?: Readonly<Record<AnyNodeId, AnyNode>>
  /**
   * Optional view state — only populated for `def.floorplan` builders. The
   * 2D floor-plan layer surfaces selection / hover here so kinds can vary
   * their output (themed stroke when selected, endpoint dots when
   * selected, hatch overlay, hover-side highlight). For `def.geometry`
   * (3D) this is always undefined — the 3D selection outline is handled
   * by the merged-outline post-process pass instead.
   */
  viewState?: {
    selected: boolean
    /** The selected sub-target address (the viewer's `selectedSubId`) while this node is selected. */
    selectedSubId?: string | null
    unit: 'metric' | 'imperial'
    /** Marquee or programmatic highlight — shows selected chrome without keyboard focus. */
    highlighted: boolean
    /** Pointer-hovered. */
    hovered: boolean
    /**
     * True while this node is the target of an active 2D move (i.e.
     * `useEditor.movingNode === node`). Used by kinds whose move
     * preview includes extra chrome — e.g. door / window emit
     * dimension lines showing the distance to adjacent openings or
     * wall ends only during the move.
     */
    moving: boolean
    /** The unit under focus in the editor and its member zone ids, so zone
     * builders can dim non-members. Absent when no unit is focused. */
    focusedUnitId?: string
    focusedUnitMemberIds?: readonly string[]
    /**
     * The kind's theme palette. Theme-aware colors (selection stroke,
     * endpoint handle fill, hatch color) live here so kinds don't need
     * to import `useViewer.theme` themselves.
     */
    palette: FloorplanPalette
  }
}

export type MeasurementSnapKind =
  | 'endpoint'
  | 'midpoint'
  | 'edge'
  | 'center'
  | 'face'
  | 'ridge'
  | 'height'

export type MeasurementFeatureGeometry =
  | { kind: 'point'; point: MeasurementPoint }
  | { kind: 'segment'; start: MeasurementPoint; end: MeasurementPoint }
  | { kind: 'path'; points: MeasurementPoint[]; closed?: boolean }
  | { kind: 'polygon'; points: MeasurementPoint[] }

export type MeasurementFeature = {
  /** Stable within the node kind; presentation labels must not be used as IDs. */
  id: string
  label: string
  snapKind: MeasurementSnapKind
  geometry: MeasurementFeatureGeometry
  /**
   * Level-local surface normal for contact markers. Continuous features may
   * provide the normal from `resolve(...)` after applying reference parameters.
   */
  normal?: MeasurementPoint
  /** Higher values win when multiple candidates occupy the same screen-space radius. */
  priority?: number
}

export type MeasurementFeatureBinding = {
  featureId: string
  point: MeasurementPoint
  parameters?: Record<string, string | number | boolean>
  distance: number
}

export type QuickMeasurementQuantity = 'length' | 'area' | 'volume'

export type QuickMeasurementMetric = {
  key: string
  label: string
  abbreviation: string
  quantity: QuickMeasurementQuantity
  /** Canonical metres, square metres, or cubic metres according to `quantity`. */
  value: number
}

export type QuickMeasurementReport = {
  title: string
  kindLabel: string
  /** Stable level-local label anchor chosen by the node kind. */
  anchor: MeasurementPoint
  metrics: QuickMeasurementMetric[]
  note?: string
}

export type MeasurementContribution<N = AnyNode> = {
  /** Enumerates semantic candidates for hover, quick measure, and snapping. */
  features: (node: N, ctx: GeometryContext) => MeasurementFeature[]
  /** Resolve IDs that cannot be fully enumerated by `features`. */
  resolve?: (
    node: N,
    ctx: GeometryContext,
    reference: MeasurementFeatureReference,
  ) => MeasurementFeature | null
  /** Kind-aware nearest semantic binding for a level-local surface hit. */
  match?: (
    node: N,
    ctx: GeometryContext,
    point: MeasurementPoint,
    maxDistance: number,
  ) => MeasurementFeatureBinding | null
  /** Live, non-persistent quantities shown by the smart measurement tool. */
  quickMeasure?: (node: N, ctx: GeometryContext) => QuickMeasurementReport | null
}

// ─── FloorplanPalette ────────────────────────────────────────────────
//
// Centralised set of themed colors that kinds pull from when building
// their floor-plan geometry. Mirrors the legacy `FloorplanPalette` in
// `floorplan-panel.tsx`. The 2D layer constructs this from
// `useViewer.theme` and passes it via `GeometryContext.viewState.palette`.

export type FloorplanPalette = {
  selectedStroke: string
  selectedFill: string
  /** Hatch / cross-stroke color used for selected fills with patterns. */
  selectedHatch: string
  /**
   * Stroke colour applied to a wall (and fence by analogy) when the
   * pointer hovers it. Light blue in the legacy palette — distinct from
   * the orange endpoint-handle hover so the body and its handles can
   * both glow independently. Pass through `viewState.palette.wall
   * HoverStroke` in `def.floorplan` when `viewState.hovered === true`
   * and the node isn't selected.
   */
  wallHoverStroke: string
  endpointHandleFill: string
  endpointHandleStroke: string
  endpointHandleHoverStroke: string
  endpointHandleActiveFill: string
  endpointHandleActiveStroke: string
  /**
   * Curve sagitta handle slot — distinct teal colour-set the legacy
   * `FloorplanWallCurveLayer` uses so users can tell endpoint dots
   * (orange) and curve dots (teal) apart at a glance.
   */
  curveHandleFill: string
  curveHandleStroke: string
  curveHandleHoverStroke: string
  measurementStroke: string
  measurementLabelBackground: string
  measurementLabelText: string
}

// ─── FloorplanGeometry ───────────────────────────────────────────────
//
// Output shape for `def.floorplan(node, ctx)`. The floor-plan panel
// converts these primitives to React-SVG elements via a generic renderer
// — kinds never touch SVG nodes directly. Coordinates are level-local
// meters; the panel handles world→SVG transform via its viewBox.
//
// Visual styling lives in the geometry so an AI-authored kind can pick
// its own colors without needing to know about CSS / theme tokens. The
// renderer maps these directly to SVG attributes.

export type FloorplanPoint = readonly [x: number, y: number]

export type DimensionTerminator = 'architectural-tick' | 'filled-arrow' | 'open-arrow' | 'dot'

export type DimensionTextPosition = 'above' | 'centered'

export type FloorplanStyle = {
  stroke?: string
  fill?: string
  /** Winding rule for compound paths. `evenodd` keeps nested contour rings hollow. */
  fillRule?: 'nonzero' | 'evenodd'
  strokeWidth?: number
  strokeDasharray?: string
  opacity?: number
  /** Opaque renderer/plugin metadata. Core never interprets these values. */
  metadata?: Readonly<Record<string, unknown>>
  /**
   * When `'non-scaling-stroke'`, the SVG renderer interprets `strokeWidth`
   * as a constant screen-pixel width regardless of viewport zoom. Maps
   * straight to the SVG `vector-effect` attribute. Default (undefined)
   * treats `strokeWidth` as plan-unit metres.
   *
   * Kinds that emit hand-drawn-looking strokes (fence body, wall hairlines,
   * post markers) want non-scaling so the visual weight stays stable as
   * the user zooms. Kinds whose stroke represents a real-world thickness
   * (wall body in floor plan, slab outline) leave it undefined.
   */
  vectorEffect?: 'non-scaling-stroke'
  strokeLinecap?: 'butt' | 'round' | 'square'
  strokeLinejoin?: 'miter' | 'round' | 'bevel'
  strokeOpacity?: number
  fillOpacity?: number
  /**
   * SVG `pointer-events`. Default (undefined) lets the renderer pick its
   * normal behaviour — `visiblePainted` for filled shapes, `stroke` for
   * line / hit-line. Set `'none'` to make a primitive completely
   * passthrough — useful for chrome that should be visible but never
   * trigger selection or drag (e.g. a wall's body once it's already
   * selected, where only the side-arrows / corner handles should grab
   * the pointer).
   */
  pointerEvents?: 'none' | 'auto' | 'all' | 'stroke' | 'fill' | 'visible' | 'visiblePainted'
  /**
   * CSS `cursor` for the rendered primitive. Defaults to inheriting the
   * registry entry wrapper's `cursor: 'pointer'`. Override to neutralise
   * a hover affordance — e.g. a selected wall body that catches the
   * pointer (to block fall-through to the slab below) but should not
   * advertise itself as a drag target.
   */
  cursor?: string
}

// ─── NodePort ────────────────────────────────────────────────────────
//
// A typed connection point exposed by a node — the open end of a duct
// run, the collar of a fitting, the supply plenum of an air handler.
// Ports are what placement tools snap to and what a future system graph
// walks to decide connectivity.
//
// Coordinates are LEVEL-LOCAL meters — the same space duct paths and
// grid events use. Kinds whose schema stores a node transform
// (`position` / `rotation`) apply it themselves inside `def.ports` so
// consumers never need to know how a kind stores its placement.

export type NodePort = {
  /** Stable identifier within the node, e.g. 'start', 'end', 'branch'. */
  id: string
  /** Level-local meters. */
  position: readonly [number, number, number]
  /** Unit vector pointing OUT of the port (away from the node body). */
  direction: readonly [number, number, number]
  /** Nominal connection diameter in metres. For a rect / oval port this is
   *  the area-equivalent round size, so a round run still mates sensibly. */
  diameter: number
  /** Which distribution loop the port belongs to, e.g. 'supply' | 'return'. */
  system?: string
  /** Cross-section of the connection. Omitted = round at `diameter`. A duct
   *  run joining a rect / oval port adopts this shape and rolls its
   *  cross-section to line up with the collar. */
  shape?: 'round' | 'rect' | 'oval'
  /** Rect / oval cross-section in metres: width is the collar's horizontal
   *  face at roll 0, height the vertical one. */
  width?: number
  height?: number
  /** Ports sharing a group are one flow path of one system (F6). Unread until F6. */
  group?: string
  /** Membership label of this port's group; labels, never connects (F6). Unread until F6. */
  systemId?: string
}

/**
 * One end of an explicit, persisted connection edge (F6). Proximity only
 * proposes a connection; an edge is declared in `capabilities.refs` with role
 * `connection` and stored by the end that joins. A `port` end names a declared
 * port; a `tap` end is a station on a run's body, `at` metres of arc length
 * from the run's start, where a branch joins midway along a duct or pipe.
 */
export type PortRef =
  | { kind: 'port'; nodeId: AnyNodeId; portId: string }
  | { kind: 'tap'; nodeId: AnyNodeId; at: number }

// ─── ToolHint ────────────────────────────────────────────────────────
//
// A single key + label entry in the contextual shortcut hint panel.
// `HelperManager` consults `def.toolHints` when the active tool matches
// a registered kind; matches the existing per-tool helper components
// today (e.g. WallHelper renders three of these entries).

export type ToolHint = {
  /** Key combo or input label, e.g. 'Left click', 'Shift', 'Esc'. */
  key: string
  /** Description of what the input does. Sentence case. */
  label: string
  /**
   * Only show this hint once the in-progress draft has at least this many
   * vertices (reads `useEditor.draftVertexCount`). Lets a polygon tool's
   * "Finish" hint appear only when finishing is actually possible (≥ 3 points),
   * so the HUD reflects reality. Omit for always-shown hints.
   */
  minDraftVertices?: number
  /** Optional live predicate for hints that only apply in one tool sub-mode. */
  visible?: ToolHintVisibility
  /**
   * Render this hint as a live mode chip — like the snapping / continuation
   * chips — instead of a static key row: the HUD shows the current value's
   * label and clicking the row (or pressing `key`) cycles it. The kind owns
   * the state (typically its own ephemeral store); `label` above becomes the
   * fallback when the current value has no entry in `chip.labels`.
   */
  chip?: ToolHintChip
}

export type ToolHintVisibility = {
  /** Subscribe to changes that may alter `value`. */
  subscribe: (onChange: () => void) => () => void
  /** Whether the helper should render this hint now. */
  value: () => boolean
}

export type ToolHintChip = {
  /** Subscribe to live value changes (Zustand-store-like); returns unsubscribe. */
  subscribe: (onChange: () => void) => () => void
  /** Current value token, resolved through `labels` / `icons` for display. */
  value: () => string
  /** Advance to the next value — the chip's click action. The keyboard path is
   * the tool's own handler for the hint's `key`; both must hit the same store. */
  cycle: () => void
  /** value → chip row label, e.g. `{ cabinet: 'Type: Cabinet', island: 'Type: Island' }`. */
  labels: Record<string, string>
  /** value → iconify icon name. */
  icons?: Record<string, string>
  /** Hover tooltip, e.g. 'Placement type — click or press I to cycle'. */
  tooltip?: string
}

export type FloorplanScope = 'level' | 'building' | 'site'
// ─── ToolOption ──────────────────────────────────────────────────────
//
// A declarative pick-one option row for a kind's build tool, chosen in a
// sidebar BEFORE drawing (a `ToolHintChip` cycles in the HUD DURING it).
// Any host that mounts the shared `<ToolOptionsPanel>` shows every kind's
// declared options without per-kind wiring — the community Build sidebar
// gets them for free instead of hardcoding each one. The kind owns the
// state, typically a small ephemeral store beside its tool.

export type ToolOptionChoice = {
  /** Value token, e.g. 'draw'. */
  value: string
  /** Button label. Sentence case. */
  label: string | MessageDescriptor
  /** Helper line shown under the row while this choice is active. */
  description?: string | MessageDescriptor
}

export type ToolOption = {
  /** Stable row id within the kind, e.g. 'footprintSource'. */
  id: string
  /** Row label. Sentence case, e.g. 'Create from'. */
  label: string | MessageDescriptor
  choices: readonly ToolOptionChoice[]
  /** Optional exact numeric entry instead of choice buttons. */
  input?: { min?: number; max?: number; step?: number; unit?: string }
  /** Subscribe to live value changes (Zustand-store-like); returns unsubscribe. */
  subscribe: (onChange: () => void) => () => void
  /** Current value token. */
  value: () => string
  /** Select a choice. Pure state write — arming the tool is the host's job. */
  set: (value: string) => void
  /** Optional live predicate — e.g. the roof's 'Create from' hides for conical. */
  visible?: ToolHintVisibility
}

export type FloorplanGeometry =
  | ({ kind: 'path'; d: string } & FloorplanStyle)
  | ({ kind: 'polygon'; points: readonly FloorplanPoint[] } & FloorplanStyle)
  | ({
      kind: 'polyline'
      points: readonly FloorplanPoint[]
    } & FloorplanStyle)
  | ({
      kind: 'rect'
      x: number
      y: number
      width: number
      height: number
      rx?: number
      ry?: number
    } & FloorplanStyle)
  | ({ kind: 'circle'; cx: number; cy: number; r: number } & FloorplanStyle)
  | ({
      kind: 'line'
      x1: number
      y1: number
      x2: number
      y2: number
    } & FloorplanStyle)
  /**
   * Plain SVG text in plan space. Used for short labels that need to
   * sit at a specific plan coordinate — e.g. the elevator served-level
   * chips' floor numbers. Rotates with the floor plan's transform
   * (same as polygon coordinates) so it shares the building's
   * orientation. For text that needs to stay screen-upright regardless
   * of plan rotation, use `dimension-label` instead (it auto-flips
   * upside-down labels).
   *
   * `fontSize` is in plan metres — typical values are 0.1–0.2m. The
   * registry layer doesn't apply any text-rendering chrome (no plate,
   * no rotation auto-flip) — it's just a styled `<text>` element.
   */
  | {
      kind: 'text'
      x: number
      y: number
      text: string
      fontSize: number
      fill?: string
      fontWeight?: number | string
      fontFamily?: string
      textAnchor?: 'start' | 'middle' | 'end'
      dominantBaseline?: 'auto' | 'middle' | 'central' | 'hanging' | 'alphabetic'
      opacity?: number
      /**
       * Outlined-text styling — when `stroke` is set the renderer applies
       * `stroke` / `strokeWidth` plus `paintOrder='stroke'` so the stroke
       * is drawn under the fill. Used by zone name labels for the
       * "white text inside a colored outline" look that stays legible
       * against any fill color.
       */
      stroke?: string
      strokeWidth?: number
      paintOrder?: 'stroke' | 'fill' | 'normal'
      /**
       * When true, the registry layer counter-rotates the label by
       * `sceneRotationDeg` so it reads horizontally on screen regardless
       * of the floor-plan's scene rotation (default 90°).
       */
      upright?: boolean
      /** Opaque renderer/plugin metadata. Core never interprets these values. */
      metadata?: Readonly<Record<string, unknown>>
    }
  /**
   * Bitmap overlay — captured top-down asset thumbnail, AI-generated
   * floor-plan symbol, scan slice, etc. `url` is passed through the
   * editor's `loadAssetUrl` resolver (handles CDN / Supabase storage),
   * so kinds emit the raw `asset.floorPlanUrl` and don't worry about
   * fetching.
   *
   * `rotation` is in radians around `center`. The image is drawn at
   * `center` with size `width × height` in plan-local metres;
   * `preserveAspectRatio` controls letterboxing (default
   * `'xMidYMid meet'`).
   */
  | {
      kind: 'image'
      url: string
      center: FloorplanPoint
      width: number
      height: number
      rotation?: number
      preserveAspectRatio?: string
      opacity?: number
    }
  | {
      kind: 'group'
      children: FloorplanGeometry[]
      /** Optional transform applied to all children. Rotation in radians. */
      transform?: { translate?: FloorplanPoint; rotate?: number }
      /** A sub-target address (`nodeId#placementId[/partId]`): a click inside selects it. */
      subId?: string
      /** A part with a node of its own (a flight in its stair): a double-click inside selects it. */
      partId?: string
      /** Opaque renderer/plugin metadata. Core never interprets these values. */
      metadata?: Readonly<Record<string, unknown>>
    }
  /**
   * Hatched fill overlay — same polygon shape as the kind's main fill but
   * stroked with diagonal lines on top. Used for the selected-wall hatch
   * effect from the legacy floor-plan panel. The 2D layer mounts a
   * shared `<pattern>` in `<defs>` and references it via `fill=url(...)`.
   */
  | { kind: 'hatch'; points: readonly FloorplanPoint[]; color: string; opacity?: number }
  /**
   * Transparent click-detection segment. Sits on top of the kind's main
   * geometry with a wide stroke so the user doesn't need to pixel-hunt
   * the polygon. `select` is the only affordance for now — clicking
   * triggers selection of the owning node.
   */
  | {
      kind: 'hit-line'
      x1: number
      y1: number
      x2: number
      y2: number
      /** Stroke width in screen pixels — converted to plan units by the dispatcher. */
      strokeWidthPx: number
      cursor?: string
      /**
       * Override the default `pointer-events="stroke"`. Use `'none'` when
       * a kind wants to keep the line painted (for hit-debugging or layout
       * stability) but route grabs through other affordances instead.
       */
      pointerEvents?: 'none' | 'stroke' | 'auto'
    }
  /**
   * Endpoint manipulation handle — the 5-circle stack from the legacy
   * floor-plan: outer hover glow ring + hover ring + filled outer +
   * inner dot + transparent hit. Rendered with theme-aware colors from
   * `viewState.palette`. `affordance` keys into a kind-owned drag flow
   * the dispatcher invokes; `payload` is opaque kind data the
   * affordance handler unpacks.
   */
  | {
      kind: 'endpoint-handle'
      point: FloorplanPoint
      /** `active` = currently being dragged; `idle` = visible but inert. */
      state: 'idle' | 'active'
      /**
       * Visual colour-set. `'endpoint'` (default) → orange — wall /
       * fence endpoints, polygon vertices. `'curve'` → teal — the
       * sagitta midpoint handle. Other values are reserved for future
       * affordances (rotation, scale) without expanding the union.
       */
      variant?: 'endpoint' | 'curve'
      /** Keep the drag target the same size in pixels when zooming out. */
      screenSized?: boolean
      affordance: string
      payload: unknown
    }
  /**
   * Smaller "insert here" handle drawn between two polygon vertices.
   * Visually a small white dot with a `+` icon; hover-expanded. Triggers
   * an affordance that typically inserts a new vertex at the midpoint
   * and then drags it (matches the legacy slab / ceiling boundary
   * editor's edge-midpoint behaviour).
   */
  | {
      kind: 'midpoint-handle'
      point: FloorplanPoint
      activation?: 'drag' | 'action'
      affordance: string
      payload: unknown
    }
  /**
   * Hit-target along an entire polygon edge. Renders as a transparent
   * wide stroke for click detection; the dispatcher overlays a glow +
   * solid stroke when hovered or actively being dragged. Used by the
   * slab / ceiling boundary editor's "drag whole edge perpendicular"
   * affordance — both endpoints translate together along the edge
   * normal.
   */
  | {
      kind: 'edge-handle'
      x1: number
      y1: number
      x2: number
      y2: number
      affordance: string
      payload: unknown
    }
  /**
   * "Grab to move" handle drawn at a node's centroid — the orange dot
   * users click-and-drag to move a door / window / item in the
   * floorplan without going through the inspector's Move button.
   *
   * Pointer-down on the handle sets `useEditor.movingNode` to the
   * owning node, which `FloorplanRegistryMoveOverlay` picks up and
   * routes through the kind's `def.floorplanMoveTarget`. So both
   * entry points (Move button + dot grab) share the same move
   * pipeline — no parallel kind-side logic.
   */
  | {
      kind: 'move-handle'
      point: FloorplanPoint
    }
  /**
   * Directional move handle drawn as an arrow pointing AWAY from the
   * owning node, rotated by `angle` (radians; 0 = +x). Used by wall to
   * place two arrows on perpendicular sides at the wall midpoint —
   * mirrors the 3D `WallMoveSideHandles`. Routes through the same
   * `onMoveHandlePointerDown` → `setMovingNode` path as `move-handle`.
   */
  | {
      kind: 'move-arrow'
      point: FloorplanPoint
      /** Rotation in radians; 0 points along +x in plan coords. */
      angle: number
      /**
       * Optional affordance routing. When set, pointer-down on the arrow
       * starts a `def.floorplanAffordances?.[affordance]` session with the
       * given `payload` (same dispatch path as `edge-handle`) instead of
       * the default `setMovingNode` flow. Used by doors for the in-plane
       * width-resize handles that visually mirror the move arrow shape but
       * drive a different mutation.
       */
      affordance?: string
      payload?: unknown
      /** The arrow this many times its usual size (a big outline's side push); 1 by default. */
      scale?: number
      /** Tooltip shown while the pointer rests on the arrow. */
      title?: string
    }
  /**
   * Curved two-headed rotation arrow — the 2D counterpart of the 3D
   * `arc-resize` handle's `shape: 'rotate'` gizmo. Visually a short arc
   * with arrowheads at each end pointing tangentially in opposite
   * directions, so it reads as "rotate either way" rather than "drag
   * along a line." Always routes through an affordance (rotation has no
   * sensible default Move semantics).
   *
   * `angle` is the radial-outward direction in plan coords — the icon's
   * local +X axis points away from the pivot, with the arc curving
   * around it. Emitters typically compute this as
   * `atan2(handle.y − pivot.y, handle.x − pivot.x)`.
   */
  | {
      kind: 'rotate-arrow'
      point: FloorplanPoint
      /** Radial-outward direction from the rotation pivot, in radians. */
      angle: number
      affordance: string
      payload?: unknown
      /**
       * Rotation pivot (plan coords) this handle turns the node around.
       * When present, the floor-plan layer draws a live angle wedge + degree
       * readout swept from grab to the current pointer bearing during the
       * drag — the 2D twin of the 3D rotate gizmo's readout. Emitters that
       * already compute the pivot to place the handle should pass it through.
       */
      pivot?: FloorplanPoint
      /** Size against the default icon (1), for a node far larger than the handle, like a roof. */
      scale?: number
    }
  /**
   * Centered length / distance label. Renders as a small rounded
   * background plate by default, or as outlined text when `appearance`
   * is `'outlined'`, oriented along `angle` (radians). The
   * 2D layer flips the label upright when it would otherwise be upside
   * down. Use this for simple "what length am I?" badges (fence, item
   * width, draft preview).
   */
  | {
      kind: 'dimension-label'
      cx: number
      cy: number
      text: string
      /** Rotation in radians. The renderer auto-flips to keep text upright. */
      angle: number
      /** Keep the plate horizontal on screen instead of following a segment. */
      screenUpright?: boolean
      /** Perpendicular screen-pixel offset from the anchor segment. */
      offsetPx?: number
      /** Match map-style labels without changing the default editing badge. */
      appearance?: 'plate' | 'outlined'
    }
  /**
   * Equal-spacing badge — a small accent pill marking one gap in a run of
   * (near-)equally-spaced openings (the 2D counterpart of Figma's "=" distance
   * chips). Emitted once per equal gap so the repeated value reads as a rhythm.
   * `text` is the shared gap distance; `angle` orients the pill along the wall
   * (the renderer auto-flips it upright).
   */
  | {
      kind: 'equal-spacing-badge'
      point: FloorplanPoint
      text: string
      /** Rotation in radians. */
      angle: number
    }
  /**
   * Architect's dimension overlay — extension lines from the edge
   * endpoints out past the dimension line, two dimension line halves
   * with the label sitting in the gap, end ticks perpendicular to the
   * line. Used for the selected wall's full measurement; the rounded
   * plate label is the wrong shape when you want plan-drawing chrome.
   *
   * The renderer computes the segment geometry from these inputs so the
   * kind only needs to know "where is the edge and which way does the
   * dimension line offset." `offsetNormal` is a unit vector
   * perpendicular to the edge; pass the *outward* normal so the line
   * sits on the side facing away from the wall interior.
   */
  | {
      kind: 'dimension'
      start: FloorplanPoint
      end: FloorplanPoint
      /**
       * Optional explicit dimension-line endpoints. Use these when the
       * measured origins sit at different depths, such as stepped facades or
       * an exterior column row. Extension lines still originate at
       * `start`/`end`, while the measurement is drawn between these aligned
       * baseline points.
       */
      dimensionStart?: FloorplanPoint
      dimensionEnd?: FloorplanPoint
      /** Outward-pointing unit normal — the dimension line offsets along this. */
      offsetNormal: FloorplanPoint
      /** Distance (plan units) from the edge to the dimension line. */
      offsetDistance: number
      /** How far past the offset point the extension line continues. */
      extensionOvershoot: number
      /** Optional gap before each extension line starts. Defaults to the project/document profile. */
      extensionStartGap?: number
      /** Dimension-line terminator. Defaults to an architectural tick. */
      terminator?: DimensionTerminator
      /** Dimension text position relative to the baseline. Defaults above the line. */
      textPosition?: DimensionTextPosition
      text: string
      /** Optional override for the line/text colour. Defaults to the palette accent. */
      stroke?: string
      /**
       * WS3: the text is an author override rather than the measured value.
       * Set when a typed dimension could not drive geometry and fell back to
       * `textOverride`; the 2D renderer draws a small "override" badge.
       */
      overridden?: boolean
    }
  | {
      kind: 'dimension-string'
      segments: readonly {
        start: FloorplanPoint
        end: FloorplanPoint
        /**
         * Optional explicit dimension-line endpoints. Use these when the
         * measured origins sit at different depths, such as stepped facades or
         * an exterior column row. Extension lines still originate at
         * `start`/`end`, while the measurement is drawn between these aligned
         * baseline points.
         */
        dimensionStart?: FloorplanPoint
        dimensionEnd?: FloorplanPoint
        text: string
      }[]
      /** Outward-pointing unit normal shared by every segment in the string. */
      offsetNormal: FloorplanPoint
      /** Distance (plan units) from each measured origin to its dimension line. */
      offsetDistance: number
      /** How far past each offset point the extension line continues. */
      extensionOvershoot: number
      /** Optional gap before each extension line starts. Defaults to the project/document profile. */
      extensionStartGap?: number
      /** Dimension-line terminator shared by every segment. Defaults to an architectural tick. */
      terminator?: DimensionTerminator
      /** Dimension text position shared by every segment. Defaults above the line. */
      textPosition?: DimensionTextPosition
      /** Optional override for the line/text colour. Defaults to the palette accent. */
      stroke?: string
      /** Opaque renderer/plugin metadata. Core never interprets these values. */
      metadata?: Readonly<Record<string, unknown>>
    }

// ─── FloorplanAffordance ─────────────────────────────────────────────
//
// 2D drag session contract for floor-plan interactions. The registry
// layer (`FloorplanRegistryLayer`) drives the SVG event plumbing; each
// affordance handler owns the actual mutation logic for its kind.
//
// Lifecycle:
//   1. Pointer-down on a handle whose `affordance` key matches.
//   2. Layer captures node snapshots for `affectedIds` and pauses
//      history.
//   3. Layer calls `apply` on every pointer-move with the current plan
//      point + modifier keys.
//   4. On pointer-up: layer either calls the session's atomic `commit()` for
//      one tracked final write, or uses the legacy snapshot diff path for
//      sessions that have not migrated yet.
//   5. On pointer-cancel / unmount: revert + resume without committing.
//
// `apply` previews through live override/transform stores. It must not write
// committed scene state per pointer tick.

export type FloorplanAffordancePoint = readonly [x: number, y: number]

export type FloorplanAffordanceModifiers = {
  shiftKey: boolean
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
}

export type FloorplanAffordanceSession = {
  cancel?(): void
  /** Node IDs the drag may mutate. Used by the dispatcher for the snapshot. */
  affectedIds: AnyNodeId[]
  /**
   * Run a single drag tick. New implementations publish per-frame overrides to
   * `useLiveNodeOverrides` / `useLiveTransforms` (or another preview store);
   * `useScene` stays untouched during the drag. Legacy sessions that still
   * write preview state into `useScene` are supported only by the dispatcher's
   * snapshot-diff compatibility path.
   *
   * Snap logic, linked-node cascade, and angle locking live here.
   */
  apply(args: {
    planPoint: FloorplanAffordancePoint
    modifiers: FloorplanAffordanceModifiers
  }): void
  /**
   * Called on pointer-up. Return `true` if the drag should commit;
   * `false` reverts to the snapshot (e.g. wall too short, vertex
   * collapsed onto neighbour).
   */
  canCommit(): boolean
  /**
   * Optional atomic commit hook — mirror of the same field on
   * `FloorplanMoveTargetSession`. New live-preview sessions should provide
   * this so the dispatcher can revert to the pre-drag baseline, resume
   * history, then call `commit()`. The session owns the full final write
   * (typically `applyNodeChanges` or `updateNodes`) plus clearing any live
   * overrides it published in `apply()`.
   */
  commit?(): void
}

export type FloorplanAffordance<N> = {
  start(args: {
    node: N
    /** Opaque kind-specific payload from the handle primitive. */
    payload: unknown
    /** Current scene snapshot at drag start. */
    nodes: Record<AnyNodeId, AnyNode>
    /** Initial pointer position in plan coordinates. */
    initialPlanPoint: FloorplanAffordancePoint
    /** Active editor grid step in meters. */
    gridSnapStep: number
    /** Injected mutation/read seam for kind-owned affordances. */
    sceneApi?: SceneApi
  }): FloorplanAffordanceSession
}

// ─── FloorplanMoveTarget ─────────────────────────────────────────────
//
// Kind-specific 2D move-on-floorplan handler. Distinct from
// `FloorplanAffordance` because the lifecycle is different:
//
//   - `FloorplanAffordance` is **handle-driven** — the user pointer-downs
//     on a specific handle (endpoint dot, vertex, edge), drags, releases.
//     Has an `initialPlanPoint`. One drag = one session.
//   - `FloorplanMoveTarget` is **movingNode-driven** — the user clicks
//     "Move" in the inspector / action menu, the floor-plan tracks the
//     cursor from that moment until pointer-up or Esc. No initial
//     pointer-down. The session starts when `useEditor.movingNode` is
//     set to a node whose kind exposes `floorplanMoveTarget`.
//
// Usage:
//
//   - door / window: pointer must hit a wall in plan space; commit
//     re-anchors to the new wall (parentId + wallId + local position +
//     side + rotation). Reuses the shared wall clamp and overlap helpers.
//   - item with `attachTo: 'wall'` / `'wall-side'`: same as door /
//     window but the local Y is free (item can move up/down the wall).
//   - item with `attachTo: 'ceiling'`: hit-test ceiling polygons,
//     reparent on transition.
//   - item with `attachTo: 'floor'` (or no attachTo): point-in-slab
//     check, snap to slab elevation.
//
// Falls back to `FloorplanRegistryMoveOverlay`'s generic free-floating
// translate when `floorplanMoveTarget` is unset on the kind.

export type FloorplanMoveTargetSession = {
  cancel?(): void
  /** Node IDs the move may mutate. Used by the dispatcher for snapshot capture. */
  affectedIds: AnyNodeId[]
  /**
   * Single move-preview tick. Implementations publish per-frame overrides to
   * `useLiveNodeOverrides` / `useLiveTransforms`; the scene store stays
   * untouched during the drag. Provide `commit()` below so the final scene
   * write happens once at the end.
   */
  apply(args: {
    planPoint: FloorplanAffordancePoint
    modifiers: FloorplanAffordanceModifiers
  }): void
  /**
   * Called on pointer-up. Return `true` to commit the current scene
   * state; `false` reverts to the snapshot (e.g. dropped in invalid
   * area, overlap detected, ...).
   */
  canCommit(): boolean
  /**
   * Optional atomic-commit hook. The default overlay path snapshots
   * each affected node before drag and writes a diff back on commit —
   * fine for kinds whose commit is a pure position update, but
   * insufficient when commit needs to also create or delete nodes
   * (e.g. wall move emits bridge wall creates + collapsed wall deletes
   * via `planWallMoveJunctions`).
   *
   * When present, the overlay reverts to the pre-drag baseline,
   * resumes history, and calls `commit()` instead of the default
   * `updateNodes(finalUpdates)`. The session is responsible for the
   * full final write (typically `applyNodeChanges`) plus any
   * post-commit selection / metadata. The overlay still emits the
   * standard place SFX and clears `movingNode` after `commit()`
   * returns.
   */
  commit?(): void
  /**
   * Optional R-key flip toggle. Kinds with a directional facing
   * (door / window: front ↔ back) implement this so the overlay can flip
   * the orientation mid-placement before commit. Toggling just records the
   * intent; the visible change lands when the overlay re-runs `apply()` with
   * the last pointer position. Kinds with no facing leave it unset.
   */
  flipSide?(): void
}

export type FloorplanMoveTarget<N> = (args: {
  node: N
  nodes: Record<AnyNodeId, AnyNode>
  sceneApi?: SceneApi
}) => FloorplanMoveTargetSession

// ─── Plugin manifest ─────────────────────────────────────────────────

/**
 * A plugin-contributed section for the floating node inspector card.
 * When a node whose `type` is in `kinds` is selected, the node's action
 * menu shows the extension's `icon` as a button, `title` as its tooltip.
 * Clicking it opens the inspector card on ONLY this extension's `component`
 * (inside a section titled `title`) — extension mode and the kind's own
 * controls are EITHER/OR, never appended together. The card's chevron
 * returns to the regular controls. The mobile sheet has no action-menu
 * buttons for it, so it appends the section after the kind's controls
 * instead.
 *
 * `component` is lazy-loaded on first expand and receives the selected
 * node as a `node` prop (`ComponentType<{ node: AnyNode }>` — typed as
 * {@link LazyComponent} so plugin bundles don't need the host's node
 * types to declare one).
 *
 * Extensions surface only when the contributing plugin is installed in
 * the project (same `installedPlugins` gate as panels and node kinds).
 * An extension with `primaryWhen` replaces the regular controls for
 * matching nodes on desktop and mobile. Its component supplies its own
 * `PanelSection` groups.
 */
export type InspectorExtension = {
  /** Globally unique id, e.g. `pascal:bones:wall-engineering`. */
  id: string
  /** The contributing plugin's id — used for the install gate. */
  pluginId: string
  /** Node kinds whose inspector card grows this section. */
  kinds: string[]
  /** The icon of its action-menu button (16px box). */
  icon: IconRef
  /** Section title and its action-menu tooltip, e.g. `Engineering`. */
  title: string
  /** Lazy section body; receives `{ node }` (the selected node). */
  component: LazyComponent
  /**
   * What the person has to know while they look at the kind's own controls, shown above them: it
   * receives `{ node }` and renders nothing when there is nothing to say.
   */
  notice?: LazyComponent
  /** When true for the selected node, this extension owns the inspector body. */
  primaryWhen?: (node: AnyNode) => boolean
}

export type Plugin = {
  id: string
  apiVersion: 1
  /**
   * What its kinds can do that needs neither React, three nor a browser: the faces they offer, what
   * they cut, where they stand, whether they are copied. Joined to the definitions in `nodes`. A
   * server, which draws nothing, loads the plugin with this alone, so keep it in its own module.
   */
  kinds?: Readonly<Record<string, Capabilities>>
  nodes?: AnyNodeDefinition[]
  /** Sections contributed to the floating node inspector card. */
  inspectorExtensions?: InspectorExtension[]
  /** What an edit of other nodes brings along, written with it. */
  editRules?: EditRule[]
}

// ─── NodeDefinition ──────────────────────────────────────────────────

/**
 * What `NodeDefinition.frame` reads, with the node it is called with. Both come from one view of
 * the scene: the record given to `worldPose` with every parent link that exists only in a
 * `children` array written into the child's `parentId`. When no link is missing (a loaded scene),
 * that view is the given record itself, the same object. `nodeLevelFrame` passes the record as
 * given. See wiki/architecture/frames.md.
 */
export type FrameContext = {
  /** Resolve only built-in document semantics, without registered capability overrides. */
  builtinOnly?: boolean
  /** A document may supply its indexed support election, including a live pointer cap. */
  floorLift?: (node: AnyNode) => number
  /** The scene being read, as above. Never a store. */
  nodes: Readonly<Record<string, AnyNode>>
  /** The node's parent in `nodes` (`nodes[node.parentId]`), or null at the root. */
  parent: AnyNode | null
}

export type AnyNodeDefinition = NodeDefinition<NodeSchema>

export type RegisteredNodeDefinition = Omit<AnyNodeDefinition, 'handles' | 'capabilities'> & {
  handles?: HandleList<any>
  capabilities: Omit<Capabilities, 'movable'> & { movable?: MovableConfig }
}

export type SurfaceRole =
  | 'wall'
  | 'floor'
  | 'ceiling'
  | 'roof'
  | 'joinery'
  | 'glazing'
  | 'furnishing'

/** Role a kind plays in a duct / pipe / lineset distribution system. */
export type DistributionRole = 'run' | 'fitting' | 'terminal' | 'equipment'

/**
 * A kind's snapping profile (see `NodeDefinition.snapProfile`).
 * - `'item'`       free object (furniture/fixtures): lines-default, no grid lattice, no angle.
 * - `'structural'` walls / fences / slabs / ceilings / roofs / zones: grid-default, and an
 *   angle lock while *setting direction* (drafting a run/polygon, dragging an endpoint or a
 *   polygon vertex). A plain translate or a curve of a structural node has no angle.
 */
/** Reach in metres for a line's ends, its middle, a crossing of two, and its body. */
type LineReach = Readonly<Record<'endpoint' | 'midpoint' | 'intersection' | 'wall', number>>
export type PointSnap = {
  /** For lines of its own kind: its ends join them, by a hair (`TUNING.wall.touch`) off Lines mode. */
  own: LineReach
  /** For structural targets, in Lines mode only. None when absent. */
  others?: LineReach
}

export type SnapProfile = 'item' | 'structural'

/**
 * How a kind is treated by the GLB bake and the baked `/viewer`. See "Bake policy" in
 * wiki/architecture/node-definitions.md.
 * - `'static'` (default) — baked as geometry; the viewer shows the baked mesh.
 * - `'strip'` — excluded from the bake; the viewer rebuilds it live from
 *   `scene_graph` via the registry renderer (heavy reference assets: scans, guides).
 * - `'replace'` — baked as *static* geometry (a plain glTF viewer still shows it),
 *   but our viewer removes the baked meshes for this kind and re-renders the node
 *   live from `scene_graph` — for dynamic content whose runtime look differs from a
 *   frozen snapshot (shader wind, interactivity), rendered through its own path.
 */
export type BakePolicy = 'static' | 'strip' | 'replace'

export type ExportAnimationContext<N = AnyNode> = {
  node: N
  object: Object3D
}

export type IntentTopPlacement<N = AnyNode> = {
  position: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
  rotationY?: (node: N, sceneApi: SceneApi) => number
  rotation?: (node: N, sceneApi: SceneApi) => readonly [number, number, number]
}

export type IntentTopReset<N = AnyNode> = {
  label: MessageDescriptor
  patch: Partial<N>
}

export type IntentTopConfig<N = AnyNode> = {
  /** Base elevation of the node in level-local metres (defaults to `node.position[1] ?? 0`). */
  baseElevation?: (node: N, nodes: Readonly<Record<string, AnyNode | undefined>>) => number
  /** Effective height of the node in metres (defaults to `axis: 'y'` param or `node.height`). */
  currentHeight?: (node: N, nodes: Readonly<Record<string, AnyNode | undefined>>) => number
  /** Physical min/max height for inspector edits (defaults to param/field bounds or 0.1..1000 m). */
  heightRange?: (
    node: N,
    nodes: Readonly<Record<string, AnyNode | undefined>>,
  ) => { min: number; max: number }
  /** Optional min/max height for the 3D top-handle drag when narrower than inspector limits. */
  handleHeightRange?: (
    node: N,
    nodes: Readonly<Record<string, AnyNode | undefined>>,
  ) => { min: number; max: number }
  /** What the height row reads where the height is not one number, as under a slope. */
  heightText?: (
    node: N,
    nodes: Readonly<Record<string, AnyNode | undefined>>,
    length: (meters: number) => string,
  ) => MessageDescriptor | null
  /** Patch writing an authored height (defaults to `axis: 'y'` param or `{ height }`). */
  patchHeight?: (
    node: N,
    height: number,
    nodes: Readonly<Record<string, AnyNode | undefined>>,
  ) => Partial<AnyNode>
  /** Plan-space anchor and tangent for the 3D vertical datum guide (defaults to `position` XZ + `[1, 0]`). */
  planAnchor?: (
    node: N,
    nodes: Readonly<Record<string, AnyNode | undefined>>,
  ) => { center: readonly [number, number]; direction: readonly [number, number] }
  /** Node-local placement for the synthesized 3D top handle (defaults to `[0, height + 0.15, 0]`). */
  handlePlacement?: IntentTopPlacement<N>
  /** Optional dimension-pill label for the synthesized top handle (e.g. `'height'`). */
  measureLabel?: string
  /** Whether the synthesized top handle snaps to grid when not snapped to a datum (defaults to false). */
  gridSnap?: boolean
  /**
   * Optional inspector reset action for a value differing from the kind's default
   * (e.g. wall's "Follows level"). Shown inline when unbound or in the bound datum menu.
   */
  resetToDefault?: (
    node: N,
    nodes: Readonly<Record<string, AnyNode | undefined>>,
  ) => IntentTopReset<N> | null
  /**
   * Optional predicate controlling whether the generated inspector height row appears in the
   * node's inspector panel (defaults to `true`).
   */
  showInspectorRow?: (node: N) => boolean
  /**
   * Optional section id (`PanelSection`'s `sectionId`) where a custom panel hosts the generated
   * height row automatically without mounting it manually.
   */
  inspectorSection?: string
  /** Key of the height field in `parametrics` (defaults to the `axis: 'y'` param or `'height'`). */
  heightFieldKey?: string
}

export type IntentConfig<N = AnyNode> = {
  top?: true | IntentTopConfig<N>
  base?: true
  plan?: true
}

export type NodeDefinition<S extends NodeSchema> = {
  /** Recipe-specific views of this definition. Only the class is registered or offered for creation. */
  nativeRecipes?: Readonly<Record<string, AnyNodeDefinition>>
  kind: string
  schemaVersion: number
  schema: S
  elementBase?: true
  /** One shared schema for class-named views of this definition. */
  classKinds?: { kinds: readonly string[]; schema: ZodObject<any> }
  /**
   * Intent bindings this kind participates in. Drives binding-aware snapping,
   * top handle generation, and inspector binding chips/menus without per-kind UI.
   */
  intent?: IntentConfig<z.infer<S>>
  placement?: PlacementDefinition<z.infer<S>>
  /** What the kind adds to the shared checks when it sits in a wall cutout. */
  wallOpening?: WallOpeningContribution<z.infer<S>>
  /**
   * Conservative world-space strip containing every collision change from a
   * position-only edit. The normal must be unit length. Omit if unknown.
   */
  walkCollisionStrip?: (
    node: z.infer<S>,
    previousPosition: unknown,
    nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  ) => { host: string; x: number; z: number; nx: number; nz: number; depth: number } | undefined
  category: NodeCategory
  /** Opaque host/plugin contributions. Core stores but never interprets them. */
  extensions?: Readonly<Record<string, unknown>>
  surfaceRole?: SurfaceRole
  /**
   * Show a floor direction-triangle while placing/moving — the kind has a
   * meaningful front. `true` points along the node's local +Z (forward).
   * `{ reversed: true }` points along local -Z, for kinds whose front is the
   * -Z side (a stair faces *out* of its run: you approach from the low end,
   * which sits on the -Z side of the footprint).
   */
  facingIndicator?: boolean | { reversed?: boolean }
  /**
   * Role this kind plays in a distribution system (HVAC duct / DWV pipe /
   * refrigerant lineset). Lets the system-graph summary classify a
   * component without branching on `node.type`:
   *   - `'run'` — a duct / pipe / lineset segment (carries `path`).
   *   - `'fitting'` — an inline fitting (elbow / tee / reducer / trap).
   *   - `'terminal'` — a grille / register / diffuser endpoint.
   *   - `'equipment'` — a furnace / air handler / condenser source.
   * Kinds outside any distribution system leave this unset.
   */
  distributionRole?: DistributionRole
  /** Optional behavior while the kind's click-to-click construction tool is active. */
  drafting?: {
    /** Raycast architectural hosts and emit their semantic surface data with grid events. */
    surfaceQuery?: boolean
    /** Cancel the in-flight draft before applying an undo or redo history jump. */
    cancelOnHistoryJump?: boolean
  }
  /**
   * When `distributionRole` is `'fitting'`, controls whether this fitting
   * is dragged as a rigid follower when a connected run endpoint moves.
   *
   * - `true` (default for `distributionRole === 'fitting'`): the fitting
   *   translates rigidly so its mated collar stays on the moved port — the
   *   right behaviour for in-line fittings (elbows, tees, wyes, crosses).
   * - `false`: the fitting is anchored in space; moving a connected run
   *   endpoint stretches the run arm, not the fitting. Use this for
   *   fixed-position fixtures like `pipe-trap`.
   *
   * Has no effect when `distributionRole` is not `'fitting'`.
   */
  portConnectivityFollow?: boolean
  connectedMove?: (
    node: z.infer<S>,
    preview: z.infer<S>,
    nodes: Readonly<Record<string, AnyNode>>,
  ) => { id: AnyNodeId; data: Partial<AnyNode> }[]

  /**
   * Pure companion patches for a committed update. Runs after each store write that updates
   * the node (inside a multi-call transaction that is after each call, so an intermediate
   * state can trigger it: write related changes in one batch). Runs for local store and
   * headless writes, never previews, history replay or remote (`host`) commits. Patches join
   * the initiating write. Must be idempotent. Return data fields only (no identity, hierarchy
   * or collection changes). Unlike `parametrics.reconcile`, which only runs for inspector
   * edits, this covers every committed write.
   * The batch form schedules structural companion edits in the action draft instead,
   * including insertions, removals and a read-only forecast for deletion previews.
   */
  reconcileUpdate?:
    | import('./batch-reconciliation').BatchReconciler
    | ((
        node: z.infer<S>,
        nodes: Readonly<Record<string, AnyNode>>,
      ) => { id: AnyNodeId; data: Partial<AnyNode> }[])

  /**
   * What an edit of this node does to the children that have a place along it: patches that keep
   * them on it, or the one it leaves no room for, which refuses the edit. Every control that changes
   * the node goes through it.
   */
  carry?: (
    was: z.infer<S>,
    is: z.infer<S>,
    nodes: Readonly<Record<string, AnyNode>>,
  ) => { id: AnyNodeId; data: Partial<AnyNode> }[] | { needs: AnyNode }

  defaults: () => Omit<z.infer<S>, 'id' | 'type'>

  capabilities: Capabilities
  relations?: Relations
  parametrics?: ParametricDescriptor<z.infer<S>>
  /** The parts a person picks on the node itself once it is selected. */
  subTarget?: SubTarget<z.infer<S>>

  /**
   * Whether scene mutations add this kind to `dirtyNodes` (the per-frame
   * rebuild queue). Default true. Set `false` for structural/organizational
   * kinds (site, building, level, zone, guide) that no dirty consumer ever
   * rebuilds — no `def.geometry`, no legacy viewer system, no
   * `capabilities.floorPlaced`. Their marks are never cleared, so they
   * accumulate for the whole session, defeat every consumer's empty-set
   * early exit each frame, and pollute the perf overlay's DIRTY readout.
   * If a kind later gains a dirty consumer, delete the flag.
   */
  dirtyTracking?: boolean

  /** GLB bake treatment for this kind (default `'static'`). See {@link BakePolicy}. */
  bake?: BakePolicy
  /**
   * Optional export-only geometry builder. The GLB exporter calls this against
   * persisted scene data and replaces the registered node's cloned subtree
   * with the returned local-space Object3D. The live editor object is never
   * passed to the hook or mutated.
   *
   * Use this when the live geometry is unsuitable for a portable GLB (for
   * example, a procedural NodeMaterial that masks a maximum candidate
   * population on the GPU). The returned tree must be a complete static
   * snapshot for this node and use exporter-supported Three.js materials.
   */
  bakeGeometry?: BakeGeometryBuilder<z.infer<S>>
  /**
   * Optional asynchronous export-only geometry builder for textured static artifacts.
   * Export preparation awaits this exactly once in place of {@link bakeGeometry}.
   * Synchronous geometry-only callers continue to use `bakeGeometry`.
   *
   * The returned tree follows the same ownership contract: it is detached,
   * local-space, complete for the node, and owned by the export artifact.
   */
  bakeGeometryAsync?: BakeGeometryAsyncBuilder<z.infer<S>>

  /**
   * Renderer for this kind. Optional under the three-checkbox composition
   * model (see `wiki/architecture/node-definitions.md`): when omitted, the
   * framework mounts a generic empty-group renderer that the per-kind
   * geometry/system fills. Required today only because the generic
   * renderer is not yet implemented — Phase 4 lands it, then this field
   * becomes truly optional at runtime too. Making the type optional now so
   * milestone-A skeletons (like wall) can compile before their runtime
   * port; downstream consumers (`<NodeRenderer>`, `RegisteredSystems`)
   * already null-guard on `def.renderer` so omitting it is safe.
   */
  renderer?: RendererSource<z.infer<S>>
  /** Custom renderers default to mounting arbitrary children; declare false when they do not. */
  rendersChildren?: boolean
  /**
   * Collective renderer the baked `/viewer` uses to re-render this kind live when
   * `bake === 'replace'`. It receives every node of this kind under one baked
   * level and is portaled into that level's `Object3D`, so an instanced kind can
   * draw them as instanced meshes in level-local space (riding level stacking for
   * free) instead of the frozen baked meshes (which the viewer hides). Needed when
   * the normal per-node `renderer` can't stand alone in a baked scene (e.g. an
   * instanced kind whose `renderer` is an invisible selection proxy and whose real
   * geometry comes from a `system`). See "Bake policy" in wiki/architecture/node-definitions.md.
   */
  bakeReplaceRenderer?: BakeReplaceRenderer<z.infer<S>>
  /**
   * Pure geometry builder. When set, the framework's generic
   * `<GeometrySystem>` calls this on every dirty mark — `nodes` keyed by
   * `def.geometry`'s presence are picked up; the returned `Object3D`'s
   * children replace the registered group's children. Together with
   * `<ParametricNodeRenderer>` this lets a kind ship without per-kind
   * `renderer.tsx` or `system.tsx` files (see
   * `wiki/architecture/node-definitions.md`). Combine with `renderer` if
   * you want JSX-side composition (drei, `<Html>`, GLB) AND parametric
   * rebuilds; combine with `system` if you also need per-frame imperative
   * work (animations, named-mesh material poking).
   */
  geometry?: (node: z.infer<S>, ctx: GeometryContext) => Object3D
  /** Optional plain-buffer worker implementing the document geometry request protocol. */
  geometryWorker?: () => import('../document/worker').DocumentWorkerPort
  /** Static asset adapter. Null leaves animated or unsupported assets on the renderer island. */
  compiledAsset?: {
    /** Equal keys share an immutable, unscaled model. Scale belongs to the occurrence. */
    key?: (node: z.infer<S>, ctx: GeometryContext) => string
    scale?: (node: z.infer<S>) => readonly [number, number, number]
    eligible: (node: z.infer<S>) => boolean
    load: (
      node: z.infer<S>,
      ctx: GeometryContext,
    ) => Promise<{ root: Object3D; release: () => void } | null>
    /** The levels of detail of a node's model. Null, or left out, for one that is drawn whole. */
    tiers?: (node: z.infer<S>) => AssetTiers<z.infer<S>> | null
    /**
     * Where a node stands, near enough to rank its load for the camera. `parent` is the world
     * matrix of what holds it. A kind that leaves it out loads before those that say.
     */
    loadSphere?: (node: z.infer<S>, parent?: Matrix4) => Sphere
  }
  /** Engine-owned rendering: pure buffer builder and a host-side dependency resolver. */
  compiledGeometry?: {
    eligible?: (node: z.infer<S>) => boolean
    /** Resolve kind-specific finishes on the viewer side, after any worker transfer. */
    material?: (
      node: z.infer<S>,
      slot: PlainGeometryResult['materialSlots'][number],
      ctx: GeometryContext,
    ) => Material | undefined
    /** Builds closed slices from PlainGeometryInput.band in result coordinates. */
    supportsBand?: boolean
    createWorker?: () => import('../document/worker').DocumentWorkerPort
    build: (input: PlainGeometryInput<z.infer<S>>) => PlainGeometryResult
    dependencies: (node: z.infer<S>, ctx: GeometryContext) => JsonValue
    /**
     * `build` and `material` read nothing but the node, what `dependencies` returned, the scene
     * materials their slots name and the look of the viewer. An edit of what the node depends on
     * then builds it again only if one of those changed; without this it always does.
     */
    pure?: true
  }
  /**
   * Optional GLB export animation hook for kind-owned moving parts. The
   * exporter calls this against the cloned export subtree after material/mesh
   * cleanup; implementations should leave `object` in its intended rest pose
   * and return engine-agnostic Three.js clips that target objects inside that
   * subtree.
   */
  exportAnimation?: (
    ctx: ExportAnimationContext<z.infer<S>>,
  ) => AnimationClip | AnimationClip[] | null | undefined
  /**
   * Optional cache key over the geometry-relevant inputs of `node`. When
   * set, `<GeometrySystem>` skips the rebuild (dispose + re-create the
   * group's children) if the key is unchanged since the last build for
   * this node — even though the node was marked dirty. Use for kinds whose
   * geometry depends *only* on their own fields (not on `children`,
   * `position`, neighbours, or `ctx`): a hosted child reparenting onto a
   * shelf, say, dirties the shelf but doesn't change its boards, so without
   * this the boards needlessly remount and any pointer hover churns
   * (enter/leave) as the meshes are swapped. Must NOT be set for kinds with
   * neighbour-dependent geometry (e.g. wall/fence miters via `ctx`), whose
   * inputs aren't captured by the node alone.
   */
  geometryKey?: (node: z.infer<S>) => string
  /** Child kinds whose live overrides affect this node’s generated geometry. */
  geometryChildTypes?: readonly string[]
  /**
   * Level-batch precompute hook. Called by `<GeometrySystem>` once per
   * level per frame, **before** the per-node `def.geometry` calls in
   * that batch. The result lands in `ctx.levelData` for every node in
   * the same level.
   *
   * Used by kinds whose geometry depends on cross-sibling data that
   * would be O(N²) to recompute per node:
   *   - wall: `calculateLevelMiters(walls)` — every wall's mesh
   *     reads its junctions from the level-wide miter graph.
   *   - zone (planned): shared TSL gradient uniforms.
   *
   * `siblings` is every node of this kind in the same level (including
   * the dirty ones). The dispatcher de-duplicates per level so this
   * runs once even when many walls are dirty in the same frame.
   */
  computeLevelData?: (siblings: ReadonlyArray<z.infer<S>>) => unknown
  /**
   * Floor-plan level-batch precompute hook. The floor-plan layer calls this
   * once per level per render pass, de-duplicated by kind, before the
   * per-node `def.floorplan` calls. The result lands in `ctx.levelData` for
   * every node of this kind in the level.
   *
   * Used to hoist cross-sibling floor-plan work that would otherwise be
   * O(N²) when rebuilding every node in a kind — e.g. wall mitering. `nodes`
   * is the live-merged scene snapshot; `siblings` is every node of this kind
   * in the level, also live-merged.
   */
  /** Additional annotation roles whose level-wide inputs must invalidate plan entries. */
  floorplanLevelDataAnnotations?: readonly import('../lib/floorplan/context').FloorplanAnnotationRole[]
  computeFloorplanLevelData?: (args: {
    levelId?: string
    siblings: ReadonlyArray<z.infer<S>>
    nodes: Record<string, AnyNode>
  }) => unknown
  /**
   * Pure 2D builder for floor-plan rendering. Mirrors `geometry` but emits
   * plain `FloorplanGeometry` data (SVG-renderable) rather than three.js
   * Object3D. Level- and building-scoped builders emit building-local metres.
   * Site-scoped builders emit site-local metres; the floor-plan layer projects
   * their output into the active building's plan coordinates.
   *
   * Returns `null` when the kind shouldn't appear in floor plan (e.g. an
   * invisible utility node, or a kind that's 3D-only). Kinds that need
   * floor-plan rendering but no 3D mesh set `floorplan` without `geometry`.
   *
   * See `wiki/architecture/node-definitions.md` ("floor-plan rendering"
   * section) and Phase 5 of the registry plan for the migration plan off
   * the legacy `floorplan-panel.tsx` monolith.
   */
  floorplan?: (node: z.infer<S>, ctx: GeometryContext) => FloorplanGeometry | null
  /** Extra node IDs whose committed changes invalidate this node's floor-plan cache.
   *  `nodes` is the committed scene, for dependencies the node doesn't name itself
   *  (a zone's owning unit lists the zone, not the other way round). */
  floorplanDependencies?: (
    node: z.infer<S>,
    nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  ) => readonly AnyNodeId[]
  /**
   * Why the node does not fit where it stands, for the person placing, moving or selecting it:
   * the editor shows `line` in the HUD's "!" row while the node is in hand, and `line` with
   * `detail` at the top of its panel. A warning, never a block. Pure: `live` is the node's
   * in-flight drag pose, which the kind merges in its own frame. Null when it fits, or when the
   * check doesn't apply.
   */
  placementNotice?: (
    node: z.infer<S>,
    ctx: {
      nodes: Readonly<Record<string, AnyNode>>
      live?: LiveTransformLike
      sceneNodes?: Readonly<Record<string, AnyNode>>
    },
  ) => PlacementNotice | null
  /**
   * The node's frame in its parent's frame, or null when the node has no pose of its own. Pure.
   * `worldPose` composes it on the parent's pose. A kind without one gets core's frame for it when
   * it is one of core's kinds, else `storedPlacementFrame`. See wiki/architecture/frames.md.
   */
  frame?: (node: z.infer<S>, ctx: FrameContext) => Frame | null
  /** Stable semantic geometry that associative measurement anchors may reference. */
  measurement?: MeasurementContribution<z.infer<S>>
  /**
   * Which scope the floor-plan layer walks to find instances of this
   * kind. Default `'level'` — the layer's DFS from the active level id
   * picks the node up via its parent chain. `'building'` — the kind
   * lives as a sibling of levels (elevator is the canonical example:
   * elevators are parented to the *building*, not a level, but the
   * floor-plan should still surface them for every level inside that
   * building). For `'building'`-scoped kinds the layer iterates every
   * instance whose parent matches the active level's building, and
   * synthesises a `GeometryContext` whose `parent` is the active level.
   * `'site'` discovers direct children of the active building's Site,
   * supplies the real Site as `ctx.parent`, and projects site-local output
   * into the active building's plan coordinates below level architecture.
   */
  floorplanScope?: FloorplanScope
  /**
   * Opt site-scoped floor-plan geometry into automatic site-plan document
   * contributions. Defaults to off; omit when a plugin registers its own
   * site-plan contributor so the same geometry is not contributed twice.
   */
  readonly sitePlan?: boolean
  /**
   * Levels other than its own whose plans also draw this node: a stair that
   * climbs to an upper floor shows on that floor's plan too. The plan builds
   * it with `ctx.parent` set to the drawn level.
   */
  floorplanLinkedLevelIds?: (
    node: z.infer<S>,
    nodes: Readonly<Record<string, AnyNode>>,
  ) => readonly AnyNodeId[]
  /**
   * 2D drag affordances keyed by the string identifier emitted on
   * `endpoint-handle` (and similar interactive floor-plan primitives) via
   * the `affordance` field. The floor-plan registry layer calls
   * `def.floorplanAffordances?.[affordance].start({...})` on pointer-down,
   * receives a session, calls `apply(...)` on pointer-move and
   * `commit()` / `cancel()` on pointer-up / pointer-cancel. The session
   * previews through live override/transform stores during `apply`. Legacy
   * sessions that still write preview state into `useScene` are handled by
   * the dispatcher's snapshot + single-undo compatibility path.
   *
   * Mirrors the existing 3D `affordanceTools` map but for 2D SVG events,
   * and operates on plain JS data instead of mounting React. Kinds with
   * both 3D and 2D affordances expose both fields — they're independent.
   */
  floorplanAffordances?: Record<string, FloorplanAffordance<z.infer<S>>>
  /**
   * Kind-specific 2D move handler for `useEditor.movingNode`-driven
   * placement in the floor plan. When set, `FloorplanRegistryMove
   * Overlay` invokes this once when `movingNode` becomes a node of
   * this kind, and drives the session through pointer events until
   * pointer-up / Esc. Falls back to the generic free-floating
   * translate when unset.
   *
   * Use this for kinds whose move semantics are anchor-aware:
   * doors / windows need wall hits + reparenting; items with
   * `attachTo` need parent-surface hits. Kinds with simple
   * translate-on-XZ semantics (shelf, spawn, fence) leave this
   * unset and rely on the generic overlay path.
   */
  floorplanMoveTarget?: FloorplanMoveTarget<z.infer<S>>
  /**
   * Extra floating-menu actions contributed by this kind. The editor renders
   * the returned descriptors generically; kind-specific mutation stays here
   * and runs through `SceneApi`.
   */
  quickActions?: NodeQuickActionProvider<z.infer<S>>
  /** Scene-graph scope the quick-action provider needs for derived availability. */
  quickActionNodeScope?: NodeQuickActionNodeScope
  /**
   * Sidebar-tree presentation hooks. Lets a kind reshape how the generic
   * scene tree walks its subtree — hiding derived/managed nodes and
   * flattening intermediate containers — without the tree hardcoding any
   * kind. The tree consults these for every node whose kind declares them;
   * kinds whose scene-graph shape matches their desired tree shape omit
   * this entirely.
   */
  tree?: {
    /**
     * Hide this node's row in the sidebar tree (e.g. derived/managed nodes
     * whose contents surface elsewhere via `childIds`).
     */
    hidden?: (node: AnyNode, nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>) => boolean
    /**
     * Optional tree-row label override. When unset the host falls back to
     * `node.name` / `def.presentation.label`.
     */
    label?: (node: AnyNode, nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>) => string
    /**
     * Override the child ids the sidebar tree renders under this node.
     * When unset the tree falls back to the node's own `children`.
     */
    childIds?: (node: AnyNode, nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>) => AnyNodeId[]
  }
  /**
   * Selection-proxy behavior overrides. A node opts into proxying by writing
   * `metadata.nodeSelectionProxyId` (see `lib/selection-proxy.ts` for the
   * metadata contract); grouped affordances (move / rotate) then key off the
   * proxy target. `bypassDirectPick` lets a kind keep the proxy for those
   * grouped affordances while still routing a direct canvas pick to the
   * clicked node itself — e.g. corner-generated cabinet modules stay
   * individually selectable even though they proxy to their run.
   */
  selectionProxy?: {
    /** Return true when a direct pick of `node` should select it instead of
     * its resolved proxy target. */
    bypassDirectPick?: (node: AnyNode, proxyTarget: AnyNode) => boolean
  }
  /**
   * Geometry reads sibling/parent/child nodes (e.g. wall miters, opening
   * dimensions); the floor-plan layer must rebuild it whenever a
   * sibling-affecting node is being dragged live.
   */
  floorplanDependsOnSiblings?: boolean
  /**
   * Optional hook for kinds whose floor-plan cache invalidation reaches beyond
   * the default framework relationships (wall junction neighbours, host wall
   * opening cuts, gutter siblings under one roof). Called when a node of this
   * kind has a live drag/override in flight; returns the extra entry ids that
   * must rebuild this frame.
   */
  floorplanAffectedIds?: (args: {
    nodeId: AnyNodeId
    node: AnyNode
    nodes: Record<AnyNodeId, AnyNode>
    liveTransforms: Map<string, LiveTransformLike>
    liveOverrides: Map<string, Record<string, unknown>>
  }) => readonly AnyNodeId[]
  /**
   * Optional hook letting a kind project the `useLiveNodeOverrides` map
   * into a fresh `nodes` snapshot before its `def.floorplan` builder
   * runs. The floor-plan layer calls this when present and passes the
   * returned map both as the builder's `ctx` source AND as the
   * effective node (so the kind's own override lands in `effectiveNode`).
   *
   * Used by wall, whose miter joins read sibling walls via
   * `ctx.siblings`: during a 2D drag the moved wall + its linked
   * neighbours publish per-frame `{ start, end, curveOffset }`
   * overrides, and the floor-plan must merge those into every wall
   * the builder can see — otherwise miter math snaps back to the
   * committed positions while the cursor moves. Kinds whose previews
   * are self-contained leave this unset and the layer hands the raw
   * `nodes` through.
   *
   * Return the input `nodes` unchanged when no override is relevant
   * so the caller can short-circuit.
   */
  floorplanSiblingOverrides?: (args: {
    nodeId: AnyNodeId
    nodes: Record<AnyNodeId, AnyNode>
    liveTransforms: Map<string, LiveTransformLike>
    liveOverrides: Map<string, Record<string, unknown>>
  }) => Record<AnyNodeId, AnyNode>
  /**
   * Typed connection points this kind exposes (duct/pipe open ends,
   * fitting collars, equipment plenums). Pure function of the node —
   * returns LEVEL-LOCAL positions/directions (the kind applies its own
   * transform). Consumed by placement tools for port-snapping and, in a
   * later slice, by the system graph for connectivity. Kinds with no
   * connectable geometry omit this. `ctx` stays optional for API v1 (R1):
   * hosts must always pass it, and an implementation falls back to the
   * stored pose only when it is absent.
   */
  ports?: (node: z.infer<S>, ctx?: EvaluationContext) => NodePort[]
  system?: SystemContribution
  tool?: LazyComponent
  /**
   * Stage-D drag-affordance components — one per kind-owned editor mode
   * triggered by `useEditor` state. Component receives `{ node }` as its
   * sole prop. Lazy-loaded by ToolManager when the corresponding editor
   * state activates (e.g. `curvingFence` → `affordanceTools.curve`).
   *
   * Each component is the thin React wrapper around a pure DragAction
   * primitive that lives in the kind's `actions/` folder. The split keeps
   * the action data unit-testable while letting the wrapper consume
   * `useDragAction` + cursor visuals.
   *
   * Generic record so per-kind state names don't need to land in the
   * core type system. ToolManager looks up by string key.
   */
  affordanceTools?: Record<string, () => Promise<{ default: ComponentType<any> }>>
  affordances?: Affordance<z.infer<S>>[]
  /**
   * Contextual shortcut hints shown by `HelperManager` when this kind's
   * tool is active. Pure data — `HelperManager` renders these via a
   * generic <RegisteredToolHelper>. Drops the need for a hand-written
   * `<XxxHelper>` component per kind.
   *
   * Static array for now (covers ~all current uses). If a kind needs
   * state-dependent hints (e.g. different keys during a drag), it keeps
   * its bespoke helper component instead.
   */
  toolHints?: ToolHint[]

  /**
   * HUD hints for the kind's own reshapes, keyed by reshape name (see
   * `affordanceTools`): shown while a node of this kind is in that `reshaping`
   * scope, with the same chips and visibility rules as `toolHints`. `move` also
   * stands in for the generic rows while such a node is carried.
   */
  affordanceHints?: Record<string, ToolHint[]>

  /**
   * Pick-one option rows for this kind's build tool, rendered by the shared
   * `<ToolOptionsPanel>` in whichever sidebar the host mounts it (see
   * `ToolOption`). E.g. the roof's 'Create from: Draw / Room'.
   */
  toolOptions?: readonly ToolOption[]
  /** The keys that go through what the kind can be while it is put down (a door's type and style). */
  toolChoices?: readonly ToolChoice<z.infer<S>>[]
  /** Whether the shared tool has what it needs to start; it takes no input until then. */
  toolReady?: () => boolean

  /**
   * Which snapping profile this kind uses, so the editor's contextual snapping
   * HUD + snap math + force-place affordance are node-declared rather than
   * switched on the kind name (`'item'` free object vs `'structural'` wall/slab/
   * surface — see `SnapProfile`). The angle lock is derived from the *action*
   * (setting direction), not declared here. Also gates the "force place" hint:
   * structural kinds don't collision-reject, so they don't show it.
   * Omit it for kinds whose placement/move tools haven't moved onto the unified
   * snapping model yet — they get no snapping chip (no Shift-cycle) until they do.
   */
  snapProfile?: SnapProfile

  /** Structural target offered to drawing and point-handle snaps in every snapping mode. */
  drawingSnap?: 'point' | 'segment'

  /**
   * How far a point of this kind, drawn or dragged, reaches for the lines beside it. Without it,
   * a point catches every structural target in each mode but Off.
   */
  pointSnap?: PointSnap

  /**
   * For `structural` kinds: does drafting this kind set a DIRECTION (so the
   * angle-lock snapping mode is meaningful)? Wall/fence/slab/ceiling drafting
   * draws directed edges → `true` (the default). Roof/stair/elevator are placed
   * as axis-aligned footprints, not directional draws → `false`, so their
   * drafting uses the no-angle `polygon` snap context (grid / lines / off)
   * instead of the angle-bearing `wall` context. Ignored for `item` kinds
   * (their context never carries an angle lock).
   */
  snapDraftDirectional?: boolean

  /**
   * Optional translucent preview of the node — used by the move tool to
   * show where the node will land, and by the placement tool's cursor.
   * Receives the partially-resolved node (or a default-shaped stub during
   * placement before any commit has happened). Phase 4 may merge this with
   * the renderer behind an `opacity` prop.
   */
  preview?: () => Promise<{ default: ComponentType<{ node: z.infer<S> }> }>

  presentation?: Presentation
  mcp?: McpOverrides

  /**
   * Optional keyboard shortcut handlers contributed by the kind. The
   * editor's keyboard hook looks these up by event name (`r` for R /
   * Shift+R, `t` for T / Shift+T) and runs the matching handler when
   * the user presses that key with a single node of this kind
   * selected. The fallback rotation behaviour kicks in only when the
   * action's `appliesTo` returns false.
   *
   * Replaces editor-side per-kind switches in `use-keyboard.ts` — a
   * kind that wants to override R / T just sets this field instead of
   * extending a hand-written `if/else` chain. Door / window are
   * legacy direct calls today (follow-up: migrate them under this
   * capability too).
   */
  keyboardActions?: KeyboardActions

  /**
   * In-world resize / move arrows shown when this kind is selected.
   *
   * Pure descriptors — no React, no Three.js. The editor's generic
   * `<NodeArrowHandles>` reads this list and mounts the matching arrow
   * components with shared drag plumbing, replacing per-kind
   * `<XxxSideHandles>` files for the common cases.
   *
   * Static array, or a function for shape-dependent affordances
   * (column `crossSection` / `supportStyle`, stair-segment `segmentType`,
   * curved-vs-straight stairs). See `./handles.ts` for the variant union.
   *
   * Bespoke chrome that doesn't fit the descriptor model (wall corner
   * leader dashes, fence curving, items with `attachTo`) stays as a
   * custom React component mounted alongside.
   */
  handles?: HandleListInput<z.infer<S>>

  /**
   * What one node of this kind costs the frame, read by verify_scene's `geometryBudget`
   * (`agent-operations/geometry-perf-checks.ts`). Pure: no React, no Three.js, no scene reads
   * beyond `ctx.nodes`. `drawsEstimate` is an uncalibrated pre-batching estimate (meshes ×
   * material groups) and only ranks kinds; it never gates.
   */
  perfCost?: (node: z.infer<S>, ctx: NodePerfCostContext) => NodePerfCost
}

export type NodePerfCostContext = { nodes: Readonly<Record<string, AnyNode>> }

export type NodePerfCost = {
  /** Draw calls the node issues before scene batching, estimated (meshes × material groups). */
  drawsEstimate: number
  /** Lights the node adds to the scene. */
  lights: number
  /** Of `lights`, those that render a shadow map. */
  shadowLights: number
  /** Planar water surfaces (each a mirrored reflection pass). */
  waterSurfaces: number
}

export type NodeCategory = 'site' | 'structure' | 'furnish' | 'analysis' | 'utility'

// ─── Keyboard actions ────────────────────────────────────────────────

export type KeyboardActions = {
  /** R / Shift+R primary action. */
  r?: KeyboardAction
  /** T / Shift+T secondary action. */
  t?: KeyboardAction
  /** E interaction action — operate the node (doors, drawers, appliances). */
  e?: KeyboardAction
  /**
   * Set for kinds whose R/T rotation turns around a user-cyclable world
   * axis (Alt cycles Y → X → Z) — duct / pipe fittings with full 3D
   * orientation. The floating action menu reads this to surface the
   * active-axis pill above the selected node; kinds with plain Y-only
   * rotation omit it.
   */
  axisCycling?: boolean
}

export type KeyboardAction = {
  /**
   * Predicate that gates the action. Return `false` when the
   * keystroke should fall through to the editor's default behaviour
   * for this kind (typically rotation). Skylight uses this to short-
   * circuit the action for non-operable type variants.
   */
  appliesTo: (node: AnyNode) => boolean
  /**
   * Run the action. The editor handles `preventDefault` and the
   * shared sfx — the handler should only touch scene / interactive
   * state.
   */
  run: (node: AnyNode) => void
  /**
   * Set when this key is not a turn: flipping an opening or a wall-mounted
   * object to its host's other face, or opening a skylight. A node whose R
   * applies with a verb never turns freely (no R/T steps, rotate handle or
   * Cmd-drag rotate), and T without its own action does nothing on it.
   * Unset (plugin API v1, fittings) means the action is the node's turn.
   */
  verb?: 'flip' | 'open'
}

// ─── Presentation (tool palette + UI surface) ────────────────────────

/**
 * UI metadata for surfacing a node kind in the tool palette and elsewhere.
 * Phase 4 ships the consumer (auto-derived palette buttons); definitions can
 * declare this from Phase 2 onward so the spike's `column` and `shelf` show up
 * correctly the moment the palette consumes the registry.
 */
export type Presentation = {
  /** Sentence-case label shown in palette buttons, breadcrumbs, etc. */
  label: string
  /** Optional longer tooltip / help text. */
  description?: string
  /**
   * Per-node names for a kind that spans several building classes (the general element).
   * `of` returns the class of a node, or of the part `subId` addresses; `labels` names every
   * class in sentence-case English, so the editor extracts and translates them like `label`
   * and titles, actions and hints say "Move column" rather than "Move element".
   */
  classes?: {
    labels: Readonly<Record<string, string>>
    of: (node: AnyNode, subId: string | null, get: (id: AnyNodeId) => AnyNode | undefined) => string
  }
  /** Icon for palette buttons and tree views. */
  icon: IconRef
  /**
   * What a person may ask for when they point at one: three requests at first, and the next ones
   * to try after a change. `noun` completes "Ask about this …"; without it the node's name does.
   */
  ask?: { noun?: string; first: readonly string[]; next: readonly string[] }
  /** Show this kind's registry icon in the canvas/plan placement cursor bubble. */
  cursorIcon?: boolean
  /** Tool palette section. Defaults to `category` when omitted. */
  paletteSection?: 'site' | 'structure' | 'furnish'
  /** Optional presentation-only subgroup used by palette surfaces. */
  paletteGroup?: string
  /** Sort key within a palette section; lower numbers come first. */
  paletteOrder?: number
  /** Set true for kinds that exist but should NOT appear in the palette
   * (containers like `site`/`building`/`level`, internal nodes). */
  hidden?: boolean
  /** Set false when selection is edited directly through in-scene affordances
   * and the generic floating action menu would duplicate or conflict with them. */
  actionMenu?: boolean
  /** Set false to drop the "Find in catalog" action for this kind — for nodes
   * that are placed through a plugin panel rather than a browsable catalog. */
  findInCatalog?: boolean
}

export type IconRef =
  /** Iconify identifier, e.g. `lucide:square`. Matches the @iconify-react
   * setup the editor app already uses for tool icons. */
  | { kind: 'iconify'; name: string }
  /** URL path to a raster or vector asset (PNG/SVG/...). Matches the
   * palette's PNG/SVG assets — use this to share the same artwork
   * between the bottom toolbar and the inspector title. */
  | { kind: 'url'; src: string }
  /** Inline SVG path data. Use for asset packs or plugins that want a custom
   * mark without contributing a React component. */
  | { kind: 'svg'; viewBox: string; path: string }
  /** Custom React component, lazy-loaded. Use sparingly — adds a Suspense
   * boundary per icon. */
  | { kind: 'component'; module: () => Promise<{ default: ComponentType }> }

export type LazyComponent = () => Promise<{ default: ComponentType }>

export type RendererSource<N> =
  | {
      kind: 'parametric'
      module: () => Promise<{ default: ComponentType<{ node: N }> }>
    }
  | { kind: 'glb'; getAsset: (n: N) => AssetRef }
  | { kind: 'instanced-glb'; getAsset: (n: N) => AssetRef }

/**
 * A collective renderer for the baked `/viewer` (see `NodeDefinition.bakeReplaceRenderer`):
 * a lazy module whose default export takes all of one level's `replace` nodes and
 * is portaled into that baked level. Three-free indirection, same as `system`.
 *
 * `resolve` looks up any node of the scene graph the artifact was baked from.
 * The baked viewer never loads that graph into `useScene`, so a renderer that
 * builds from other nodes (its parent site, its siblings) reads them here.
 * `GlbScene` builds it from its `sceneNodes` prop and leaves it undefined when
 * the host omits `sceneNodes`.
 */
export type BakeReplaceRenderer<N> = {
  module: () => Promise<{
    default: ComponentType<{ nodes: N[]; resolve?: GeometryContext['resolve'] }>
  }>
}

export type BakeGeometryBuilder<N> = (node: N, ctx: GeometryContext) => Object3D
export type BakeGeometryAsyncBuilder<N> = (node: N, ctx: GeometryContext) => Promise<Object3D>

export type AssetRef = {
  id: string
  src: string
}

export type SystemContribution = {
  module: () => Promise<{ default: ComponentType<{ sceneApi: SceneApi }> }>
  priority?: number
  /**
   * Whether this system clears the dirty marks of its kind (default `true`). Presentation-only and
   * store-sync systems set `false`, so the normal placement system clears the first mark.
   */
  consumesDirty?: boolean
}

export type McpOverrides = {
  description?: string
  semantic?: boolean
}

export type DuplicateSubtreeCloneArgs = {
  root: AnyNode
  descendants: AnyNode[]
  rootId: AnyNodeId
  rootPatch: Partial<AnyNode>
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
}

export type DuplicateSubtreeCloneResult = {
  root?: AnyNode
  descendants?: AnyNode[]
  parentId?: AnyNodeId | null
}

export type DuplicableConfig = {
  /** 'with-children' preserves the root-only draft lifecycle for childless nodes. */
  subtree?: boolean | 'with-children'
  prepareSubtreeClone?: (args: DuplicateSubtreeCloneArgs) => DuplicateSubtreeCloneResult
  /** Per-node opt-out, e.g. a post its lean-to generates and counts itself. */
  allow?: (args: { node: AnyNode }) => boolean
}

// ─── Capabilities ────────────────────────────────────────────────────

export type DeletableConfig = {
  /** What stands in the node without being its child: a person can choose to delete it as well. */
  contents: (node: AnyNode, nodes: Readonly<Record<AnyNodeId, AnyNode>>) => readonly AnyNodeId[]
}

export type Capabilities = {
  /**
   * How the kind moves. Left out, a kind with a `placement` that stores where it is moves in plan;
   * `false` says that it does not. A registered definition has the config or nothing.
   */
  movable?: MovableConfig | false
  rotatable?: RotatableConfig
  scalable?: ScalableConfig
  hostable?: HostableConfig
  surfacePlacement?: 'floor-only'
  /**
   * @deprecated Ignored: nothing has ever read it. Declare {@link Capabilities.cuts}
   * instead. Kept so plugin API v1 definitions still compile; removed in v2.
   */
  cuttable?: CuttableConfig
  /** Material removed from a host, in its local surface coordinates. */
  cuts?: (node: AnyNode, ctx: CutsContext) => CutIntent[]
  snappable?: SnappableConfig
  surfaces?: SurfacesConfig
  /** The faces it offers to openings and hung things, and what its top can follow. */
  surfaceHost?: SurfaceHost<any>
  /** Where a face of it takes an opening. Absent: an opening stays where it is put. */
  openingRoom?: OpeningRoom<any>
  faceHost?: FaceHostCapability<any>
  duplicable?: boolean | DuplicableConfig
  /** Operation that owns copying a whole assembly or container. */
  duplicateWith?: string
  /** Operation that owns moving it, where its stored points alone do not say the move. */
  moveWith?: string
  /**
   * What it is in a building model: the class IFC, the BIM query and a level's summary give it.
   * A function where the node itself decides, as a stair's landing is a slab.
   */
  bimClass?: BimClass | ((node: AnyNode) => BimClass | undefined)
  /** Exclude from level copies, or identify structure and its removable finishes. */
  levelCopy?: false | { structure?: boolean; materials?: readonly string[] }
  /** Detail in plan coordinates, before the building transform. */
  sceneBounds?: (
    node: AnyNode,
    baseY: number,
    nodes: Readonly<Record<string, AnyNode>>,
  ) => import('../services/scene-bounds').SceneViewBox | null
  /** Which changes invalidate a shared grid and which surfaces this node follows. */
  grid?: {
    changes?: Partial<Record<'outline' | 'room' | 'placement', readonly string[]>>
    follows?: readonly ('covering' | 'floor' | 'level')[]
  }
  deletable?: boolean | DeletableConfig
  groupable?: boolean
  selectable?: SelectableConfig | false
  /**
   * Whether selecting this kind should replace its rendered mesh materials
   * with the editor's selection tint. Defaults to `true`. Set to `false` for
   * hidden interaction nodes whose rendered geometry must retain its authored
   * materials while the node remains selected (for example, paint layers).
   */
  selectionHighlight?: boolean
  interactive?: boolean
  floorPlaced?: FloorPlacedConfig
  /**
   * Opt this kind into node draw batching. Its opaque single-material meshes
   * join its level's shared `BatchedMesh` containers while the node is
   * static; the sources stay mounted, pickable and exported. See
   * `BatchableConfig`.
   */
  batchable?: BatchableConfig
  /**
   * How the node appears when an agent builds it: its construction phase and
   * motion. A kind without it appears at once, with its parent. See
   * `RevealConfig`.
   */
  reveal?: RevealConfig
  /**
   * The fields that make the node's picture: an edit that changes one (a wall bent to a curve, a slab
   * resized) plays the node's reveal again, quickly, instead of jumping. A change to any other field
   * (a name, a colour) stays instant, and so does a change the structure reconciler derives. See
   * `RevealConfig`.
   */
  revealOnEdit?: readonly string[]
  /**
   * What the node is in a floor's plan, for the order a build is revealed in (room by room, wall by
   * wall). Set by a kind that outlines a room (a zone) or bounds rooms along a line (a wall); a kind
   * that sets neither is placed by its own `position`, `polygon` or `start`/`end`. See `RevealLayout`.
   */
  revealLayout?: RevealLayout
  /**
   * The kind divides a floor into rooms, so moving, adding or deleting one can change, join or end
   * rooms. `'body'` when it is built (a wall), `'line'` when it is only drawn (an invisible wall).
   */
  boundsRooms?: 'body' | 'line'
  /**
   * What is painted on parts of the node's floor or ceiling, later over earlier; null for a side it
   * keeps no painted parts of. Written with `paintRegions`.
   */
  paintedRegions?: (
    node: AnyNode,
    side: 'floor' | 'ceiling',
  ) => readonly SurfacePaintRegion[] | null
  /**
   * Whether a change to the node is seen from outside the building, for hosts that follow a change
   * with a camera (Follow Pascal). `true` for a kind that always stands outdoors (a roof and what is
   * mounted on it, a fence, the site); `false` for one that never does, and that holds what is looked
   * at through a cutaway (a storey, a room). A function decides from the node's fields and its
   * surroundings (a wall with an exterior face, an opening in it) and returns `undefined` when the
   * node says nothing. A node whose kind says nothing, or whose function does, is outdoors when what
   * holds it is (a `true` kind, looking up to the first `false` one), or when it stands in no
   * storey. Presentation only.
   */
  exterior?:
    | boolean
    | ((node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) => boolean | undefined)
  /**
   * Plan footprint this kind exposes to the alignment-anchor pool when it
   * isn't `floorPlaced` and isn't a structural primitive the bridge handles
   * directly (wall, slab). Lets a kind self-describe where it sits in plan
   * instead of the core anchor bridge hardcoding it per type. See
   * `AlignmentFootprintConfig`.
   */
  alignmentFootprint?: AlignmentFootprintConfig
  /**
   * Bounds drawn by the 3D drag bounding box during a move. Opt-in: when
   * omitted, the box auto-measures the rendered mesh, which is correct for
   * most kinds. Set this when the rendered mesh tree contains extras the
   * user wouldn't think of as "the thing being dragged" — e.g. an elevator
   * whose mesh includes per-level landing assemblies, and the user expects
   * the box to wrap just the shaft they're moving.
   *
   * `size`: `[width, height, depth]` in the node's local frame.
   * `center`: optional full local center. Use this when the footprint is
   * offset from the node origin, such as a composite cabinet run after modules
   * have been deleted or shifted.
   * `centerY`: optional Y center; defaults to `size[1] / 2` (box sits on
   * the ground plane). Override when the local origin isn't at the base.
   */
  dragBounds?: (
    node: AnyNode,
    nodes?: Readonly<Record<string, AnyNode>>,
  ) => { size: [number, number, number]; center?: [number, number, number]; centerY?: number }
  roofAccessory?: RoofAccessoryConfig
  /**
   * The kind roofs: a node of it is one face of the roof that holds it (a plugin's solved roof
   * plane), as a segment is one of the roof's masses. A roof lists it in `children` beside its
   * segments and renders it through the kind's own renderer under the roof's transform, so hiding,
   * selecting or deleting the roof takes its faces with it; the readers of a roof's extent and
   * heights (the storey it covers, the walls it stands on, a view's frame) count it through
   * `outline` and `heightAt`. See `RoofsCapability`.
   */
  roofs?: RoofsCapability
  /**
   * What a node is in the shell of its storey: a floor, a ceiling, a room, a side, an opening or a
   * roof. The viewer adds these up to know which rooms can be seen from outside, and leaves out the
   * draws of the furniture in the others. See `EnclosureContribution`.
   */
  encloses?: EnclosesCapability
  /**
   * The kind stands in rooms and is no part of the building, so it is not drawn while nothing of
   * its room shows. Declare it only where a missing one is never seen: an undeclared kind is
   * always drawn. A function says more of each piece: how big it is, and how it stands there. See
   * `Furnishing`.
   */
  furnishes?: FurnishesCapability
  /**
   * How edits and dirty state on this kind interact with enclosed indoor daylight room probes
   * (`'ignore'` for exterior/landscape/reference kinds, `'exterior-build'` for async exterior
   * builders that pause probe capture without resetting rooms). Omitted participates normally.
   */
  roomProbes?: RoomProbeParticipation
  /**
   * Non-shadow-casting architectural detail meshes of this kind (trims, hardware, glazing bars,
   * capitals) may be pooled for distance culling on linked storeys. Undeclared kinds are always
   * drawn.
   */
  cullableDetail?: true
  /**
   * Vertical span and storey-presentation rules for nodes that cross multiple levels (e.g.
   * multi-storey facades, shafts, elevators). The level presentation system queries this instead
   * of switching on built-in kinds so plugins participate in clipping, storey slicing and captures.
   */
  transversal?: TransversalCapability
  /**
   * Architectural exterior glazing role (`'facade'` or `'envelope'`) for daylight opening-glass
   * treatment. Kinds declaring `transversal` with `unclippedRole: 'envelope'` automatically qualify
   * as `'envelope'` unless they declare `exteriorGlazing` directly.
   */
  exteriorGlazing?: ExteriorGlazingCapability
  /**
   * Kind cuts a hole in the ceiling surface it is attached to (e.g. recessed
   * downlights). The viewer's `CeilingSystem` calls this for each child of a
   * ceiling to collect extra holes before triangulating. See `CeilingCutCapability`.
   */
  ceilingCut?: CeilingCutCapability
  paint?: PaintCapability
  /**
   * In-scene click action dispatch (e.g. a cooktop knob toggling its burner).
   * The editor's selection-manager walks the pointer hit's object chain
   * through `resolveTarget`; when it returns non-null, `activate` runs and a
   * `true` return consumes the click (no selection change). Keeps interactive
   * sub-meshes registry-driven instead of `if (node.type === '<kind>')` arms
   * in the editor.
   */
  sceneAction?: SceneActionCapability
  /**
   * Moving parts people run: Play/Stop in the action menu, E, and the
   * walkthrough read this instead of a kind name, so any kind (plugins
   * included) gets them by declaring it. See `MechanismCapability`.
   */
  mechanism?: MechanismCapability
  /**
   * Lights a viewer switches on and off: the editor's all-lights switch reads
   * this instead of a field name, so only kinds that declare it are switched.
   * See `LightingCapability`.
   */
  lighting?: LightingCapability
  /**
   * Declares the kind's paintable slots — the `{ slotId, label, default }`
   * contract shared by items (scanned from the GLB) and procedural kinds
   * (declared here). Procedural generators tag their emitted geometry with
   * `userData.slotId` and resolve each slot's material from
   * `node.slots[slotId]` → this declaration's `default` → role colour. The
   * declaration is a function of the node because a kind's slot set can depend
   * on its parameters (a shelf has a `back` slot only when it has a back).
   */
  slots?: (node: AnyNode) => SlotDeclaration[]
  /**
   * Kind is placed by clicking on a wall (door, window). When set, the
   * floor-plan layer lets wall background clicks pass through during
   * placement / move-on-wall — the placement tool's `wall:click` event
   * needs the SVG's `findClosestWallPoint` handler to run; without
   * this the wall's registry entry would swallow the click via
   * `handleSelect`. Read by `FloorplanRegistryLayer` when `movingNode`
   * is set, so the active move can suspend wall selection.
   */
  wallOpeningPlacement?: boolean
  /**
   * Instances of this kind contain levels. When such a node is being
   * moved, the floor-plan layer falls back to the moving node's id as
   * the ambient building context — so the floor under the cursor keeps
   * rendering dimmed throughout the gesture even though the explicit
   * selection may have been cleared as part of the move handoff. Set
   * on building; future container kinds (e.g. annexes) opt in by
   * declaring the same flag.
   */
  floorplanLevelContainer?: boolean
  /**
   * Names of schema fields on this kind that are *host references* —
   * values derived from where the node is placed (rather than declared
   * by the user as part of the kind's parametric configuration). Read
   * by host apps at preset-save time to strip these from the stored
   * payload so a placed instance gets fresh host links at the new
   * placement site (e.g. a door snapshot loses `wallId`/`wallT`; at
   * placement the auto-attach UX re-derives them from the wall under
   * the cursor).
   *
   * Kinds with no host refs omit this field (default `[]`).
   *
   * Examples:
   *   - door: `['wallId', 'wallT']` (door hosted on a wall)
   *   - window: `['wallId', 'wallT']`
   *   - item with `attachTo`: depends on the asset; the kind's
   *     `defaults()` or the dragging logic populates it dynamically.
   */
  hostRefFields?: string[]
  /**
   * Persisted links and content namespaces. Partial declarations override
   * only the named paths; undeclared plugin links retain graph-copy semantics.
   */
  refs?: readonly ReferenceDeclaration[]
  /**
   * Where the node is stored on its level, for a kind that keeps it in other fields than the usual
   * ones: `position` with `rotation`, `start` and `end` with `path`, `polygon` with `holes`, `outline`.
   * An agent moves a plugin's object only where its kind says it: every point it is drawn by.
   */
  place?: NodePlace
  /**
   * The kind stores assembly layers in an optional `assembly` field (F2) and
   * says how they stack. Frozen contract, not read yet: WL-02 compiles wall
   * layers and RL-01 roof layers from it.
   */
  assembly?: AssemblyHostConfig
  /**
   * Whether instances of this kind can be saved as a reusable preset
   * (unified `items` catalog, `kind='preset'`). The editor itself does
   * not act on this flag — host apps read it to gate "save as preset"
   * UI on the selected node. Default resolution (callers should use the
   * `isPresettable(def)` helper rather than reading this directly):
   *
   *   - explicit `true`  → presettable
   *   - explicit `false` → not presettable
   *   - undefined        → presettable when `def.parametrics` exists
   *
   * Structural / utility kinds (level, building, site, zone, spawn,
   * guide, scan, item) opt out explicitly because saving them as a
   * standalone preset has no meaning — items already have their own
   * catalog, scans/guides carry user-uploaded imagery, and the rest
   * are non-leaf scene containers.
   */
  presettable?: boolean
  /**
   * Instances of this kind are created by operating a build tool and
   * drawing on the grid (clicking points), rather than dropping a
   * finished instance. The tool id equals the node `type`. Host apps may
   * seed the tool's starting parameters via
   * `useEditor.setToolDefaults(type, params)` before activating it — the
   * tool's create path merges those defaults when minting the node and
   * clears its own entry on deactivation. Used so placing a saved preset
   * of a drawn kind contributes its build parameters (a fence's
   * height / style / post spacing) while the user draws the fresh span,
   * and so a future "small / medium / large" picker can prime the same
   * tool. Read via the `isDrawnViaTool(def)` helper. Default `false`.
   */
  drawTool?: boolean
}

/**
 * Per-kind paint behaviour. Lets the editor's selection-manager
 * route paint hover / click / preview through a generic dispatcher
 * instead of adding an `if (node.type === '<kind>')` arm for every
 * paintable kind.
 *
 * The capability owns the four kind-specific decisions:
 *   1. Which logical surface (`role`) the click landed on.
 *   2. The patch to commit on click.
 *   3. How to apply a preview material to the registered mesh
 *      subtree for that role (which mesh, which slot).
 *   4. How to read the currently-effective material for a role —
 *      drives the color picker's "current value" indicator.
 *
 * The editor still owns the visual chrome — hover/cursor styling,
 * the `selectedMaterialTarget` round-trip, the paint-mode toolbar.
 * Kinds with no paint behaviour omit `paint`.
 */
/**
 * One paintable slot a kind exposes. `slotId` is the stable key written into
 * `node.slots`; `label` is the human name (sentence case). `default` is the
 * slot's fallback appearance when no override is set — either a `MaterialRef`
 * (`library:<id>` / `scene:<id>`) or a `#rrggbb` colour. Mirrors the shape
 * items derive from their GLB material names.
 */
export type SlotDeclaration = {
  slotId: string
  label: string
  default?: string
}

/** How far one paint click spreads: the editor's painter application scopes. */
export type PaintScopeId = 'single' | 'object' | 'matching' | 'room'

/** A surface's own scope set — see `PaintCapability.scopes`. */
export type PaintSurfaceScopes = {
  scopes: PaintScopeId[]
  labels?: Partial<Record<PaintScopeId, string>>
  /** The role a click paints under `scope`; the hovered role when omitted. */
  roleFor?: (scope: PaintScopeId) => string
}

export type PaintCapability = {
  /**
   * Material-picker target represented by this paint capability. Omit when
   * the kind should not show up as a toolbar target from plain selection.
   */
  materialTarget?: MaterialTarget
  /**
   * Opt this kind into the painter's `room` application scope: a paint click
   * spreads to every same-kind node bounding the clicked node's room (walls and
   * slabs). The room geometry is resolved by the editor from `Space.polygon`;
   * this flag only declares that the kind participates.
   */
  roomScope?: boolean
  /**
   * Resolve which logical surface the user clicked. Returns `null`
   * when the face shouldn't be painted (e.g. interior slot exposed
   * by accident, normal too oblique for an unambiguous side).
   */
  resolveRole: (args: PaintResolveArgs) => string | null
  /**
   * Optional: label for a role that is NOT one of the kind's declared slots.
   * A slab plate resolves per-room roles carrying a zone id, which would read
   * back to the user as the raw id. Return `null` to keep the derived label.
   */
  roleLabel?: (node: AnyNode, role: string) => string | null
  /**
   * Optional: the application scopes a surface offers itself, in place of the
   * derived set (`single`, plus `object` / `matching` / `room` from the node's
   * slots, asset and `roomScope`). `labels` names a scope over its generic
   * label; `roleFor` is the role a click paints under a wider scope (a roof
   * gable's `matching` paints every gable of the roof). Return `null` to keep
   * the derived set.
   */
  scopes?: (node: AnyNode, role: string) => PaintSurfaceScopes | null
  /**
   * Build the node-update patch that applies the new material at
   * `role`. Returned partial is merged into the node by the editor.
   */
  buildPatch: (args: PaintPatchArgs) => Partial<AnyNode>
  /**
   * Optional: fully own the click-commit instead of the default
   * `updateNode(node.id, buildPatch(...))`. Kinds whose commit has a side
   * effect (items create a scene material for one-off colours, then store a
   * `scene:<id>` ref) implement this; kinds that just patch the node omit it.
   * Must perform its mutations as a single undo step.
   */
  commit?: (args: PaintPatchArgs) => void
  /**
   * Apply a preview to the kind's registered mesh subtree at
   * `role`. The kind builds whatever preview material(s) it needs
   * (single material, full material array, multi-slot patch — all
   * up to the kind) and swaps them in. Returns a cleanup callback
   * that restores the original assignments; the editor calls it
   * when the preview ends (hover changes, paint commits, paint
   * cancels).
   *
   * Returning `null` means the kind couldn't preview at this role
   * (typically because the registered mesh isn't mounted yet); the
   * editor falls back to the "not-allowed" cursor.
   */
  applyPreview: (args: PaintPreviewArgs) => ((() => void) & { commit?: () => void }) | null
  /**
   * Read the currently-effective material for `role` on `node`,
   * after walking any parent-fallback chain (segment → parent roof,
   * etc.). Powers `resolveActivePaintMaterialFromSelection` — when
   * the user has a paint target selected, the editor uses this to
   * show the role's current value in the picker.
   *
   * Returns `null` when the role doesn't apply to this kind.
   */
  getEffectiveMaterial?: (args: PaintEffectiveMaterialArgs) => {
    material: MaterialSchema | undefined
    materialPreset: string | undefined
  } | null
}

/**
 * Per-kind in-scene click actions. A kind that builds interactive sub-meshes
 * (a gas-hob knob, a switch) tags them via `userData` in its geometry builder,
 * resolves the tag back out of the pointer hit in `resolveTarget`, and runs
 * the state change in `activate`. The editor owns only the generic dispatch:
 * walk the hit object's parent chain, and when `resolveTarget` returns
 * non-null, call `activate`; a `true` return consumes the click.
 *
 * `activate` receives a `SceneApi` so the kind never imports `useScene`
 * directly; transient animation frames may write through
 * `useLiveNodeOverrides` + `markDirty` and commit once at the end.
 */
export type SceneActionCapability<T = unknown> = {
  /** Extract this kind's action target from one object in the hit chain. */
  resolveTarget: (object: { userData: Record<string, unknown> }) => T | null
  /** Run the action. Return `true` to consume the click (skip selection). */
  activate: (node: AnyNode, target: T, sceneApi: SceneApi) => boolean
}

export type MechanismPart = {
  id: string
  label: string
  icon?: 'shutters'
  verb?: 'open' | 'run'
  has: (node: AnyNode) => boolean
  isOn: (node: AnyNode, state: InteractiveState) => boolean
  set: (node: AnyNode, on: boolean) => void
}

/**
 * A kind's moving parts (a fan's spin, doors, an articulated asset's joints).
 * Operating state is transient: `set` writes `useInteractive`, never the node,
 * so running a mechanism never enters undo, autosave or collaboration. A kind
 * with a single switch keeps it in `useInteractive.mechanisms`.
 */
export type MechanismCapability = {
  parts?: MechanismPart[]
  /** Whether this node has anything to run. */
  has: (node: AnyNode) => boolean
  /** Whether any of its mechanisms is running. */
  isOn: (node: AnyNode, state: InteractiveState) => boolean
  /** Starts or stops all of them. */
  set: (node: AnyNode, on: boolean) => void
  /** Walkthrough wording: `open` parts open and close; `run` parts (the default) turn on and off. */
  verb?: 'open' | 'run'
  /** Action-menu glyph: openable kinds show their own instead of Play/Stop. */
  icon?: 'door' | 'window'
  /**
   * `false`: the editor's action menu leaves out the generic Open/Close (or Play/Stop) button,
   * because the kind's own action-menu contribution operates the node there (a gate's button
   * saves its open angle). The walkthrough and the viewer's callout still run the mechanism.
   */
  actionMenu?: false
  /**
   * `true`: the parts move through the node's own geometry and the kind emits
   * `mechanism:settled` once they are at rest. The walkthrough's close sound waits for it,
   * so the latch lands with the parts, as a built-in door's does.
   */
  settles?: true
}

/**
 * A kind's lights, as a viewer switches them (a lamp, a street light). Like a
 * mechanism, the switch is transient: `set` writes `useInteractive`, never the
 * node, so it never enters undo, autosave or collaboration, and works in a
 * read-only scene. The saved node keeps its authored state. A kind with a single
 * switch keeps it in `useInteractive.lights`.
 */
export type LightingCapability = {
  /** Whether this node has lights to switch. */
  has: (node: AnyNode) => boolean
  /** Whether its lights are lit as shown now, a viewer's switch included. */
  isOn: (node: AnyNode, state: InteractiveState) => boolean
  /** Lights or darkens all of them, for viewing only. */
  set: (node: AnyNode, on: boolean) => void
}

export type NodeQuickActionIcon = 'add-left' | 'add-right' | 'add' | 'convert'

export type NodeQuickActionResult = {
  selectedIds?: AnyNodeId[]
}

/** `self` = the node alone, for actions that need nothing around it. */
export type NodeQuickActionNodeScope = 'self' | 'family' | 'level'

export type NodeQuickAction = {
  id: string
  label: string | MessageDescriptor
  title?: string | MessageDescriptor
  /**
   * Builtin glyph token (side-add arrows, convert) or an {@link IconRef}
   * for kind-owned marks — quick actions with bespoke glyphs ship them
   * from the kind's package instead of the menus hardcoding per-action
   * SVG.
   */
  icon?: NodeQuickActionIcon | IconRef
  disabled?: boolean
  /** Whether pressing a disabled action should acknowledge its blocked state. */
  blockedFeedback?: boolean
  history?: 'single'
  run: (args: { node: AnyNode; sceneApi: SceneApi }) => NodeQuickActionResult | undefined
}

export type NodeQuickActionProvider<N> = (args: {
  node: N
  nodes: Readonly<Partial<Record<AnyNodeId, AnyNode>>>
}) => NodeQuickAction[]

export type PaintResolveArgs = {
  node: AnyNode
  /**
   * The geometry's material-slot index resolved from the pointer
   * hit (via three.js groups). `null` when no group covers the
   * face.
   */
  materialIndex: number | null
  /** Optional: hit surface normal. Wall uses this for its interior/exterior split. */
  normal?: readonly [number, number, number]
  /** Optional: hit local position. Wall uses this to confirm the side. */
  localPosition?: readonly [number, number, number]
  /** Optional: name of the three.js object that received the hit. Stair uses this. */
  hitObjectName?: string
  /** Optional: the three.js object that received the pointer hit. Items read userData.slotId off it. */
  hitObject?: Object3D
  /** Instance hit within an uncompiled InstancedMesh. */
  instanceId?: number
  /**
   * Optional: the pointer's world ray, so a kind can re-raycast its OWN subtree
   * to pick the precise sub-mesh under the cursor — independent of what the
   * shared scene raycast hit first. Door/window use this: their opening proxy
   * (a proud invisible cutout) wins the scene raycast over the wall in front of
   * the recessed door body, then they re-raycast their parts to find the slot.
   */
  ray?: Ray
}

export type PaintPatchArgs = {
  node: AnyNode
  role: string
  material: MaterialSchema | undefined
  materialPreset: string | undefined
}

export type PaintPreviewArgs = {
  node: AnyNode
  role: string
  material: MaterialSchema | undefined
  materialPreset: string | undefined
  root: Object3D
  /** Host snapshot used for parent finishes and per-flight overrides. */
  nodes?: Record<AnyNodeId, AnyNode>
  /** Shared palette from the same host snapshot; absent means no scene palette. */
  materials?: Record<SceneMaterialId, SceneMaterial>
}

export type PaintEffectiveMaterialArgs = {
  /** Host palette for resolving scene material refs without reading a store. */
  materials?: Record<SceneMaterialId, SceneMaterial>
  node: AnyNode
  role: string
  /** Snapshot of the scene `nodes` map — kinds whose effective material walks the parent chain (roof-segment → roof) read parents through it. */
  nodes: Record<AnyNodeId, AnyNode>
  /**
   * Resolve what the surface shows, falling through to the finish an unpainted
   * derived role draws with (the eyedropper). A slot role's declared `default`
   * stays the caller's to apply.
   */
  rendered?: boolean
}

/**
 * Kinds mounted on a roof segment, their parent: that is what they are cut
 * in, and what is built again when they change. Presence of this
 * capability tells the viewer's roof-merge loop two things:
 *
 *   1. **Dirty cascade.** When the accessory is dirtied (move / resize /
 *      reparent), the host segment's parent roof needs a re-merge —
 *      otherwise the merged shell shows the previous cut shape. The
 *      generic loop clears the accessory's dirty bit and queues the
 *      parent roof.
 *   2. **Optional CSG cut.** When `buildCut` is set, the merge loop
 *      subtracts the returned geometry from the host segment's shin /
 *      deck / wall brushes so the accessory has a clean hole to poke
 *      through. Returned geometry is SEGMENT-LOCAL; the viewer welds
 *      vertices, attaches a single material group, and wraps it in a
 *      `three-bvh-csg` Brush — core stays free of three-bvh-csg deps
 *      and kinds don't need to import it.
 *
 * Use `buildCut` when the kind pokes THROUGH the roof (skylight,
 * dormer). Kinds that sit ON TOP (vents, solar panels) declare the
 * capability without `buildCut` — the cascade still fires but no CSG
 * cut runs.
 */
export type RoofAccessoryConfig = {
  buildCut?: (node: AnyNode, hostSegment: AnyNode) => BufferGeometry | null
  /**
   * Which segment brushes `buildCut` subtracts from. Wall-face openings
   * (door / window) cut only the wall brush — subtracting the same box
   * from the shin / deck slabs is pointless work and creates tangential
   * / coplanar CSG cases near the gable and shed slopes. Defaults to
   * all three (skylight / dormer genuinely poke through the deck).
   */
  cutScope?: 'all' | 'wall'
  /**
   * The kind's own dirty-driven geometry system consumes its dirty
   * marks (door / window via DoorSystem / WindowSystem, which already
   * cascade to the host segment through `parentId`). The roof-merge
   * loop must then leave those marks alone — consuming them would
   * starve that system whenever it defers a rebuild (mesh not mounted
   * yet, per-frame rebuild budget exhausted).
   */
  dirtyHandledByOwnSystem?: boolean
}

/**
 * One face of the roof holding the node, in that roof's frame: metres, `[x, z]` in its plan and
 * heights up from its origin. A roof standing unturned at its level's origin holds its faces in
 * the level's frame.
 */
export type RoofsCapability = {
  /** The face's outline in its roof's plan, corners in order. */
  outline: (node: AnyNode) => readonly (readonly [x: number, z: number])[]
  /**
   * The height of the face's top surface over its roof's origin at a point of its outline. Readers
   * take a face's lowest and highest points at the outline's corners, so a curved face gives an
   * outline dense enough to hold them.
   */
  heightAt: (node: AnyNode, x: number, z: number) => number
}

/**
 * Capability for kinds that cut a hole in their host ceiling when the node is
 * attached to a ceiling surface (e.g. recessed downlights). The viewer's
 * `CeilingSystem` queries children of a ceiling for this capability and merges
 * the returned polygons as extra holes before triangulating, keeping the viewer
 * free of per-kind branching.
 *
 * Returns a rotated-rectangle footprint in ceiling-local [x, z] plan space —
 * the same coordinate space as `CeilingNode.polygon` and `.holes`. Return
 * `null` when this particular instance should not cut a hole (e.g. a
 * non-recessed variant of the same kind).
 */
export type CeilingCutCapability = {
  buildCeilingHole: (node: AnyNode) => Array<[number, number]> | null
  /**
   * Holes this kind cuts in `ceiling` that no child of it reports, such as a node
   * whose live move preview sits on this ceiling while it still belongs to another.
   */
  holesFor?: (ceiling: AnyNode) => Array<Array<[number, number]>>
}

/**
 * The face body layers stack inward from: a wall's `front` face (+n), a
 * slab's `top`, a ceiling's `underside`, or a roof's `covering`-top plane
 * (every facet's `facet:<id>:covering` patch).
 */
export type AssemblyReference = 'front' | 'top' | 'underside' | 'covering'

/**
 * Host declaration for assembly layers (F2, `editor-fidelity-foundations.md`
 * §2.3). Each host keeps its own datum rule instead of one offset equation.
 */
export type AssemblyHostConfig = {
  reference: AssemblyReference
  /** The axis layer thickness runs along: the reference face's normal, or vertical. */
  measure: 'normal' | 'vertical'
  /**
   * The body thickness the host stores (a wall's `thickness`), which must
   * equal the sum of its layers: the stack sets it and writers re-derive it.
   * `null` when the host stores none (roofs).
   */
  body: (node: AnyNode) => number | null
  /** Accepts `assembly.backing` (slabs, ceilings). Absent = refused. */
  backing?: boolean
}

export type CapabilityCtx = { node: AnyNode }

/** What a cut publisher may read: the scene, to find its host and the host's frame. */
export type CutsContext = { host?: AnyNode; nodes: Readonly<Record<AnyNodeId, AnyNode>> }

export type MovableConfig = {
  /** Resolve the stored pose after snapping, during preview and again on commit. */
  resolvePosition?: (args: {
    node: AnyNode
    position: [number, number, number]
    nodes: Readonly<Record<string, AnyNode>>
  }) => [number, number, number]
  axes: ReadonlyArray<'x' | 'y' | 'z'>
  gridSnap?: boolean
  /** Keep an existing floor-placed node on its current level and visual elevation while dragging. */
  preserveLevelAndElevation?: boolean
  /** Allow an ordinary primary-button body drag to enter the move tool. */
  directDrag?: boolean
  /** An outline that is picked up by its body alone: no point in its middle moves it. */
  byBody?: boolean
  /**
   * Pin the dragged node to the cursor (absolute placement) instead of the
   * default offset-preserving drag, where the node moves by the cursor's
   * delta from where the drag started. Offset preservation suits large
   * furniture you grab by an edge; small connector-like kinds (duct
   * fittings) read as "lagging behind the mouse" — they want the cursor.
   */
  cursorAttached?: boolean
  /**
   * Magnetically snap one of this kind's own ports onto a nearby scene
   * port while dragging — e.g. a register's collar onto a duct run end.
   * The dragged node shifts in XZ so its closest matching port lands on
   * the target port. Alt bypasses the snap. Kinds without `def.ports`
   * can't use this. Snap takes precedence over grid / alignment snap.
   */
  portSnap?: {
    /**
     * Distribution loops a target port must belong to (e.g.
     * `['supply', 'return']`). A target port with no `system` always
     * matches. Omit to match every port.
     */
    systems?: readonly string[]
    /** Snap radius in meters (XZ). Defaults to 0.5. */
    radius?: number
  }
  /**
   * The node's `position` lives in a parent node's local frame (a cabinet
   * module inside its run) rather than the level frame. The generic move
   * tool converts the plan-frame cursor through these hooks, previews the
   * child via `useLiveNodeOverrides` (dirtying the parent so its composite
   * geometry re-flows), and skips the world-frame floor-collision box.
   */
  parentFrame?: MovableParentFrame
  /**
   * Optional group-move snap for the generic multi-selection translate gizmo.
   * Returns an adjusted candidate position for this node when the moving
   * group should magnetically settle onto a nearby feature.
   */
  groupMoveSnap?: (args: GroupMoveSnapArgs) => [number, number, number] | null
  /**
   * Optional rotation-aware group-move snap. This is additive to the original
   * `groupMoveSnap` contract so existing v1 plugins remain valid.
   */
  groupMoveSnapPose?: (args: GroupMoveSnapArgs) => GroupMoveSnapResult | null
  /**
   * Optional kind-owned validity check for the final planar drag pose. This
   * complements `floorPlaced` collision checks for constraints that depend
   * on other scene geometry, such as a cabinet crossing a wall opening.
   */
  isValidPosition?: (args: {
    node: AnyNode
    position: readonly [number, number, number]
    rotation: number
    levelId: AnyNodeId | null
    nodes: Readonly<Record<string, AnyNode>>
  }) => boolean
  /**
   * Kind-owned grid resolver for a planar move. Unlike scalar grid snapping,
   * this receives the complete candidate pose so a kind can snap a visible
   * footprint edge (including a local bounds offset and rotation) rather than
   * blindly rounding its stored origin.
   */
  gridSnapPosition?: (args: GridSnapPositionArgs) => [number, number, number]
  override?: (ctx: CapabilityCtx) => MovableConfig | null
}

export type MovableParentFrame = {
  /** Keep selection and manipulation on the child instead of promoting its parent. */
  independent?: boolean
  /** The parent node owning the local frame; `null` → move in plan frame. */
  resolveParent: (node: AnyNode, nodes: Readonly<Record<string, AnyNode>>) => AnyNode | null
  /** Parent's Y rotation, composed onto the child's preview rotation. */
  parentRotationY: (parent: AnyNode, nodes?: Readonly<Record<string, AnyNode>>) => number
  localToPlan: (
    parent: AnyNode,
    local: readonly [number, number, number],
    nodes?: Readonly<Record<string, AnyNode>>,
  ) => [number, number, number]
  planToLocal: (
    parent: AnyNode,
    planX: number,
    localY: number,
    planZ: number,
    nodes?: Readonly<Record<string, AnyNode>>,
  ) => [number, number, number]
  /**
   * Optional 2D live-transform projection. Used by the floor-plan layer for
   * nodes whose live position is already in the parent-local frame and must not
   * be treated as a level-frame / floor-placed position.
   */
  floorplanLiveTransform?: (args: { node: AnyNode; live: LiveTransformLike }) => AnyNode
  /**
   * Optional magnetic snap in the parent's local frame (e.g. a module edge
   * mating flush with a sibling module). Runs when magnetic snapping is
   * active; returns the (possibly unchanged) local position.
   */
  magneticSnap?: (
    node: AnyNode,
    parent: AnyNode,
    local: readonly [number, number, number],
    nodes: Readonly<Record<string, AnyNode>>,
  ) => [number, number, number]
  /** Optional snap-line matches for the parent-frame magnetic snap result. */
  magneticSnapMatches?: (
    node: AnyNode,
    parent: AnyNode,
    local: readonly [number, number, number],
    snappedLocal: readonly [number, number, number],
    nodes: Readonly<Record<string, AnyNode>>,
  ) => ParentFrameSnapMatch[]
  /** Optional kind-owned live patches for derived nodes that follow the move. */
  previewOverrides?: (args: {
    node: AnyNode
    parent: AnyNode
    position: readonly [number, number, number]
    sceneApi: SceneApi
  }) => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  /**
   * Optional live collision check for a child moving in the parent frame.
   * The generic move tool uses this to colour the drag bounds and reject an
   * invalid drop; the kind owns the actual domain rule.
   */
  isValidPosition?: (args: {
    node: AnyNode
    parent: AnyNode
    position: readonly [number, number, number]
    nodes: Readonly<Record<string, AnyNode>>
  }) => boolean
  /**
   * Called after a move of the child commits, with the LIVE (post-commit)
   * child and parent. Lets the kind run derived-state maintenance the
   * generic tool can't know about (a cabinet run re-flowing its layout and
   * re-anchoring linked corner runs to the moved module's new edge).
   */
  onCommit?: (node: AnyNode, parent: AnyNode, sceneApi: SceneApi) => void
}

export type ParentFrameSnapMatch = {
  axis: 'x' | 'z'
  candidateNodeId: AnyNodeId
  from: { x: number; z: number }
  to: { x: number; z: number }
}

export type GroupMoveSnapArgs = {
  node: AnyNode
  candidatePosition: [number, number, number]
  candidateRotation?: number
  movingIds: readonly AnyNodeId[]
  nodes: Readonly<Record<string, AnyNode>>
  levelId: AnyNodeId | null
}

export type GroupMoveSnapResult = {
  position: [number, number, number]
  rotation?: number
}

export type GridSnapPositionArgs = Omit<GroupMoveSnapArgs, 'candidateRotation'> & {
  candidateRotation: number
  gridStep: number
}

export type LiveTransformLike = {
  position: [number, number, number]
  rotation: number
}

/** What `NodeDefinition.placementNotice` says: a one-line warning and an optional detail. */
export type PlacementNotice = { line: string; detail?: string }

export type RotatableConfig = {
  axes: ReadonlyArray<'x' | 'y' | 'z'>
  /**
   * Where R/T and the rotate gizmo turn the node. Defaults to its origin, so
   * plan bindings and port positions stay put; `bounds` turns it about the
   * centre of its rendered bounds (a building, whose origin is far from its
   * content).
   */
  pivot?: 'origin' | 'bounds'
  snapAngles?: readonly number[]
  override?: (ctx: CapabilityCtx) => RotatableConfig | null
}

export type ScalableConfig = {
  axes: ReadonlyArray<'x' | 'y' | 'z'>
  min?: number
  max?: number
  override?: (ctx: CapabilityCtx) => ScalableConfig | null
}

export type HostableConfig = {
  parents: readonly string[]
  align?: 'top' | 'bottom' | 'center' | 'face'
  fromAsset?: 'attachTo'
  modes?: Record<string, Partial<HostableConfig>>
  override?: (ctx: CapabilityCtx) => HostableConfig | null
}

/** @deprecated See {@link Capabilities.cuttable}. */
export type CuttableConfig = {
  hostKinds: readonly string[]
  override?: (ctx: CapabilityCtx) => CuttableConfig | null
}

export type SnappableConfig = {
  points?: readonly SnapPointKind[]
  override?: (ctx: CapabilityCtx) => SnappableConfig | null
}

export type SnapPointKind = 'start' | 'end' | 'midpoint' | 'center' | 'corners'

/** An opening held where it fits in a face, nearest to where it was put. */
export type OpeningRoom<N = AnyNode> = (
  host: N,
  feature: string,
  opening: {
    node: AnyNode & Pick<import('../schema').WindowNode, 'width' | 'height' | 'rotation'>
    at: readonly [u: number, v: number]
    /** Its foot is on the floor: it slides along, never up. */
    stands: boolean
  },
  nodes: Readonly<Record<string, AnyNode>>,
) => { at: [u: number, v: number]; fits: boolean; data?: Partial<AnyNode> }

export type SurfacesConfig = {
  /** False makes hosted openings gaps without leaf, frame or threshold; defaults to true. */
  renderOpeningContent?: (node: AnyNode) => boolean
  hosting?: SurfaceProvider | false
  top?: {
    /** Height above the node origin; point, when supplied, is in the parent XZ frame. */
    height:
      | number
      | ((
          n: AnyNode,
          context: { nodes: Readonly<Record<string, AnyNode>>; point?: readonly [number, number] },
        ) => number)
    /** Resolve support from node data; null means this point is outside the support footprint. */
    supportHeight?: (
      node: AnyNode,
      x: number,
      z: number,
      context: { nodes: Readonly<Record<AnyNodeId, AnyNode>> },
    ) => number | null
    /** Closed walking-surface perimeter in the host's parent XZ frame; optional inward offset in metres. */
    boundary?: (n: AnyNode, inset?: number) => ReadonlyArray<readonly [number, number]>
  }
  sides?: { faces: 'all' | ReadonlyArray<readonly [number, number, number]> }
  custom?: SurfaceQuery
}

export type SurfaceQuery = (n: AnyNode) => SurfacePoint[]
export type SurfacePoint = {
  position: readonly [number, number, number]
  normal: readonly [number, number, number]
}

export type FaceHostPlacementArgs<N extends AnyNode = AnyNode> = {
  host: N
  asset: AssetInput
  draftItem: ItemNode | null
  localPosition: readonly [number, number, number]
  faceIndex?: number
  object: Object3D
  currentFaceId?: string | null
  rawDimensions: readonly [number, number, number]
  dimensions: readonly [number, number, number]
  snapScalar: (value: number) => number
}

export type FaceHostStoredPlacementArgs<N extends AnyNode = AnyNode> = {
  host: N
  item: ItemNode
  position: readonly [number, number, number]
}

export type FaceHostStoredValidityArgs<N extends AnyNode = AnyNode> = {
  host: N
  item: ItemNode
  asset: AssetInput
}

export type FaceHostPlacementResult = {
  faceId: string
  nodeUpdate: Partial<ItemNode>
  position: [number, number, number]
  rotation: [number, number, number]
  cursorPosition: [number, number, number]
  cursorRotation: [number, number, number]
}

export type FaceHostCapability<N extends AnyNode = AnyNode> = {
  currentFaceId: (item: ItemNode | null) => string | null
  clearItemFields: readonly (keyof ItemNode)[]
  resolvePlacement: (args: FaceHostPlacementArgs<N>) => FaceHostPlacementResult | null
  storedPlacementPatch: (args: FaceHostStoredPlacementArgs<N>) => Partial<ItemNode> | null
  isStoredPlacementValid: (args: FaceHostStoredValidityArgs<N>) => boolean
}

export type SelectableConfig = {
  hitVolume?: 'bbox' | 'mesh' | 'none'
  override?: (ctx: CapabilityCtx) => SelectableConfig | null
}

export type FloorPlacedFootprint = {
  dimensions: [number, number, number]
  rotation: [number, number, number]
  position?: [number, number, number]
}

export type FloorPlacedFootprintContext = {
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
}

export type FloorPlacedFootprintResolver = (
  node: AnyNode,
  ctx?: FloorPlacedFootprintContext,
) => FloorPlacedFootprint

export type FloorPlacedFootprintsResolver = (
  node: AnyNode,
  ctx?: FloorPlacedFootprintContext,
) => readonly FloorPlacedFootprint[]

/**
 * Floor-placed kinds rest directly on a level and need their Y lifted by
 * any slab the footprint overlaps. The generic `<FloorElevationSystem>`
 * computes `slabElevation + node.position[1]` and writes it onto the
 * registered mesh on every dirty mark. `footprint` returns the default
 * world-space footprint the spatial-grid manager uses to find overlapping
 * slabs; `footprints` lets composite kinds expose multiple footprint
 * segments, with the canonical resolver taking the max slab elevation;
 * `applies` is an optional predicate to skip nodes that share a kind but
 * are mounted off-floor (items attached to a wall / ceiling).
 */
export type FloorPlacedConfig = {
  footprint?: FloorPlacedFootprintResolver
  footprints?: FloorPlacedFootprintsResolver
  applies?: (node: AnyNode) => boolean
  /**
   * Opt this kind into floor-placement collision: its footprint blocks other
   * placements (it's an obstacle in `canPlaceOnFloor`) AND its own
   * placement/move refuses to overlap another colliding footprint (red ghost,
   * Alt to force). Solid furniture-like kinds (item / shelf / column) set this;
   * markers and port-mated kinds (spawn / MEP / stair) leave it off so they
   * neither block nor get blocked. Default off. A predicate decides per node
   * (a block collides only while it rests on the floor); read it through
   * `floorPlacedCollides`.
   */
  collides?: boolean | ((node: AnyNode) => boolean)
}

/**
 * How the node batch treats a kind (`capabilities.batchable`). Selection,
 * hover, live transforms, live overrides and slot paint previews release any
 * batched node; these fields declare what is specific to the kind.
 */
export type BatchableConfig = {
  /**
   * Where the node's batches live. `'level'`: the node sits under a level,
   * directly or through visible host nodes (a cabinet module in its run, a
   * plate on a table, a lamp on a ceiling); a host's edits, tint and gestures
   * release it. `'wall'`: the node is hosted by a visible wall that is a level
   * child, released the same way by the wall.
   */
  scope: 'level' | 'wall'
  /** Transient states in which the node draws its own meshes, such as a running animation. */
  excluded?: (node: AnyNode) => boolean
  /** Whether the node's mounted object is final, read from its registered root's `userData`. */
  settled?: (userData: Readonly<Record<string, unknown>>) => boolean
  /**
   * Allocation key for the node's `meshIndex`-th batchable mesh when the kind
   * rebuilds its geometry in place (slabs, ceilings): a rebuild then replaces
   * its packed slot instead of adding one. Without it, meshes that share a
   * geometry share one allocation.
   */
  batchKey?: (node: AnyNode, meshIndex: number) => string
  /** Joins wait until wall rebuilds and wall drags on the node's level have settled. */
  waitsForWalls?: boolean
  /**
   * The kind draws static React parts of its own but tells nobody when they change (a plugin's
   * renderer, with a material and a geometry per mesh). Parts that look the same then share a batch
   * whatever instance each mounted, and the node's root and parts are read back while it is
   * batched: whatever changed with no edit draws itself again. Not for a kind that moves its parts
   * each frame (a `system`), whose nodes would join only to leave.
   */
  watched?: boolean
}

/**
 * Construction phases, in the order a reveal plays them: slabs, then walls and
 * columns, stairs, doors and windows, roofs and ceilings, furniture.
 */
export type RevealPhase =
  | 'foundation'
  | 'structure'
  | 'circulation'
  | 'openings'
  | 'roof'
  | 'furnishing'

/**
 * How a node moves into place when it is revealed:
 *
 * - `rise` grows it up from its base (walls, fences);
 * - `scale` grows it from its footprint's centre;
 * - `settle` lowers it the last few centimetres onto its support (slabs);
 * - `drop` lets it fall from `height` like a dropped load and land with a small bounce;
 * - `cut` pops it open from its centre (doors, windows);
 * - `assemble` holds the node still while its child nodes, its parts, drop in one by one from
 *   `height` (a roof and its segments). Its renderer reads `isRevealAssembling` and
 *   `subscribeRevealAssembling` (`@pascal-app/viewer`) to draw them apart.
 */
export type RevealStyle = 'rise' | 'scale' | 'settle' | 'drop' | 'cut' | 'assemble'

/**
 * A staged appearance (`capabilities.reveal`), presentation only: the store
 * write is already done. The styles that travel carry their height, in
 * metres above the rest pose, so each kind tunes its own fall.
 */
export type RevealConfig =
  | { phase: RevealPhase; style: 'rise' | 'scale' | 'cut'; clears?: RevealClears }
  | {
      phase: RevealPhase
      style: 'settle' | 'drop' | 'assemble'
      height: number
      clears?: RevealClears
    }

/**
 * A node that lifts out of the way while a phase of the build plays: a roof rises `height` metres
 * and turns ghostly while the furniture drops in, so the rooms show from above, and seats again
 * once the phase has landed. Presentation only, like the reveal itself.
 */
export type RevealClears = { for: RevealPhase; height: number }

/** A point of a level's plan, in metres: `[x, z]`. */
export type RevealPlanPoint = readonly [x: number, z: number]

/**
 * What a kind is in its level's plan, read by the construction reveal to lay a build out room by
 * room (`capabilities.revealLayout`). Both fields are pure: they read only the node.
 *
 * - `room` says the node outlines a room and returns its polygon, or `null` for a node with none yet.
 *   What stands in the polygon (walls along it, furniture in it) is revealed together, around its
 *   centre, and rooms sweep across the floor.
 * - `line` says the node bounds rooms along a line and returns its two ends. Its middle is where it
 *   stands; the room either side of it is its room; a line in no room runs with the lines it meets
 *   end to end. The derived plates and ceilings of a level go out with the `room` and `line` nodes a
 *   commit takes off it.
 */
export type RevealLayout = {
  room?: (node: AnyNode) => readonly RevealPlanPoint[] | null
  line?: (node: AnyNode) => readonly [start: RevealPlanPoint, end: RevealPlanPoint] | null
}

/**
 * Plan footprint a kind contributes to the alignment-anchor pool when it is
 * neither `floorPlaced` (columns / items, whose footprint the bridge already
 * reads) nor a primitive the bridge knows structurally (walls → segments,
 * slabs → polygons). Two shapes:
 *
 *   - `box`  — a rotatable rectangle centred on the node's `position`. Use
 *     when the kind also moves by its footprint edges (elevator): the anchor
 *     bridge relocates the box to the proposed drag point, so one descriptor
 *     serves both the static candidate and the moving node.
 *   - `aabb` — an already-resolved XZ bounding box, for kinds whose plan
 *     shape isn't a centred rectangle (stair: a segment chain or annular
 *     sector). The moving-anchor bridge can relocate these by patching the
 *     proposed plan position and resolving the AABB again.
 *
 * `nodes` is supplied only when a kind needs siblings / children to resolve
 * its footprint (a straight stair walks its `stair-segment` children); box
 * kinds derive everything from `node` alone.
 */
export type AlignmentFootprint =
  | { shape: 'box'; dimensions: [number, number, number]; rotation: [number, number, number] }
  | { shape: 'aabb'; minX: number; minZ: number; maxX: number; maxZ: number }

export type AlignmentFootprintConfig = (
  node: AnyNode,
  nodes?: Readonly<Record<string, AnyNode>>,
) => AlignmentFootprint | null

// ─── Relations ───────────────────────────────────────────────────────

export type Relations = {
  /**
   * Derived, unpersisted junctions. Wall junctions are `endpoint-match` and
   * enter the reference index as derived `connection` references (R3).
   */
  linkedBy?: 'endpoint-match' | 'polygon-share' | { custom: (n: AnyNode) => AnyNodeId[] }
  hosts?: readonly string[]
  affectsSpatial?: readonly string[]
  cascadeDelete?: 'descendants' | 'children' | 'none'
}

// ─── References (R3; F5a, F8 typed reference policy) ─────────────────
//
// Frozen by A-02. A reference is a persisted value that names something
// other than the literal it is: a scene node, a generated part of an owner,
// a surface patch, an asset, a source-provenance id, a scene collection or a
// scene material. Namespaces never mix: an `edgeBinding.edgeId` is a surface
// id, not a node id, so a node remap must never touch it.

/**
 * - `node`: a scene node id.
 * - `part`: a key inside one owner node (a generated `PartKey`, a gutter
 *   outlet, a hanger slot, block topology); the owner is `owner`.
 * - `surface`: a finite patch or named face of one owner node.
 * - `asset`: content outside the graph by URL, catalog id or content hash.
 * - `source`: provenance ids of an importer or capture (stable across re-import).
 * - `collection`: a scene-root `collections` record.
 * - `material`: a `MaterialRef` (`scene:<id>` palette entry, `library:<id>`)
 *   or a library material/preset name.
 * - `label`: an opaque key compared only for equality among peers (a join or
 *   scope label). Producers may use a node id as the label, others a source
 *   face id or any string; it is never dereferenced and never required to
 *   resolve. A remap rewrites a label only where it equals a node id being
 *   remapped in the same operation.
 */
export type ReferenceNamespace =
  | 'node'
  | 'part'
  | 'surface'
  | 'asset'
  | 'source'
  | 'collection'
  | 'material'
  | 'label'

/**
 * - `host`: the dependent resolves pose or geometry from the target (a mount,
 *   support, hosting face, measurement anchor); follow or freeze.
 * - `internal`: a reference inside the owner's own data or its generated
 *   output (block topology, hanger slots, an owning generator).
 * - `membership`: the target is a member of a set the owner labels (unit
 *   zones, collection members, served levels, boundary walls).
 * - `connection`: an explicit join between peers (ports, shed joints, wall
 *   junctions).
 * - `control`: a signal or driving relation, never flow (a collection's
 *   control node, a controlling dimension, a switch's luminaires).
 * - `hierarchy`: `parentId` / `children` and records keyed by a child id;
 *   their consistency is protected separately from the typed policy.
 * - `content`: the owner uses something outside the scene graph by
 *   reference: an asset, a material, a pinned definition, provenance. Never
 *   remapped by a clone.
 */
export type ReferenceRole =
  | 'host'
  | 'internal'
  | 'membership'
  | 'connection'
  | 'control'
  | 'hierarchy'
  | 'content'

/** Keep an independently managed reference, drop the value or delete its dependent. */
export type ReferenceDeletePolicy = 'keep' | 'drop' | 'cascade'

/** Whether preset capture removes the reference. */
export type ReferencePresetPolicy = 'strip' | 'keep'

/**
 * A path into a node's persisted data. Dot-separated field names; `[]` visits
 * every array or tuple element, `*` every record value and `@key` every record
 * key. A path that does not resolve on a value (an absent optional, another
 * union branch) yields no reference. Example: `measurement.points[].reference.nodeId`.
 */
export type ReferencePath = string

/**
 * Where a node keeps its place on its level: every point stored there (`[x, z]` or `[x, y, z]`),
 * the directions that turn with it, and its yaw. A group carries, turns and copies it by these.
 * What is `painted` on it goes along, and is no point to measure it by.
 */
export type NodePlace = {
  points: readonly ReferencePath[]
  painted?: readonly ReferencePath[]
  vectors?: readonly ReferencePath[]
  yaw?: ReferencePath
}

export type ReferenceDeclaration = {
  path: ReferencePath
  namespace: ReferenceNamespace
  role: ReferenceRole
  onDelete: ReferenceDeletePolicy
  onPreset: ReferencePresetPolicy
  /** Node kinds the target may have (`node` namespace). Absent = any kind. */
  targetKinds?: readonly string[]
  /** Literal values that are not references (e.g. `supportSlabId: 'ground'`). */
  sentinels?: readonly string[]
  /** The value is `${prefix}${id}`; only values with this prefix are references. */
  prefix?: string
  /**
   * `part` / `surface` namespaces: path to the owner node id, resolved in the
   * same element as `path` (shared `[]` / `*` prefixes bind to one element).
   * Absent = this node.
   */
  owner?: ReferencePath
  /**
   * Fields whose value is derived from, or only meaningful with, this
   * reference: the side, face, station or UV of the host it names (`wallT`
   * and `side` with `wallId`, `roofFace` with `roofSegmentId`). They share
   * its lifecycle: a preset strip or a drop applies to the
   * reference and its dependents together. Paths absent on a kind are skipped.
   */
  dependents?: readonly ReferencePath[]
}

// ─── Evaluation context (F5a/§2.12; R2) ──────────────────────────────

/**
 * One model revision plus the live overrides of a gesture in flight (R2).
 * Every reader of resolved geometry — meshes, bounds, ports, cuts, bake, MCP —
 * resolves from the same context, so a device's ports never come from a
 * different snapshot than its mesh. Frozen name; the evaluator lands in P-03.
 */
export type EvaluationContext = {
  revision: number
  nodes: Readonly<Record<AnyNodeId, AnyNode>>
  /** Preview-only values; never committed, never persisted. */
  overrides?: ReadonlyMap<AnyNodeId, Readonly<Record<string, unknown>>>
}

// ─── Export identity (F4) ────────────────────────────────────────────

/**
 * Per-mesh export identity (F4), `userData.pascalPart` / glTF
 * `extras.pascalPart`, version 1. Validated live, in the raw bake, the
 * optimised bake and the saved viewer. A missing tag means `finish`.
 */
export type PascalPartTag = {
  v: 1
  family: DisplayFamily
  role: string
  discipline?: Discipline
  concealed?: boolean
  layerId?: string
  key?: PartKey
  owner?: string
  /** Envelope stand-in for a missing model: physical, exported. */
  proxy?: boolean
  /** Presentation-only solid: never in the canonical bake. */
  presentation?: true
  surfaceRole?: SurfaceRole
  /** Source category when it differs from the owner's. */
  source?: string
}

/**
 * `canonical` holds every physical part exactly once, compiled from persisted
 * state whatever was displayed; `finished` is what the visitor view shows;
 * `lightweight` declares its omissions.
 */
export type ExportProfile = 'canonical' | 'finished' | 'lightweight'

/**
 * Root glTF `extras.pascalBake`, one arm per profile. A canonical artifact
 * always carries every family and declares no omissions; only `lightweight`
 * may omit. The benchmark harness refuses non-canonical bakes.
 */
export type PascalBakeExtras =
  | { profile: 'canonical'; families: 'all'; omissions?: never }
  | { profile: 'finished'; families: readonly DisplayFamily[]; omissions?: never }
  | {
      profile: 'lightweight'
      families: 'all' | readonly DisplayFamily[]
      omissions: readonly string[]
    }

/**
 * Parts of a node that are not nodes of their own but have rows in its inspector (a curtain wall's
 * panels). A click on the selected node picks one; the viewer keeps its address (`nodeId#part`) as
 * `selectedSubId`, and the kind's `parametrics.target` shows that part's rows.
 */
export type SubTarget<N> = {
  /** The part at a point of the node, in the node's own space. */
  at: (
    node: N,
    point: readonly [number, number, number],
    nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  ) => string | null
  /** Whether the address still names a part, after an edit. */
  valid: (node: N, subId: string, nodes: Readonly<Record<AnyNodeId, AnyNode>>) => boolean
  /** The part next to this one, `right` or `up` by one: the arrow keys. Itself at the last one. */
  beside: (
    node: N,
    subId: string,
    step: { right: number; up: number },
    nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  ) => string
  /** The part's two long edges, in the node's own space, for the mark drawn over it. */
  outline: (
    node: N,
    subId: string,
    nodes: Readonly<Record<AnyNodeId, AnyNode>>,
  ) => readonly [
    readonly (readonly [number, number, number])[],
    readonly (readonly [number, number, number])[],
  ]
}

// ─── ParametricDescriptor ────────────────────────────────────────────

export type ParametricDescriptor<N> = {
  groups: ParamGroup<N>[]
  /**
   * The node is one piece of its parent (a roof's plane): deleting it, or finishing the edit one of
   * its rows opened, goes back to the parent instead of to nothing.
   */
  partOfParent?: true
  /** The panel shows the node's own name and picture (a piece of furniture), not its kind's. */
  titledByNode?: true
  /** Display copy for target-computed groups that cannot be evaluated without a scene. */
  extractionGroups?: ParamGroup<ParamValues>[]
  invariants?: ReadonlyArray<(n: N) => Issue[]>
  /**
   * Co-update hook for fields that must stay consistent when edited
   * from the inspector. Called with the node AFTER `patch` is merged
   * plus the patch itself (so the hook can tell which field the user
   * touched); whatever it returns is folded into the same update.
   * `nodes` is the scene the edit lands in, for a kind that sizes itself
   * off its neighbours; without it the hook sees no neighbours.
   * Direct store/MCP writes bypass it — keep real invariants in
   * `invariants`.
   */
  derive?: (
    next: N,
    patch: Partial<N>,
    previous?: N,
    nodes?: Readonly<Record<string, AnyNode | undefined>>,
  ) => Partial<N>
  /**
   * Cross-node companion to `derive`: after an inspector edit lands on
   * this node, return patches for OTHER nodes that must follow to keep
   * the scene consistent — e.g. duct runs re-trimmed onto a resized
   * fitting's collars. `prev` is the node before the edit, `next` after
   * (with `derive` already folded in). Applied in the same gesture via
   * `updateNodes`. The third argument contains all pending edits in
   * the gesture, so reconciliation can read updated siblings during a multi-edit.
   * Inspector edits only; for repairs on every committed write use the definition's
   * `reconcileUpdate`.
   */
  reconcile?: (
    prev: N,
    next: N,
    nodes: Readonly<Record<string, AnyNode | undefined>>,
  ) => Array<{ id: AnyNodeId; data: Partial<AnyNode> }>
  /**
   * Deletion companion to `reconcile`: when a node of this kind is about
   * to be removed, return patches for OTHER nodes that must follow to
   * undo whatever the node imposed on its neighbours — e.g. an
   * auto-inserted elbow re-extends the duct runs it trimmed back onto the
   * corner it replaced. Called with the node and the live scene `nodes`
   * map BEFORE the deletion lands; patches targeting nodes also being
   * deleted are ignored. `pendingDeleteIds` includes cascaded companion
   * deletes, while `requestedDeleteIds` is the user's original selection.
   * Applied in the same `set` as the delete so it's one undo step. Fires
   * only on `deleteNodes` (user-intent deletes) —
   * NOT on `applyNodeChanges`, whose deletes are internal re-routes that
   * rewrite neighbours explicitly in the same batch and would fight a
   * restore.
   */
  onDelete?: (
    node: N,
    nodes: Record<AnyNodeId, AnyNode>,
    pendingDeleteIds: ReadonlySet<AnyNodeId>,
    requestedDeleteIds: ReadonlySet<AnyNodeId>,
  ) => Array<{ id: AnyNodeId; data: Partial<AnyNode> }>
  /**
   * Companion deletes that should be folded into the same user-intent delete
   * gesture — e.g. deleting the last module of a cabinet run should remove
   * the now-empty run node too. Called against the live scene BEFORE
   * deletion; returned ids are recursively expanded through the normal
   * descendant cascade. `pendingDeleteIds` holds every id already part of
   * the gesture so "would my parent become empty?" checks see sibling
   * deletes from the same multi-select. `requestedDeleteIds` remains the
   * original selection while the pending set expands.
   */
  onDeleteCascade?: (
    node: N,
    nodes: Record<AnyNodeId, AnyNode>,
    pendingDeleteIds: ReadonlySet<AnyNodeId>,
    requestedDeleteIds: ReadonlySet<AnyNodeId>,
  ) => AnyNodeId[]
  customPanel?: () => Promise<{ default: ComponentType<{ node: N }> }>
  /**
   * Extra buttons rendered in the inspector's Actions section
   * (below Move/Delete). Lets a kind declare "do this thing to the
   * current node" affordances without escaping to a full custom
   * panel. Buttons whose `enabledIf` returns false stay disabled.
   */
  actions?: ParamAction<N>[]
  /**
   * Lazy-loaded React subsection rendered AFTER the auto-derived
   * groups and BEFORE the Actions section. Used by kinds that want
   * to list their child nodes inline — e.g. the gutter's downspout
   * list with an "Add Downspout" button at the bottom, same shape as
   * the roof panel's gutter / vent lists. Kind owns the layout; the
   * inspector just slots it in.
   */
  trailingSection?: () => Promise<{ default: ComponentType<{ node: N }> }>
  /**
   * Inspector for the selected sub-target (an address such as
   * `nodeId#placementId/partId` in the viewer's `selectedSubId`) or the node
   * itself. When present, the generated inspector renders these groups in
   * place of `groups`, reads field values through `value`, previews with live
   * overrides and commits each edit once. Kinds without sub-targets omit it.
   */
  target?:
    | ParametricTarget<N>
    | {
        /** Scene-dependent actions can accompany the standard fields and their native derive path. */
        actions: NonNullable<ParametricTarget<N>['actions']>
        groups?: never
      }
}

/** Values of target fields, keyed by `ParamField.key`. */
export type ParamValues = Record<string, unknown>

/**
 * Inspector copy: English text the editor translates by its derived id, or a message with its own
 * id. A message's `values` may be messages themselves ("2 m² · 4 pts · {source}").
 */
export type ParamText = string | MessageDescriptor

export type ParametricTargetContext = {
  sceneApi: SceneApi
  /** The selected sub-target address, or null when the node itself is selected. */
  subId: string | null
  /** Replace the selection, for actions that create the node the user continues with. */
  select: (nodeId: AnyNodeId) => void
  /**
   * What the rows are turned to, for a node that holds more of one thing than rows can list (which
   * panel of a glazed grid). The inspector's own, never saved; a new selection starts empty.
   */
  view?: Readonly<Record<string, unknown>>
  setView?: (patch: Record<string, unknown>) => void
  /** How the viewer shows measures and which drawing, for rows and readouts that go by it. */
  display?: {
    unit: 'metric' | 'imperial'
    metricNotation: 'meters' | 'millimeters'
    locale: string
    /** The translator of the panel, for copy a row puts together. */
    i18n?: PascalI18n
    drawingType?: ConstructionDrawingType
    /** The node the viewer is focused on. */
    focusedId?: AnyNodeId | null
  }
}

export type ParametricTarget<N> = {
  groups: (node: N, context: ParametricTargetContext) => ParamGroup<ParamValues>[]
  value: (node: N, key: string, context: ParametricTargetContext) => unknown
  /** The parts a row edits together hold different values; the row says so, and `value` is the first's. */
  mixed?: (node: N, key: string, context: ParametricTargetContext) => boolean
  /** Live-only node fields that show `patch` while a slider drags; null when an edit has no preview. */
  preview: (node: N, patch: ParamValues, context: ParametricTargetContext) => Partial<N> | null
  /**
   * What other nodes show meanwhile, as an extent handle's `previewOverrides`: the gutter whose
   * outlet the row slides, the stairs that rise with a floor.
   */
  previewOverrides?: (
    node: N,
    patch: ParamValues,
    context: ParametricTargetContext,
  ) => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>
  /**
   * The whole edit of a row that sets more than fields of its node: shown and asked about as it is
   * while the row is set, and the one `commit` then writes. Null for every other row.
   */
  plan?: (node: N, patch: ParamValues, context: ParametricTargetContext) => HandleEditPlan | null
  /** Writes `patch` as one undoable commit. */
  commit: (node: N, patch: ParamValues, context: ParametricTargetContext) => void
  actions?: (node: N, context: ParametricTargetContext) => ParamAction<N>[]
}

export type ParamAction<N> = {
  label: ParamText
  /** Optional asset URL for a leading icon — same shape as palette icons. */
  iconSrc?: string
  enabledIf?: (n: N) => boolean
  /** Click handler. Receives the current node value at click time. */
  onClick: (n: N) => void
}

export type ParamGroup<N> = {
  label: string
  fields: ParamField<N>[]
  /** Whether this inspector group is open when it is first rendered. */
  defaultExpanded?: boolean
}

export type ParamPresetOption<N> = {
  /** Stable identifier for this preset (e.g. `'residential'`, `'brick'`, `'opening'`). */
  id: string
  /** Localized or plain English label shown in the preset gallery. */
  label: string | MessageDescriptor
  /** Optional secondary line (e.g. dimensions) shown under the label. */
  detail?: string | MessageDescriptor | ((i18n: PascalI18n) => string)
  /** Why the preset cannot be picked now; it stays listed, greyed, with this as its tooltip. */
  unavailable?: ParamText
  /** Authored fields committed together; a preset cannot replace node identity. */
  patch: Partial<Omit<N, 'id' | 'type' | 'object'>>
  /** Address of a picture of it. A gallery with pictures shows them as cards, each over its label. */
  image?: string
  /** A small drawing beside the label, for a preset with no picture. */
  thumbnail?: (active: boolean) => ReactNode
}

/** One row of a `list` field: something the node holds many of, such as a hole. */
export type ParamListItem = {
  key: string
  label: ParamText
  /** The secondary line (area, points, source). */
  detail?: ParamText
  /** Goes to the item: opens its editor, or selects the node that owns it. */
  onSelect?: () => void
  /** Takes the item out. Absent = the item is owned elsewhere. */
  onRemove?: () => void
}

export type ParamField<N> = {
  overridden?: boolean
  resetOverride?: () => void
  /** A line of help or a live readout under the row. */
  hint?: ParamText
} & (
  | {
      key: keyof N
      label?: ParamText
      kind: 'number'
      unit?: string
      min?: number
      max?: number
      /** Optional node/host-dependent bounds overriding static `min`/`max` when present. */
      bounds?: (node: N, host: AnyNode | null) => { min?: number; max?: number }
      step?: number
      /** Decimals shown and typed, where they are finer than the drag `step`. */
      precision?: number
      /** Shown when the node omits the key (an optional field with a schema-level fallback). */
      default?: number
      /**
       * The nodes the field edits. A multi-selection shows it while any selected
       * node qualifies and reads and writes only those; a single node that does
       * not qualify hides it. Unlike `visibleIf`, one non-qualifying node does
       * not hide it for the whole selection.
       */
      appliesTo?: (n: N) => boolean
      visibleIf?: (n: N) => boolean
      customEditor?: ComponentType
    }
  | {
      key: keyof N
      label?: ParamText
      kind: 'boolean'
      /** Shown when the node omits the key (an optional field that reads as on). */
      default?: boolean
      visibleIf?: (n: N) => boolean
    }
  | {
      key: keyof N
      label?: ParamText
      kind: 'enum'
      /** With nothing but `''` to choose, the row is greyed and says what is missing. */
      options: readonly string[]
      /** Copy for options whose value does not read as a label. */
      optionLabels?: Readonly<Record<string, ParamText>>
      /** Defaults to 'select' (dropdown). 'segmented' renders the inline
       *  tabbed switcher — better for short option lists (2-4 items). */
      display?: 'select' | 'segmented'
      visibleIf?: (n: N) => boolean
    }
  | {
      key: keyof N
      label?: ParamText
      kind: 'text'
      /** Shows the value without an input. */
      readOnly?: boolean
      visibleIf?: (n: N) => boolean
    }
  | {
      key: keyof N
      label?: ParamText
      kind: 'vec3'
      /** What it holds: metres, unless it is a turn in radians, shown in degrees. */
      unit?: 'm' | 'rad'
      /** The drag step of a length; a turn goes by the degree. */
      step?: number
      visibleIf?: (n: N) => boolean
    }
  | { key: keyof N; label?: ParamText; kind: 'color'; visibleIf?: (n: N) => boolean }
  /** The finish of one painted surface; a pick paints it as the paint tool does, not through a patch. */
  | {
      key: keyof N
      label?: ParamText
      kind: 'material'
      /** The paint role of the surface (`hardware`, `sill`). */
      paintRole: string
      /** The finish shown as "Default" while none is painted. */
      fallback: string
      visibleIf?: (n: N) => boolean
    }
  | { key: keyof N; label?: ParamText; kind: 'ref'; refKind: string; visibleIf?: (n: N) => boolean }
  /** Rows of things the node holds, each with its own select and remove. */
  | {
      key: string
      label?: ParamText
      kind: 'list'
      items: readonly ParamListItem[]
      /** Shown when there are none. */
      empty?: ParamText
      /** Puts an item at another place; present = the order means something (a stair's flights). */
      onReorder?: (key: string, to: number) => void
      /**
       * What can join the end of the list, each with its own button under it. `unavailable` says why
       * nothing more can join: the button stays, greyed, with this as its tooltip.
       */
      add?: readonly { label: ParamText; onClick: () => void; unavailable?: ParamText }[]
      visibleIf?: (n: N) => boolean
    }
  /** Named preset gallery: each card applies its `patch` in one commit, and
   *  the active card tracks whichever preset matches the node's current fields
   *  (showing "Custom" when fields differ). */
  | {
      key: string
      label?: ParamText
      kind: 'preset'
      match?: 'key' | 'patch'
      presets: readonly ParamPresetOption<N>[]
      visibleIf?: (n: N) => boolean
    }
  /** Escape hatch for fields that don't map to a single node key —
   *  derived values (`length` from `start`/`end`), sliders with
   *  dynamic min/max (curve sagitta bounded by chord length),
   *  composed editors, etc. The kind owns the rendering and the
   *  update logic. `key` here is just a stable React key/label. */
  | {
      key: string
      label?: ParamText
      kind: 'custom'
      component: ComponentType<{ node: N; onUpdate: (patch: Partial<N>) => void }>
      visibleIf?: (n: N) => boolean
    }
)

export type Issue = { field?: string; msg: string; severity?: 'error' | 'warning' }

// ─── Affordance ──────────────────────────────────────────────────────

export type Affordance<N> = {
  id: string
  mount: 'on-selection' | 'on-hover' | 'always'
  enabled?: (n: N, ctx: EditorCtx) => boolean
  component: () => Promise<{ default: ComponentType<{ node: N }> }>
}

export type EditorCtx = {
  modifiers: Modifiers
}

// ─── DragAction primitive ────────────────────────────────────────────

export type Vec2 = readonly [number, number]
export type Modifiers = { shift: boolean; alt: boolean; ctrl: boolean; meta: boolean }

export type DragAction<Ctx, Draft> = {
  begin: (input: { node?: AnyNode; point: Vec2; handleId?: string; modifiers?: Modifiers }) => Ctx
  preview: (ctx: Ctx, point: Vec2, modifiers: Modifiers) => Draft
  snap?: (draft: Draft, ctx: Ctx, services: SnapServicesLike) => Draft
  apply: (draft: Draft, ctx: Ctx, scene: SceneApi) => Iterable<AnyNodeId>
  commit?: (draft: Draft, ctx: Ctx, scene: SceneApi) => boolean
  cancel: (ctx: Ctx, scene: SceneApi) => void
}

// Phase 1 fleshes out SnapServices; PR 0.1 only needs the placeholder type.
export type SnapServicesLike = unknown

// ─── SceneApi ────────────────────────────────────────────────────────

export type SceneApi = {
  get: <N extends AnyNode = AnyNode>(id: AnyNodeId) => N | undefined
  /**
   * Snapshot of the full nodes record. For descriptors / placement
   * callbacks that need to walk many siblings or resolve cross-node
   * structure (elevator level entries, building level chains, etc.)
   * without N round-trips through `get`. Returns the live reference —
   * do not mutate.
   */
  nodes: () => Readonly<Record<AnyNodeId, AnyNode>>
  installedPlugins?: () => readonly string[] | undefined
  /** A point in the frame of a node, or of the scene without one, as it is in the scene. */
  worldPoint?: (
    frameId: AnyNodeId | null | undefined,
    point: readonly [number, number, number],
  ) => [number, number, number]
  update: (id: AnyNodeId, patch: Partial<AnyNode>) => void
  upsert: (node: AnyNode, parentId?: AnyNodeId) => AnyNodeId
  createMany?: (ops: { node: AnyNode; parentId?: AnyNodeId }[]) => void
  applyChanges?: (changes: {
    create?: { node: AnyNode; parentId?: AnyNodeId }[]
    update?: { id: AnyNodeId; data: Partial<AnyNode> }[]
    delete?: AnyNodeId[]
  }) => void
  subscribeNodes?: (
    listener: (
      nodes: Readonly<Record<AnyNodeId, AnyNode>>,
      previous: Readonly<Record<AnyNodeId, AnyNode>>,
      changedIds: ReadonlySet<AnyNodeId>,
    ) => void,
  ) => () => void
  delete: (id: AnyNodeId) => void
  restore: (id: AnyNodeId) => void
  restoreAll: () => void
  markDirty: (id: AnyNodeId) => void
  pauseHistory: () => void
  resumeHistory: () => void
  /**
   * Collect the subtree of live nodes rooted at `rootId` — `root` plus
   * every descendant reachable via `children[]` in BFS order. Returns
   * live node references (no clones); the caller decides whether to
   * persist by value or pass them straight into {@link cloneNodesInto}.
   * Returns `null` if `rootId` is missing.
   */
  getSubtree: (rootId: AnyNodeId) => Subtree | null
  /**
   * Clone a flat array of nodes into the live scene with fresh IDs and
   * rewired parent / children references. Intentionally generic — see
   * {@link cloneNodesInto} for the transformations applied. Does NOT
   * strip or re-derive host references (e.g. `wallId` on a door); the
   * caller is responsible for that policy (read {@link Capabilities.hostRefFields}
   * on the relevant definition).
   *
   * Returns the new root id, or `null` if insertion failed.
   */
  cloneNodesInto: (nodes: ReadonlyArray<AnyNode>, opts: CloneNodesIntoOptions) => AnyNodeId | null
}

// ─── Registry surface ────────────────────────────────────────────────

export interface NodeRegistry {
  has: (kind: string) => boolean
  get: (kind: string) => RegisteredNodeDefinition | undefined
  entries: () => IterableIterator<[string, RegisteredNodeDefinition]>
  kindEntries: () => IterableIterator<[string, RegisteredNodeDefinition]>
  schemas: () => NodeSchema[]
  readonly size: number
}
