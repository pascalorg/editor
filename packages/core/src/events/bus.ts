import type { ThreeEvent } from '@react-three/fiber'
import mitt from 'mitt'
import type { Object3D } from 'three'
import type { PointAskPin, PointAskStatus } from '../agent-operations/point-context'
import type { SceneViewInterior, SceneViewPresentation } from '../agent-operations/scene-view'
import type {
  BlockNode,
  BoxVentNode,
  BuildingNode,
  CabinetModuleNode,
  CabinetNode,
  CeilingNode,
  ChimneyNode,
  ColumnNode,
  ConstructionDimensionNode,
  CupolaNode,
  DoorNode,
  DormerNode,
  DownspoutNode,
  DuctFittingNode,
  DuctSegmentNode,
  DuctTerminalNode,
  ElevatorNode,
  EyebrowVentNode,
  FenceNode,
  GuideNode,
  GutterNode,
  HvacEquipmentNode,
  ImportedMeshNode,
  ItemNode,
  LeanToExtensionNode,
  LevelNode,
  LinesetNode,
  LiquidLineNode,
  MeasurementNode,
  PipeFittingNode,
  PipeSegmentNode,
  PipeTrapNode,
  RidgeVentNode,
  RoofSegmentNode,
  ScanNode,
  SeparatorNode,
  ShelfNode,
  SiteNode,
  SkylightNode,
  SolarPanelNode,
  SpawnNode,
  StairNode,
  StairSegmentNode,
  StructuralGridNode,
  TurbineVentNode,
  UnitNode,
  WallNode,
  WindowNode,
  ZoneNode,
} from '../schema'
import type { AnyNode, AnyNodeId } from '../schema/types'

// Base event interfaces
export interface GridEvent {
  /** World-space intersection point on the floor grid or a scene surface. */
  position: [number, number, number]
  /**
   * Intersection in localFrameId when specified, otherwise the selected building.
   * Equals `position` when neither frame is available.
   * Use this for placing/committing anything that lives inside a building (walls, slabs, items, etc.).
   */
  localPosition: [number, number, number]
  /** Explicit scene-node coordinate frame for local fields, when provided. */
  localFrameId?: AnyNodeId
  /** Pointer ray in the same coordinate frame as `localPosition`. */
  localRay?: {
    origin: [number, number, number]
    direction: [number, number, number]
  }
  faceIndex?: number
  /**
   * Optional: the hit Three.js object. Present when the grid event was
   * synthesized from a R3F mesh hit (the legacy grid-plane mesh path);
   * absent when emitted by the canvas-level raycaster in
   * `use-grid-events.ts`, where there is no specific mesh to attribute
   * the intersection to.
   */
  object?: Object3D
  /** Architectural hit in the same coordinate frame as localPosition. */
  surfaceLocalPosition?: [number, number, number]
  /** Outward normal in the same coordinate frame as localPosition. */
  surfaceNormal?: [number, number, number]
  /** The architectural surface object hit by the cursor, when available. */
  surfaceObject?: Object3D
  /** Semantic architectural hit for scoped placement/drafting tools. */
  surfaceHit?: {
    kind: 'wall' | 'ceiling' | 'slab' | 'roof'
    hostId: AnyNodeId
    levelId?: AnyNodeId
    face: 'side' | 'top' | 'end' | 'unknown'
    side?: 'front' | 'back'
  }
  nativeEvent: ThreeEvent<PointerEvent>
}

export interface NodeEvent<T extends AnyNode = AnyNode> {
  /** Full address of the hit placement/part, when the mesh provides one. */
  subId?: string
  /** On a click: the part of the already selected node under the pointer (`subTarget`). */
  part?: string
  node: T
  position: [number, number, number]
  localPosition: [number, number, number]
  normal?: [number, number, number]
  faceIndex?: number
  object: Object3D
  stopPropagation: () => void
  nativeEvent: ThreeEvent<PointerEvent>
  // Set when the click originated from a dedicated selection affordance
  // (e.g. a ceiling corner handle) rather than the node's own surface
  // mesh. Lets selection logic accept handle clicks while ignoring clicks
  // on the body so they fall through to whatever sits below.
  viaHandle?: boolean
}

export type WallEvent = NodeEvent<WallNode>
export type FenceEvent = NodeEvent<FenceNode>
export type ItemEvent = NodeEvent<ItemNode>
export type ImportedMeshEvent = NodeEvent<ImportedMeshNode>
export type SiteEvent = NodeEvent<SiteNode>
export type BuildingEvent = NodeEvent<BuildingNode>
export type CabinetEvent = NodeEvent<CabinetNode>
export type CabinetModuleEvent = NodeEvent<CabinetModuleNode>
export type LevelEvent = NodeEvent<LevelNode>
export type LeanToExtensionEvent = NodeEvent<LeanToExtensionNode>
export type ZoneEvent = NodeEvent<ZoneNode>
export type ShelfEvent = NodeEvent<ShelfNode>
export type SlabEvent = NodeEvent<Extract<AnyNode, { type: 'slab' }>>
export type SpawnEvent = NodeEvent<SpawnNode>
export type CeilingEvent = NodeEvent<CeilingNode>
export type ColumnEvent = NodeEvent<ColumnNode>
export type ConstructionDimensionEvent = NodeEvent<ConstructionDimensionNode>
export type BlockEvent = NodeEvent<BlockNode>
export type RoofEvent = NodeEvent<Extract<AnyNode, { type: 'roof' }>>
export type RoofSegmentEvent = NodeEvent<RoofSegmentNode>
export type StairEvent = NodeEvent<StairNode>
export type StairSegmentEvent = NodeEvent<StairSegmentNode>
export type StructuralGridEvent = NodeEvent<StructuralGridNode>
export type WindowEvent = NodeEvent<Extract<AnyNode, { type: 'window' }>>
export type DoorEvent = NodeEvent<Extract<AnyNode, { type: 'door' }>>
export type ElevatorEvent = NodeEvent<ElevatorNode>
export type UnitEvent = NodeEvent<UnitNode>
export type ScanEvent = NodeEvent<ScanNode>
export type GuideEvent = NodeEvent<GuideNode>
export type BoxVentEvent = NodeEvent<BoxVentNode>
export type RidgeVentEvent = NodeEvent<RidgeVentNode>
export type TurbineVentEvent = NodeEvent<TurbineVentNode>
export type CupolaEvent = NodeEvent<CupolaNode>
export type EyebrowVentEvent = NodeEvent<EyebrowVentNode>
export type GutterEvent = NodeEvent<GutterNode>
export type ChimneyEvent = NodeEvent<ChimneyNode>
export type SolarPanelEvent = NodeEvent<SolarPanelNode>
export type SkylightEvent = NodeEvent<SkylightNode>
export type DormerEvent = NodeEvent<DormerNode>
export type DownspoutEvent = NodeEvent<DownspoutNode>
export type DuctSegmentEvent = NodeEvent<DuctSegmentNode>
export type DuctFittingEvent = NodeEvent<DuctFittingNode>
export type DuctTerminalEvent = NodeEvent<DuctTerminalNode>
export type HvacEquipmentEvent = NodeEvent<HvacEquipmentNode>
export type PipeSegmentEvent = NodeEvent<PipeSegmentNode>
export type PipeFittingEvent = NodeEvent<PipeFittingNode>
export type PipeTrapEvent = NodeEvent<PipeTrapNode>
export type LinesetEvent = NodeEvent<LinesetNode>
export type LiquidLineEvent = NodeEvent<LiquidLineNode>
export type MeasurementEvent = NodeEvent<MeasurementNode>
export type SeparatorEvent = NodeEvent<SeparatorNode>

// Event suffixes - exported for use in hooks
export const eventSuffixes = [
  'click',
  'move',
  'enter',
  'leave',
  'pointerdown',
  'pointerup',
  'context-menu',
  'double-click',
] as const

export type EventSuffix = (typeof eventSuffixes)[number]

// Kind-specific tools consume the native construction. General occurrences
// with the same class remain selectable through the generic node event.
type NativeKinds = Extract<AnyNode, { shapeSource: { kind: 'native' } }>['type']
type KindEventNode = Exclude<
  AnyNode,
  { type: NativeKinds; shapeSource?: import('../schema/nodes/element').ElementShapeSource }
>
type NodeEvents = {
  [N in KindEventNode as `${N['type']}:${EventSuffix}`]: NodeEvent<N>
}

type GridEvents = {
  [K in `grid:${EventSuffix}`]: GridEvent
}

type GenericNodeEvents = {
  [K in `node:${EventSuffix}`]: NodeEvent<AnyNode>
}

export interface CameraControlEvent {
  nodeId: AnyNode['id']
}

export interface SnapshotCapturePose {
  position: [number, number, number]
  quaternion: [number, number, number, number]
  /** Vertical field of view in degrees in the final standard-size output. */
  fov: number
}

export interface SnapshotSavedEvent {
  requestId?: string
  projectId?: string
  id: string
  url: string
  width: number
  height: number
}

export interface SnapshotCaptureFailedEvent {
  requestId: string
  error: string
}

/** An ephemeral capture's frame, handed back to the caller that asked for it. */
export interface SnapshotCapturedEvent {
  requestId: string
  blob: Blob
  width: number
  height: number
  presentation?: SceneViewPresentation
}

export interface ThumbnailGenerateEvent {
  projectId: string
  requestId?: string
  /** World-space pose for a standard capture without moving the viewport camera. */
  cameraPose?: SnapshotCapturePose
  captureMode?: 'standard' | 'viewport' | 'area'
  cropRegion?: { x: number; y: number; width: number; height: number }
  /**
   * Output size for `standard` captures (center-crop target). Defaults to
   * 1920×1080; the capture overlay passes other aspect presets (9:16, 4:3…).
   */
  standardSize?: { w: number; h: number }
  /**
   * When true, snap levels to their true positions before capturing (for a
   * consistent auto-thumbnail angle) and defer the capture if the tab is
   * hidden — the background auto-save path. Omit for user-driven captures
   * that should fire immediately from the current camera pose.
   */
  snapLevels?: boolean
  /**
   * When true, keep the rendered alpha channel — emits a transparent PNG
   * without baking the scene background into the output. Used by the
   * preset capture flow so saved preset thumbnails composite cleanly on
   * any palette background.
   */
  transparent?: boolean
  // ── a sheet's picture ──
  /** The ink edges wanted for this frame, else the canvas' setting (off with alpha). */
  edges?: 'off' | 'soft' | 'strong'
  /** An orthographic view of the caller's own: the capture camera at `position` looking at `target`, `viewWidth` metres across. */
  ortho?: {
    position: [number, number, number]
    target: [number, number, number]
    viewWidth: number
  }
  /** Node types hidden for this capture besides the helpers (a sheet's elevation hides the terrain). */
  hideTypes?: readonly string[]
  /** A perspective view of the caller's own (a sheet's cover view); the user's camera never moves. */
  perspective?: {
    position: [number, number, number]
    target: [number, number, number]
    fov?: number
  }
  /** Re-aim the sun at the face the pose looks at, for this frame. */
  lightFace?: boolean
  /**
   * The frame is the caller's alone: it comes back on `snapshot:captured` (matched by `requestId`)
   * and the host stores nothing — no snapshot, no thumbnail. An agent looking at the scene.
   */
  ephemeral?: boolean
  /** World clipping planes for this frame (a section's cut). */
  clip?: readonly { normal: [number, number, number]; constant: number }[]
  /** Look inside this floor for the frame: the rest of the house left out, its walls cut (view_scene). */
  interior?: SceneViewInterior
  /** The actual Solo/Exploded/Stacked presentation, without interior clipping. */
  presentation?: SceneViewPresentation
  /** Render the canvas at this multiple of its size for the frame (print-scale pictures). */
  supersample?: number
  /**
   * Whether the frame keeps the scene's instancing, batches and level of detail, loading only the
   * detail its own camera needs (true), or first brings every visual to full detail (false).
   * Absent, the generator decides: an agent's routine look keeps them, every other picture does not.
   */
  preserveLod?: boolean
}

export interface CameraControlFitSceneEvent {
  /**
   * XZ-plane axis-aligned bounds of the scene's geometry, computed from the
   * scene graph (see `@pascal-app/editor`'s `computeSceneBoundsXZ`). The
   * viewer's camera-controls listener frames the camera onto this box.
   * Omitted values fall back to the camera's default pose.
   */
  bounds?: {
    min: [number, number]
    max: [number, number]
    center: [number, number]
    size: [number, number]
  }
}

/**
 * Frames something for the viewer surfaces' navigation (a floor, a room, a
 * unit): the camera owner sets the distance and keeps its heading. A view
 * saved on the node wins over the box.
 */
export interface CameraControlFrameEvent {
  bounds: { min: [number, number, number]; max: [number, number, number] } | null
  pose?: {
    position: [number, number, number]
    target: [number, number, number]
    mode?: 'perspective' | 'orthographic'
    fov?: number
    zoom?: number
  }
}

export interface CameraPose {
  /** Apply the target and framing together, e.g. when centering an inspection pick. */
  immediate?: boolean
  position: [number, number, number]
  target: [number, number, number]
  projection: 'perspective' | 'orthographic'
  /** Width, in scene units, of the visible plane through `target`. */
  viewWidth?: number
  fov?: number
}

type CameraControlEvents = {
  'camera-controls:view': CameraControlEvent
  'camera-controls:focus': CameraControlEvent
  'camera-controls:capture': CameraControlEvent
  'camera-controls:top-view': undefined
  'camera-controls:orbit-cw': undefined
  'camera-controls:orbit-ccw': undefined
  'camera-controls:fit-scene': CameraControlFitSceneEvent
  'camera-controls:frame': CameraControlFrameEvent
  'camera-controls:generate-thumbnail': ThumbnailGenerateEvent
  /**
   * A run of captures as one session (a sheet's pictures, an agent's view): while `active`, the
   * editor presents the finished house (full-height walls, the storeys stacked, the materials' own
   * look) and the viewport keeps its last frame, so the person never sees the switch.
   * `preserveLod`: the session's pictures keep the scene as drawn, so an owner of batched or
   * instanced draws may leave them in place for as long as every session on asks for that.
   */
  'camera-controls:capture-session': { owner: string; active: boolean; preserveLod?: boolean }
  'camera-controls:apply-pose': CameraPose
  'camera-controls:cancel-pose': undefined
  'camera-controls:interaction-start': undefined
}

type ToolEvents = {
  /** `history`: asked by undo or redo, which goes ahead when no tool had anything to drop. */
  'tool:cancel': { history: true } | undefined
}

type GuideEvents = {
  'guide:set-reference-scale': { guideId: GuideNode['id'] }
  'guide:cancel-reference-scale': undefined
  'guide:deleted': { guideId: GuideNode['id'] }
}

type DoorAnimationEvents = {
  'door:animation-completed': {
    doorId: DoorNode['id']
    field: 'operationState' | 'swingAngle'
  }
}

type WindowAnimationEvents = {
  'window:animation-completed': {
    windowId: WindowNode['id']
    field: 'operationState' | 'shutterOpen' | 'rollerShutterOpen'
  }
}

type ProceduralMotionEvents = {
  /** A procedural item's commanded run (`motionCommand.sequence`) has its moving parts at rest. */
  'procedural:motion-settled': { nodeId: AnyNodeId; sequence: number }
}

type MechanismEvents = {
  /**
   * A mechanism that moves solid parts through the node's own geometry (`capabilities.mechanism`)
   * has brought them to rest at the pose it was switched to, and that geometry is rebuilt there.
   * What reads the built geometry (the walkthrough's collider) can read it again.
   */
  'mechanism:settled': { nodeId: AnyNodeId }
}

type ThumbnailEvents = {
  /**
   * `wholeWalls`: every wall drawn whole for the frame, whatever the wall mode (an authored pose, an interior view).
   * `preserveLod`: the frame hides no node of its own and keeps the scene as drawn, so an owner of
   * batched or instanced draws may leave them in place instead of handing every source back.
   */
  'thumbnail:before-capture': { wholeWalls?: boolean; preserveLod?: boolean } | undefined
  'thumbnail:after-capture': undefined
}

type SnapshotEvents = {
  'snapshot:saved': undefined | SnapshotSavedEvent
  'snapshot:capture-failed': SnapshotCaptureFailedEvent
  'snapshot:captured': SnapshotCapturedEvent
  'camera:go-to-position': { position: [number, number, number]; target: [number, number, number] }
}

type AIChatEvents = {
  'ai-chat:attach-images': {
    images: { url: string; name: string; kind: 'snapshot' | 'render' }[]
  }
}

export interface RoomPresetCreateEvent {
  zoneId: ZoneNode['id']
}

type PointAskEvents = {
  /** The chat's word on an ask's turn, for its pin. */
  'point-ask:status': PointAskStatus
  /** The pin tells the chat to light or open the ask's turn. */
  'point-ask:pin': PointAskPin
}

type RoomPresetEvents = {
  'room-preset:create': RoomPresetCreateEvent
}

type SelectionEvents = {
  /**
   * A node click accepted by an editor canvas selection path (2D or 3D) after
   * proxy routing. Hosts can react to the user's selection intent without
   * treating programmatic selection changes as canvas clicks. Part of the
   * plugin-facing bus: the WebXR plugin listens for it.
   */
  'selection:canvas-node-click': AnyNode
  /**
   * "Reveal this node" intent — the editor's node action menu emits it with the
   * selected node; whoever owns the node's catalog/panel (host browser, a
   * plugin's presets panel) listens and reveals it.
   */
  'selection:find-node': AnyNode
}

/** What a door, a window, its shutters or a switch sounds like when someone operates it. */
export type InteractionSound =
  | 'door-open'
  | 'door-swing'
  | 'door-close'
  | 'window-open'
  | 'window-swing'
  | 'window-close'
  | 'garage'
  | 'shutters-open'
  | 'shutters-close'
  | 'panel-open'
  | 'panel-swing'
  | 'panel-close'
  | 'switch-on'
  | 'switch-off'

type InteractionEvents = {
  /** A person operated something in a viewer; the host plays it if it has sound. */
  'interaction:sound': InteractionSound
}

type EditorEvents = GridEvents &
  GenericNodeEvents &
  NodeEvents &
  CameraControlEvents &
  ToolEvents &
  GuideEvents &
  DoorAnimationEvents &
  WindowAnimationEvents &
  ThumbnailEvents &
  SnapshotEvents &
  AIChatEvents &
  PointAskEvents &
  RoomPresetEvents &
  SelectionEvents &
  InteractionEvents &
  ProceduralMotionEvents &
  MechanismEvents

export const emitter = mitt<EditorEvents>()
