import type { AuthorScenePayload } from '../agent-tools/author-scene'
import { refuse } from '../agent-tools/refusal'
import { doorTypeFields, NEW_DOOR_FRAME_THICKNESS } from '../building/door-types'
import {
  DOOR_STYLES,
  type DoorStyle,
  doorStyleLook,
  getWindowStyleOverrides,
  WINDOW_STYLES,
  type WindowStyle,
} from '../building/opening-style-presets'
import { wallOpeningOf } from '../building/wall-opening-of'
import {
  doorWallEnvelope,
  envelopeReach,
  wallEnvelopeUnderTop,
  wallOpeningMargin,
} from '../building/wall-opening-room'
import { doorFacing } from '../building/wall-openings'
import {
  NEW_WINDOW_FRAME_THICKNESS,
  windowTakesStyle,
  windowTypeFields,
} from '../building/window-types'
import { cutFloorOpening } from '../commands/structure/floor-opening'
import { doorPositionForFacing, getDoorOpeningSize } from '../lib/door-opening'
import { floorRoomFaces } from '../lib/floor-room-faces'
import {
  matchScriptSlotsToLibrary,
  requireMeasured,
  scriptedSize,
  scriptSource,
} from '../lib/geometry-script-node'
import { exposedIntervals } from '../lib/level-footprints'
import {
  area,
  containsPoint,
  difference,
  intersection,
  type MultiPolygon,
  union,
} from '../lib/polygon-boolean'
import { roundFloorElevation } from '../lib/room-floor-feasibility'
import { roomEdges } from '../lib/room-graph'
import type { BoundaryNode } from '../lib/room-topology-index'
import { detectSpacesForLevel } from '../lib/space-detection'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import { type WallFaceScriptExtent, wallFaceScriptInputs } from '../lib/wall-face-script'
import { nodeSlotDeclarations } from '../node-slots'
import { nearestLibraryColorRef } from '../procedural-items/library-colors'
import { isRoomBoundary } from '../registry/room-boundaries'
import {
  type AnyNode,
  type CeilingNode,
  ColumnNode,
  type CompiledGeometryScript,
  CurtainWallConfig,
  DoorNode,
  FenceNode,
  type FloorOpeningNode,
  type GeometryArtifactManifest,
  getActiveRoofHeight,
  getSegmentSlopeFrame,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  type SceneMaterial,
  type SceneMaterialId,
  SlabNode,
  type StairNode,
  UnitNode,
  type WallFace,
  WallNode,
  WindowNode,
  ZoneNode,
} from '../schema'
import {
  isNativeDoor,
  isNativeSlab,
  isNativeStair,
  isNativeWall,
} from '../schema/element-base-kinds'
import { DoorType, WindowType } from '../schema/nodes/opening-types'
import { MIN_SLAB_THICKNESS } from '../schema/nodes/slab'
import { DEFAULT_LEVEL_HEIGHT, resolveCeilingHeight } from '../services/level-height'
import { pointInPolygon, projectWorldPointToWallLocalX, type Vec2 } from '../services/plan-geometry'
import { planRoofLevel } from '../services/roof-level'
import { CEILING_DRAW_OFFSET } from '../services/storey'
import { resolveRoofElevation } from '../systems/roof/roof-elevation'
import { getSlabSlopePlane, sampleSlabSlopePlane } from '../systems/slab/slab-slope'
import { stairArrivalOpening } from '../systems/stair/stair-footprint'
import { initializeWallLayout } from '../systems/wall/wall-authoring'
import {
  getMaxWallCurveOffset,
  getWallCenterlineSegments,
  getWallCurveLength,
  getWallSurfacePolygon,
  isCurvedWall,
  normalizeWallCurveOffset,
} from '../systems/wall/wall-curve'
import { getWallPlanFootprint, getWallThickness } from '../systems/wall/wall-footprint'
import { getWallLocalFaceZ } from '../systems/wall/wall-frame'
import { calculateWallMiters } from '../systems/wall/wall-joins'
import { roomFaceCover } from '../systems/wall/wall-room-sides'
import { migrateRoomZones } from '../utils/room-zone-migration'
import { addObject } from './add-object'
import { applySceneChanges } from './apply-changes'
import { authoredSceneChanges } from './authored-scene-merge'
import { createStair } from './create-stair'
import { paint } from './paint'
import { slabFloorOverlaps } from './room-findings'
import { type ColorSurface, exactColorMaterial, exactScriptSlots, MATTE } from './scene-materials'
import { queryBoundaries, queryNodes } from './scene-queries'
import type { AgentContext, AgentOperationOutcome, SceneChanges, SceneNodes } from './types'
import { setWallSkirting } from './wall-skirting'

/**
 * `author_scene`: a whole design, read by its author from the three.js module it wrote, handed
 * over as a payload and written as native Pascal nodes in one step. Not in AGENT_OPERATIONS: the
 * host compiles every module first (the MCP on its server, the chat in its worker) and passes the
 * results as `compiled`, keyed by the payload's item ids and, for an opening with code, by
 * `<wallId>/<index>`. Candidate ceiling points use `light/<level>/<index>` from
 * `authorSceneCeilingPoints`; a module whose compile failed is absent and comes back in the report
 * with the host's reason.
 *
 * The policy, decided with the owner: accept and report. Everything valid is written; every
 * defect comes back by the payload's own id with a reason; what Pascal fills in or drops is a
 * sentence in `defaults`; what it writes but doubts is a `warning`. Its join rule snaps a wall
 * end within reach of another wall's centerline onto it, reported per wall. Ids are derived from the payload, so the same payload writes the same
 * scene.
 */
export type AuthorSceneInput = {
  payload: AuthorScenePayload
  compiled: Record<string, CompiledGeometryScript>
  /** Why a module did not compile, keyed like `compiled`, for the report. */
  compileErrors?: Record<string, string>
  replace?: boolean
  buildingId?: string
  /** Hosts compile finishes against the candidate before making one scene commit. */
  prepareOnly?: boolean
}

/**
 * What a conversion keeps between revisions, spread over the nodes it wrote so every save fits live
 * collaboration (one shared change is at most 64 KB; a house's whole baseline is megabytes):
 * - on its building, `authorSceneState`: the seed its identities come from;
 * - on each level it wrote, `authorSceneWritten`: the nodes written under it and the source key of
 *   each keyed one, so a node the person deleted stays deleted;
 * - on each node it wrote, `authorSceneBase`: the node as written, the baseline a revision merges
 *   the person's edits against.
 */
export type AuthorSceneState = { version: 2; buildingId: string; seed: string }
type AuthorSceneWritten = { ids: string[]; keys: Record<string, string> }

/** A conversion as computed, before it is spread over the scene (`finalizeAuthorScene`). */
export type AuthorSceneCandidate = {
  buildingId: string
  seed: string
  ids: Record<string, string>
  nodes: Record<string, AnyNode>
}

const BOOKKEEPING = ['authorSceneBase', 'authorSceneWritten'] as const

/** A value as live collaboration and storage keep it: no undefined, no non-finite number. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** A node without the conversion's bookkeeping: what a person edits and a revision merges. */
function withoutBookkeeping(node: AnyNode): AnyNode {
  const metadata = node.metadata as Record<string, unknown> | undefined
  if (!(metadata && BOOKKEEPING.some((key) => key in metadata))) return node
  const kept = { ...metadata }
  for (const key of BOOKKEEPING) delete kept[key]
  return { ...node, metadata: kept } as AnyNode
}

/** A node the person deleted since the last conversion: present in the baseline, never read. */
const DELETED = { type: 'deleted' } as unknown as AnyNode

/**
 * The last conversion of `building`, read back from its levels and nodes: its seed, its source-key
 * identities, and the baseline of every node it wrote (a deleted one marked so).
 */
function authoredBaseline(scene: SceneNodes, building: AnyNode) {
  const state = building.metadata?.authorSceneState as AuthorSceneState | undefined
  if (!(state?.version === 2 && state.buildingId === building.id && typeof state.seed === 'string'))
    return undefined
  const ids: Record<string, string> = {}
  const nodes: Record<string, AnyNode> = {}
  // The building lists what it holds itself (its units); each level, what stands on it.
  for (const holder of [building, ...queryNodes(scene, { type: 'level', parentId: building.id })]) {
    const written = holder.metadata?.authorSceneWritten as AuthorSceneWritten | undefined
    if (!written) continue
    Object.assign(ids, written.keys)
    for (const id of written.ids) {
      const node = scene[id as keyof typeof scene] as AnyNode | undefined
      nodes[id] = (node?.metadata?.authorSceneBase as AnyNode | undefined) ?? DELETED
    }
  }
  return { seed: state.seed, ids, nodes }
}

export type AuthorSceneDefect = { id: string; code: string; message: string }

export type AuthorSceneReport = {
  levels: number
  walls: number
  doors: number
  windows: number
  /** Doorways with no leaf. */
  passages: number
  rooms: number
  roomsNamed: number
  slabs: number
  columns: number
  items: number
  /** Stairs written, each with the floor opening it owns in the level above. */
  stairs: number
  /** Voids cut through a level's floor and the ceiling under it. */
  voids: number
  /** Pascal's own roof segments, on the building's roof level. */
  roofSegments: number
  /** Units under the building, one per distinct name the rooms and the payload give. */
  units: number
  lights: number
  /**
   * Rooms whose floor finish and slabs whose surface finish is their module, counted by the host
   * that compiles them after the write.
   */
  floorScripts: number
  /** Wall faces whose finish is a module, counted by the host that compiles them after the write. */
  faceScripts: number
  /** The join rule applied: wall ends moved onto a centerline, with how far. */
  snapped: { id: string; end: 'start' | 'end'; movedM: number }[]
  /** What Pascal filled in or dropped, one sentence per fact. */
  defaults: string[]
  /** Written, but doubtful: by the payload's id, with a code. */
  warnings: AuthorSceneDefect[]
  defects: AuthorSceneDefect[]
  notes: string[]
  /**
   * Payload ids, `wall/i` openings, `room/level/i`, `stair/level/i`, `void/level/i` (its floor
   * opening), `light/level/i` ceiling points and `unit/<name>` to nodes.
   */
  ids: Record<string, string>
}

const JOIN_REACH = 0.3
/** The deepest floor between storeys: a wall stopping this far under the floor above carries it. */
const FLOOR_DEPTH = 0.5
const THIN_SLAB = 0.02
const MANY_SLABS = 20
const MANY_REGIONS = 24
const HEX = /^#[0-9a-f]{6}$/i

type Vec3 = [number, number, number]
type AuthorSceneWall = NonNullable<AuthorScenePayload['levels'][number]['walls']>[number]
type AuthorSceneRoom = AuthorScenePayload['levels'][number]['rooms'][number]
/** A payload wall with its ends after the join rule. */
type JoinedWall = {
  spec: AuthorSceneWall
  start: [number, number]
  end: [number, number]
  /** Its height as written: the payload's, or its storey's when it reaches into the floor above. */
  height: number
}

/**
 * Explicit payload keys retain their identities across revisions; derived nodes use the
 * conversion's retained seed. A changed payload never remints every existing wall or item.
 */
function idFactory(seed: string, previous: Record<string, string> = {}) {
  const counts = new Map<string, number>()
  return (kind: string, key?: string) => {
    const n = (counts.get(kind) ?? 0) + 1
    counts.set(kind, n)
    if (key && previous[key]?.startsWith(`${kind}_`)) return previous[key]!
    let hash = 0x811c9dc5
    for (const ch of `${seed}:${kind}:${key ?? n}`)
      hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0
    return `${kind}_as${hash.toString(16).padStart(8, '0')}`
  }
}

function payloadSeed(payload: AuthorScenePayload) {
  let hash = 0x811c9dc5
  for (const ch of JSON.stringify(payload))
    hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0
  return hash.toString(16)
}

const dist = (a: readonly number[], b: readonly number[]) =>
  Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!)

const metres = (value: number) => `${value.toFixed(2)} m`

/** The value given most often, the first one on a tie; undefined for none. */
const mostCommon = (values: readonly string[]): string | undefined => {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  let best: string | undefined
  for (const [value, count] of counts) if (!best || count > counts.get(best)!) best = value
  return best
}

/**
 * Where a wall end meets another wall's centerline: the projection onto that line, as long as it
 * lands on the wall or within reach past its ends. The line, not the segment, so a partition
 * stopping short of a wall extends to it, and the wall it meets does not slide to the partition.
 */
function nearestOnSegment(p: readonly number[], a: readonly number[], b: readonly number[]) {
  const len = Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!) || 1
  const t = ((p[0]! - a[0]!) * (b[0]! - a[0]!) + (p[1]! - a[1]!) * (b[1]! - a[1]!)) / (len * len)
  if (t * len < -JOIN_REACH || (t - 1) * len > JOIN_REACH)
    return { point: [p[0]!, p[1]!] as [number, number], distance: Number.POSITIVE_INFINITY }
  const q: [number, number] = [a[0]! + t * (b[0]! - a[0]!), a[1]! + t * (b[1]! - a[1]!)]
  return { point: q, distance: dist(p, q) }
}

/**
 * The bend Pascal stores (`curveOffset`) for an arc from start to end through a plan point: the
 * point's distance from the straight line, positive when it lies to the right looking from start
 * to end (away from the wall's left normal).
 */
function bendThrough(start: Vec2, end: Vec2, through: readonly number[]) {
  const [dx, dz] = [end[0] - start[0], end[1] - start[1]]
  return ((through[0]! - start[0]) * dz - (through[1]! - start[1]) * dx) / (Math.hypot(dx, dz) || 1)
}

/** The same on a curved wall: the nearest point of its arc, so a partition meets the curve. */
function nearestOnWall(p: readonly number[], wall: JoinedWall) {
  if (!wall.spec.through) return nearestOnSegment(p, wall.start, wall.end)
  const arc = {
    start: wall.start,
    end: wall.end,
    curveOffset: bendThrough(wall.start, wall.end, wall.spec.through),
  }
  let best = { point: [p[0]!, p[1]!] as [number, number], distance: Number.POSITIVE_INFINITY }
  for (const [a, b] of getWallCenterlineSegments(arc, 64)) {
    const [dx, dz] = [b.x - a.x, b.y - a.y]
    const t = ((p[0]! - a.x) * dx + (p[1]! - a.y) * dz) / (dx * dx + dz * dz || 1)
    const q: [number, number] = [
      a.x + Math.max(0, Math.min(1, t)) * dx,
      a.y + Math.max(0, Math.min(1, t)) * dz,
    ]
    if (dist(p, q) < best.distance) best = { point: q, distance: dist(p, q) }
  }
  return best
}

const cross = (o: Vec2, a: Vec2, b: Vec2) =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

/** Whether two segments cross each other's interior (touching ends and shared edges do not). */
function segmentsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const [d1, d2, d3, d4] = [cross(c, d, a), cross(c, d, b), cross(a, b, c), cross(a, b, d)]
  return d1 * d2 < 0 && d3 * d4 < 0
}

/** Whether two polygons share interior area: a slab flush against a wall's face does not. */
function polygonsOverlap(a: Vec2[], b: Vec2[]): boolean {
  if (a.some((p) => pointInPolygon(p, b, false)) || b.some((p) => pointInPolygon(p, a, false)))
    return true
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < b.length; j++)
      if (segmentsCross(a[i]!, a[(i + 1) % a.length]!, b[j]!, b[(j + 1) % b.length]!)) return true
  return false
}

/** A wall's footprint, pulled in by a few millimetres so a slab meeting its face is not on it. */
function wallFootprint(wall: {
  start: Vec2
  end: Vec2
  thickness: number
  curveOffset?: number
}): Vec2[] {
  if (wall.curveOffset)
    return getWallSurfacePolygon({ ...wall, thickness: wall.thickness - 0.01 }).map(
      ({ x, y }): Vec2 => [x, y],
    )
  const inset = 0.005
  const [dx, dz] = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
  const len = Math.hypot(dx, dz) || 1
  const [ux, uz] = [dx / len, dz / len]
  const half = Math.max(wall.thickness / 2 - inset, 0.001)
  const s: Vec2 = [wall.start[0] + ux * inset, wall.start[1] + uz * inset]
  const e: Vec2 = [wall.end[0] - ux * inset, wall.end[1] - uz * inset]
  return [
    [s[0] - uz * half, s[1] + ux * half],
    [e[0] - uz * half, e[1] + ux * half],
    [e[0] + uz * half, e[1] - ux * half],
    [s[0] + uz * half, s[1] - ux * half],
  ]
}

/**
 * Where an item stands and which way it faces, so what rests on it (another item, a light) is
 * written in its frame: Pascal keeps a hosted thing's position relative to its host.
 */
type Frame = { position: Vec3; yaw: number }

function toLocal(frame: Frame, world: Vec3): Vec3 {
  const [dx, dy, dz] = [
    world[0] - frame.position[0],
    world[1] - frame.position[1],
    world[2] - frame.position[2],
  ]
  const [c, s] = [Math.cos(frame.yaw), Math.sin(frame.yaw)]
  return [c * dx - s * dz, dy, s * dx + c * dz]
}

type PayloadLight = AuthorScenePayload['levels'][number]['lights'][number]

/**
 * A payload light's beam in its host's frame (so it turns with the host), or none for a point
 * light. A target on the light itself points it down.
 */
function lightSpot(light: PayloadLight, at: Vec3, host: Frame) {
  if (!light.direction && !light.target && light.angle === undefined) return undefined
  let [x, y, z] = light.target
    ? [light.target[0]! - at[0], light.target[1]! - at[1], light.target[2]! - at[2]]
    : (light.direction ?? [0, -1, 0])
  let length = Math.hypot(x!, y!, z!)
  if (length < 1e-6) [x, y, z, length] = [0, -1, 0, 1]
  const [c, s] = [Math.cos(host.yaw), Math.sin(host.yaw)]
  const round = (v: number) => Math.round(v * 1e4) / 1e4
  return {
    direction: [
      round((c * x! - s * z!) / length),
      round(y! / length),
      round((s * x! + c * z!) / length),
    ] as Vec3,
    angle: light.angle ?? 60,
    softness: light.softness ?? 0.4,
  }
}

/**
 * The finish a payload value writes. A library or scene ref passes through; a hex colour is kept
 * as an exact native material, one scene material per distinct colour and surface across the
 * payload, named by them. A host that keeps no scene materials gets the nearest library colour,
 * said once.
 */
function finishPool(context: AgentContext, say: (sentence: string) => void) {
  const materials: Record<SceneMaterialId, SceneMaterial> | undefined = context.materials
    ? { ...context.materials }
    : undefined
  const created: SceneMaterial[] = []
  let snapped = false
  return {
    materials,
    created,
    ref(value: string, surface: ColorSurface = MATTE): { ref: string } | { error: string } {
      if (value.startsWith('library:') || value.startsWith('scene:')) return { ref: value }
      if (!HEX.test(value)) return { error: `${value} is no colour: give #rrggbb or library:<id>.` }
      if (!materials) {
        if (!snapped)
          say('this host keeps no scene materials: colours written as the nearest library colour')
        snapped = true
        return { ref: nearestLibraryColorRef(value)!.ref }
      }
      const resolved = exactColorMaterial(materials, value, surface)
      if (resolved.created) {
        materials[resolved.sceneMaterial.id as SceneMaterialId] = resolved.sceneMaterial
        created.push(resolved.sceneMaterial)
      }
      return { ref: resolved.ref }
    },
  }
}

const isDoorType = (type: string): type is DoorType => DoorType.options.includes(type as DoorType)
const isWindowType = (type: string): type is WindowType =>
  WindowType.options.includes(type as WindowType)
const isDoorStyle = (style: string): style is DoorStyle =>
  (DOOR_STYLES as readonly string[]).includes(style)
const isWindowStyle = (style: string): style is WindowStyle =>
  (WINDOW_STYLES as readonly string[]).includes(style)

const CEILING_POINT_CODE = `export const mount = 'ceiling'
export default function build({ THREE }) {
  const material = new THREE.MeshStandardMaterial({ color: '#ffffff' })
  material.name = 'slot_body'
  return new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.008, 24), material)
}`

/** Candidate modules, compiled by the host before room derivation decides which points are used. */
export function authorSceneCeilingPoints(
  payload: AuthorScenePayload,
): { id: string; code: string }[] {
  return payload.levels.flatMap((level, index) => [
    ...level.lights.flatMap((light, i) =>
      light.fixture ? [] : [{ id: `light/${index}/${i}`, code: CEILING_POINT_CODE }],
    ),
    // A room left with no light gets one at its seed.
    ...level.rooms.map((_, i) => ({ id: roomLightId(index, i), code: CEILING_POINT_CODE })),
  ])
}

const roomLightId = (level: number, room: number) => `light/${level}/room/${room}`

/**
 * The rooms whose floor finish is a module, by their zone once the write made it: the host reads
 * each room's floor (`floorScriptInputs`), compiles the module for it and writes it with
 * `setRoomFloorScript`, which core cannot do without a three.js runtime. A room whose seed found
 * no enclosure has no zone and is already a defect.
 */
export function authorSceneFloorScripts(
  payload: AuthorScenePayload,
  report: Pick<AuthorSceneReport, 'ids'>,
): { roomId: string; zoneId: string; code: string }[] {
  return payload.levels.flatMap((level, index) =>
    level.rooms.flatMap((room, i) => {
      const roomId = `room/${index}/${i}`
      const zoneId = report.ids[roomId]
      return room.floorCode && zoneId ? [{ roomId, zoneId, code: room.floorCode }] : []
    }),
  )
}

/**
 * The slabs whose surface finish is a module, by their node once the write made them: the host
 * reads each slab's surface (`slabSurfaceScriptInputs`), compiles the module for it and writes it
 * with `setSlabSurfaceScript`, as it does a room's floor module.
 */
export function authorSceneSlabScripts(
  payload: AuthorScenePayload,
  report: Pick<AuthorSceneReport, 'ids'>,
): { slabId: string; nodeId: string; name: string; code: string }[] {
  return payload.levels.flatMap((level, index) =>
    (level.slabs ?? []).flatMap((slab, i) => {
      const slabId = `slab/${index}/${i}`
      const nodeId = report.ids[slabId]
      return slab.surfaceCode && nodeId
        ? [{ slabId, nodeId, name: slab.name ?? slabId, code: slab.surfaceCode }]
        : []
    }),
  )
}

/** A wall face whose finish is a module, for the host to compile once the write is applied. */
export type AuthorSceneFaceScript = {
  /** The payload's wall id. */
  wallId: string
  face: WallFace
  nodeId: string
  code: string
  toHeight?: number
  /** A room's stretch of a face that runs on past it, metres along the wall; absent, the whole face. */
  u0?: number
  u1?: number
}

/**
 * Which faces the payload's face modules build on, and why the others cannot be: a wall's own
 * `faceLeft` (face a) and `faceRight` (face b), its `faceOutside` on the faces no room of its level
 * looks into, then each room's `wallCode` on the stretch of each face its floor meets (the spans of
 * the room the zone was derived from, the faces `setWallSkirting` runs along) — a bathroom's tile
 * stops where the bathroom does on a wall that runs on past it — where a wall's own module wins.
 * A face with nothing to build on (a curved or curtain wall), a left or right face no room looks
 * into, or an outside module on a wall with rooms on both faces is a `no_face` defect.
 */
function resolveFaceScripts(
  payload: AuthorScenePayload,
  ids: AuthorSceneReport['ids'],
  nodes: SceneNodes,
): {
  scripts: AuthorSceneFaceScript[]
  defects: AuthorSceneDefect[]
  warnings: AuthorSceneDefect[]
} {
  const scripts: AuthorSceneFaceScript[] = []
  const defects: AuthorSceneDefect[] = []
  const warnings: AuthorSceneDefect[] = []
  const side = (face: WallFace) => (face === 'a' ? 'left' : 'right')
  const add = (
    wallId: string,
    face: WallFace,
    nodeId: string,
    code: string,
    extent: WallFaceScriptExtent = {},
  ): AuthorSceneFaceScript => {
    const script: AuthorSceneFaceScript = { wallId, face, nodeId, code }
    for (const key of ['toHeight', 'u0', 'u1'] as const)
      if (extent[key] !== undefined) script[key] = extent[key]
    scripts.push(script)
    return script
  }
  const flat = 'is curved, a curtain wall or has no height'
  payload.levels.forEach((level, index) => {
    const walls = (level.walls ?? []).flatMap((spec) => {
      const nodeId = ids[spec.id]
      return nodeId && isNativeWall(nodes[nodeId]) ? [{ spec, nodeId }] : []
    })
    const owned = new Set<string>()
    for (const { spec, nodeId } of walls) {
      for (const [face, module] of [
        ['a', spec.faceLeft],
        ['b', spec.faceRight],
      ] as const) {
        if (!module) continue
        owned.add(`${nodeId}/${face}`)
        const id = `${spec.id}/${face}`
        if (!wallFaceScriptInputs(nodes, nodeId, face, { toHeight: module.toHeight }))
          defects.push({
            id,
            code: 'no_face',
            message: `Wall ${spec.id} ${flat}: its ${side(face)} face has nothing a script can build on and keeps its paint.`,
          })
        else if (roomFaceCover(nodes, nodeId)[face] === 'none')
          defects.push({
            id,
            code: 'no_face',
            message: `No room looks into the ${side(face)} face of wall ${spec.id} (left and right as seen from its start to its end): its face script was not written.`,
          })
        else add(spec.id, face, nodeId, module.code, { toHeight: module.toHeight })
      }
      const outside = spec.faceOutside
      if (!outside) continue
      if (!wallFaceScriptInputs(nodes, nodeId, 'a', { toHeight: outside.toHeight })) {
        defects.push({
          id: `${spec.id}/outside`,
          code: 'no_face',
          message: `Wall ${spec.id} ${flat}: its outside face has nothing a script can build on and keeps its paint.`,
        })
        continue
      }
      const cover = roomFaceCover(nodes, nodeId)
      const faces = (['a', 'b'] as const).filter((face) => cover[face] === 'none')
      if (!faces.length)
        defects.push({
          id: `${spec.id}/outside`,
          code: 'no_face',
          message: `Rooms look into both faces of wall ${spec.id}: it has no outside face, so its faceOutside was not written.`,
        })
      for (const face of faces)
        add(spec.id, face, nodeId, outside.code, { toHeight: outside.toHeight })
    }
    type FaceRoom = {
      name: string
      code: string
      toHeight?: number
      t0: number
      t1: number
      script?: AuthorSceneFaceScript
    }
    const byRoom = new Map<string, FaceRoom>()
    for (const [i, room] of level.rooms.entries()) {
      const roomId = `room/${index}/${i}`
      const zone = nodes[ids[roomId] ?? '']
      if (!room.wallCode || zone?.type !== 'zone') continue
      const boundaries = queryBoundaries(nodes, zone.parentId ?? null)
      const zoneWalls = [...zone.boundaryWallIds].sort().join()
      const derived = floorRoomFaces(boundaries).find(
        (r) =>
          roomEdges(r.spans).boundaryWallIds.join() === zoneWalls &&
          pointInPolygon(room.seed as Vec2, r.referencePolygon),
      )
      // The room's stretch of each face, as fractions of the wall's chord.
      const faces = new Map<string, { t0: number; t1: number }>()
      for (const s of derived?.spans ?? []) {
        if (s.mode !== 'body' || s.t1 <= s.t0) continue
        const key = `${s.boundaryId}/${s.face}`
        const seen = faces.get(key)
        faces.set(key, {
          t0: Math.min(s.t0, seen?.t0 ?? s.t0),
          t1: Math.max(s.t1, seen?.t1 ?? s.t1),
        })
      }
      if (!faces.size) {
        defects.push({
          id: roomId,
          code: 'no_face',
          message: `No wall face looks into "${room.name}": its wallCode was not written.`,
        })
        continue
      }
      for (const { spec, nodeId } of walls) {
        for (const face of ['a', 'b'] as const) {
          const key = `${nodeId}/${face}`
          const stretch = faces.get(key)
          if (!stretch || owned.has(key)) continue
          const wall = nodes[nodeId] as WallNode
          const length = Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
          const along = (t0: number, t1: number): WallFaceScriptExtent => ({
            toHeight: room.wallToHeight,
            u0: t0 > WHOLE_FACE ? t0 * length : undefined,
            u1: t1 < 1 - WHOLE_FACE ? t1 * length : undefined,
          })
          const extent = along(stretch.t0, stretch.t1)
          const other = byRoom.get(key)
          if (other) {
            if (other.code === room.wallCode && other.toHeight === room.wallToHeight) {
              // Rooms that share a finish share one build, from the first room's stretch to the last's.
              other.t0 = Math.min(other.t0, stretch.t0)
              other.t1 = Math.max(other.t1, stretch.t1)
              if (other.script) {
                const { u0, u1 } = along(other.t0, other.t1)
                delete other.script.u0
                delete other.script.u1
                Object.assign(
                  other.script,
                  u0 === undefined ? {} : { u0 },
                  u1 === undefined ? {} : { u1 },
                )
              }
            } else
              warnings.push({
                id: `${spec.id}/${face}`,
                code: 'face_shared',
                message: `The ${side(face)} face of wall ${spec.id} looks into "${other.name}" and "${room.name}": one face takes one module, so only "${other.name}"'s stretch is built by its wallCode and "${room.name}"'s stretch keeps its paint. Give that wall a faceLeft / faceRight, or split it where the rooms meet.`,
              })
            continue
          }
          const entry: FaceRoom = {
            name: room.name,
            code: room.wallCode,
            toHeight: room.wallToHeight,
            ...stretch,
          }
          byRoom.set(key, entry)
          if (!wallFaceScriptInputs(nodes, nodeId, face, extent))
            defects.push({
              id: `${spec.id}/${face}`,
              code: 'no_face',
              message: `Wall ${spec.id} ${flat}: "${room.name}"'s wallCode was not written on its ${side(face)} face, which keeps its paint.`,
            })
          else entry.script = add(spec.id, face, nodeId, room.wallCode, extent)
        }
      }
    }
  })
  return { scripts, defects, warnings }
}

/** A room's stretch within this share of a wall's end runs to that end: the whole face. */
const WHOLE_FACE = 1e-3

/** Below this share a floor or face finish leaves enough of its host bare to be worth a warning. */
const FINISH_COVERED = 0.98

/** Where a floor or face script's build was compiled: the room's floor outline, or the wall's face. */
export type AuthorSceneFinishHost =
  | { room: string; polygon: [number, number][] }
  | { wall: string; face: WallFace }

const figure = (value: number) => String(Math.round(value * 100) / 100)

/** A bare patch on a floor, by the edges of the floor's bounds it runs along, and its extent. */
function floorPatch(
  { min, max }: { min: [number, number]; max: [number, number] },
  polygon: [number, number][],
): string {
  const reach = 0.05
  const xs = polygon.map(([x]) => x)
  const zs = polygon.map(([, z]) => z)
  const touches = {
    north: min[1] <= Math.min(...zs) + reach,
    south: max[1] >= Math.max(...zs) - reach,
    west: min[0] <= Math.min(...xs) + reach,
    east: max[0] >= Math.max(...xs) - reach,
  }
  const sides = (Object.keys(touches) as (keyof typeof touches)[]).filter((side) => touches[side])
  const ns = sides.filter((side) => side === 'north' || side === 'south')
  const ew = sides.filter((side) => side === 'west' || side === 'east')
  const where =
    sides.length === 0
      ? 'inside the floor'
      : sides.length === 1
        ? `along the ${sides[0]} edge`
        : sides.length > 2
          ? 'over most of the floor'
          : ns.length === 1
            ? `in the ${ns[0]}-${ew[0]} corner`
            : `across the floor from ${sides[0]} to ${sides[1]}`
  return `${where} (${figure(max[0] - min[0])} × ${figure(max[1] - min[1])} m, x ${figure(min[0])} to ${figure(max[0])}, z ${figure(min[1])} to ${figure(max[1])})`
}

/**
 * The `finish_gaps` warning for a floor or face script whose build leaves part of its host bare:
 * its `coverage` under FINISH_COVERED with at least one bare patch, each named by where it lies.
 * Joints make no patch, so a tiled finish is never warned for its joints alone. Null otherwise.
 */
export function authorSceneFinishGaps(
  id: string,
  manifest: GeometryArtifactManifest,
  host: AuthorSceneFinishHost,
): AuthorSceneDefect | null {
  const { coverage, uncovered } = manifest
  if (coverage === undefined || coverage >= FINISH_COVERED || !uncovered?.length) return null
  const share = `${Math.round(coverage * 100)}%`
  const message =
    'room' in host
      ? `The floor finish of "${host.room}" covers ${share} of its floor: uncovered ${uncovered.map((patch) => floorPatch(patch, host.polygon)).join('; ')}.`
      : `The finish on the ${host.face === 'a' ? 'left' : 'right'} face of wall ${host.wall} covers ${share} of the face: uncovered ${uncovered
          .map(
            ({ min, max }) =>
              `${figure(min[0])} to ${figure(max[0])} m along the wall from its start, ${figure(min[1])} to ${figure(max[1])} m up (${figure(max[0] - min[0])} × ${figure(max[1] - min[1])} m)`,
          )
          .join('; ')}.`
  return { id, code: 'finish_gaps', message }
}

/**
 * The wall faces whose finish is a module, once the write made the walls and the rooms: the host
 * reads each face (`wallFaceScriptInputs`), compiles the module for it and writes it with
 * `setWallFaceScript`, which core cannot do without a three.js runtime. The faces that cannot take
 * one are already `no_face` defects in the operation's report.
 */
export function authorSceneFaceScripts(
  payload: AuthorScenePayload,
  report: Pick<AuthorSceneReport, 'ids'>,
  nodes: SceneNodes,
): AuthorSceneFaceScript[] {
  return resolveFaceScripts(payload, report.ids, nodes).scripts
}

export function authorScene(
  scene: SceneNodes,
  input: AuthorSceneInput,
  context: AgentContext,
): AgentOperationOutcome & {
  result: AuthorSceneReport
  candidate: AuthorSceneCandidate
  buildingId: string
} {
  const { payload } = input
  const sourceKeys = new Set<string>()
  const claimSourceKey = (key: string) => {
    if (sourceKeys.has(key))
      refuse(
        'duplicate_source_id',
        `Source id "${key}" is repeated. Give every wall and item a unique id across all levels; opening and generated-part keys must also remain distinct.`,
        { id: key, mutationApplied: false },
      )
    sourceKeys.add(key)
  }
  payload.levels.forEach((level, index) => {
    claimSourceKey(`level/${index}`)
    for (const [kind, parts] of [
      ['room', level.rooms],
      ['slab', level.slabs],
      ['column', level.columns],
      ['light', level.lights],
      ['stair', level.stairs],
      ['void', level.voids],
    ] as const)
      parts?.forEach((_, i) => {
        claimSourceKey(`${kind}/${index}/${i}`)
      })
    for (const wall of level.walls ?? []) {
      claimSourceKey(wall.id)
      wall.openings?.forEach((_, i) => {
        claimSourceKey(`${wall.id}/${i}`)
      })
    }
    for (const item of level.items ?? []) claimSourceKey(item.id)
  })
  for (const item of payload.roof?.items ?? []) claimSourceKey(item.id)
  for (const unit of payload.units) claimSourceKey(`unit/${unit.name}`)
  const buildings = Object.values(scene).filter((n) => n.type === 'building')
  const selected =
    input.buildingId ?? (context.activeLevelId ? scene[context.activeLevelId]?.parentId : undefined)
  const building = selected
    ? buildings.find((node) => node.id === selected)
    : buildings.length === 1
      ? buildings[0]
      : undefined
  if (!building) refuse('no_building', 'The scene has no building to put the levels in.')
  const existingLevels = Object.values(scene).filter(
    (n) => n.type === 'level' && n.parentId === building.id,
  )
  const previous = authoredBaseline(scene, building)
  const converted = Boolean(previous) || existingLevels.some((l) => l.metadata?.authorScene)
  if (converted && !input.replace)
    refuse(
      'conversion_exists',
      'This scene already holds a conversion. Pass replace: true to write over it.',
    )

  if (
    !previous &&
    (converted ||
      existingLevels.some((level) =>
        Object.values(scene).some((node) => node.parentId === level.id),
      ))
  )
    refuse(
      'existing_design',
      'This building already contains work without a retained conversion baseline. Use its native edit tools or convert into a separate building; existing geometry will not be replaced.',
      { mutationApplied: false },
    )
  const seed = previous?.seed ?? `${building.id}:${payloadSeed(payload)}`
  const mint = idFactory(seed, previous?.ids)
  const report: AuthorSceneReport = {
    levels: 0,
    walls: 0,
    doors: 0,
    windows: 0,
    passages: 0,
    rooms: 0,
    roomsNamed: 0,
    slabs: 0,
    columns: 0,
    items: 0,
    stairs: 0,
    voids: 0,
    roofSegments: 0,
    units: 0,
    lights: 0,
    floorScripts: 0,
    faceScripts: 0,
    snapped: [],
    defaults: [],
    warnings: [],
    defects: [],
    notes: [...payload.notes],
    ids: {},
  }
  const defect = (id: string, code: string, message: string) =>
    report.defects.push({ id, code, message })
  const warn = (id: string, code: string, message: string) =>
    report.warnings.push({ id, code, message })
  const say = (sentence: string) => report.defaults.push(sentence)
  const finishes = finishPool(context, say)
  const finishRef = (
    value: string | undefined,
    id: string,
    surface?: ColorSurface,
  ): string | undefined => {
    if (!value) return undefined
    const got = finishes.ref(value, surface)
    if ('error' in got) {
      defect(id, 'invalid_color', got.error)
      return undefined
    }
    return got.ref
  }
  const exactSlots = (compiled: CompiledGeometryScript, id: string) =>
    exactScriptSlots(
      compiled.manifest,
      matchScriptSlotsToLibrary(compiled.manifest),
      (hex, surface) => finishRef(hex, id, surface),
    )
  const paintContext = (levelId: string): AgentContext => ({
    ...context,
    activeLevelId: levelId,
    ...(finishes.materials ? { materials: finishes.materials } : {}),
  })

  // A separate candidate contains only its building and ancestors, never another building's work.
  const draft: Record<string, AnyNode> = {}
  let ancestor: AnyNode | undefined = building
  while (ancestor && !draft[ancestor.id]) {
    draft[ancestor.id] = { ...ancestor, children: [] } as AnyNode
    ancestor = ancestor.parentId ? scene[ancestor.parentId] : undefined
  }

  const scaffoldIds = new Set(Object.keys(draft))
  const levelNodes: ReturnType<typeof LevelNode.parse>[] = []
  const levelWalls: {
    walls: JoinedWall[]
    wallNodes: Map<string, JoinedWall & { node: WallNode }>
  }[] = []
  const itemNodeIds = new Map<string, string>()
  const itemFrames = new Map<string, Frame>()
  const skirtings: {
    id: string
    nodeId: string
    levelId: string
    skirting: NonNullable<AuthorSceneWall['skirting']>
  }[] = []
  let untypedWindows = 0
  /** By upper level index: the storey under it and the height of the tallest wall carrying it. */
  const floorsAbove = new Map<number, { below: string; wallHeight: number; storey: number }>()

  payload.levels.forEach((level, index) => {
    // A storey is as tall as the climb to the next level's floor; the top one, as its walls.
    const above = payload.levels[index + 1]
    const walled = Math.max(0, ...(level.walls ?? []).map((w) => w.height)) || DEFAULT_LEVEL_HEIGHT
    if (above && above.elevation <= level.elevation)
      say(
        `"${above.name}" (elevation ${metres(above.elevation)}) is not above "${level.name}" (${metres(level.elevation)}): "${level.name}" is as tall as its walls, ${metres(walled)}`,
      )
    const storey =
      above && above.elevation > level.elevation ? above.elevation - level.elevation : 0
    const levelNode = LevelNode.parse({
      object: 'node',
      type: 'level',
      id: mint('level', `level/${index}`),
      parentId: building!.id,
      visible: true,
      metadata: { authorScene: { elevation: level.elevation } },
      name: level.name,
      level: index,
      height: storey || walled,
      children: [],
    })
    draft[levelNode.id] = levelNode
    report.ids[`level/${index}`] = levelNode.id
    levelNodes.push(levelNode)
    const place = (node: AnyNode) => {
      draft[node.id] = node
      levelNode.children.push(node.id as never)
    }

    // ---------- walls, joined ----------
    // Walls keep their height; the floor above is built between the storeys, from the tallest wall
    // carrying it up to its surface. A wall reaching into that floor stops under it, following the
    // storey as a drawn wall does.
    const reaches = (height: number) => storey > 0 && height > storey - MIN_SLAB_THICKNESS
    const walls: JoinedWall[] = (level.walls ?? []).map((w) => ({
      spec: w,
      start: [...w.start] as [number, number],
      end: [...w.end] as [number, number],
      height: reaches(w.height) ? storey : w.height,
    }))
    const carrying = walls
      .map((w) => w.spec.height)
      .filter((height) => storey > 0 && !reaches(height) && height >= storey - FLOOR_DEPTH)
    if (carrying.length)
      floorsAbove.set(index + 1, { below: level.name, wallHeight: Math.max(...carrying), storey })
    const stopped = [
      ...new Set(walls.filter((w) => w.height !== w.spec.height).map((w) => w.spec.height)),
    ]
    if (stopped.length)
      say(
        `walls of "${level.name}" given ${stopped.map(metres).join(', ')} reach the floor of "${above!.name}", ${metres(storey)} up: they stop under it, following the storey`,
      )
    for (const w of walls) {
      for (const end of ['start', 'end'] as const) {
        const pt = w[end]
        let best: { point: [number, number]; distance: number } | null = null
        for (const o of walls) {
          if (o === w) continue
          const near = nearestOnWall(pt, o)
          if (near.distance < JOIN_REACH && (!best || near.distance < best.distance)) best = near
        }
        if (best && best.distance > 0.001) {
          report.snapped.push({
            id: w.spec.id,
            end,
            movedM: Math.round(best.distance * 1000) / 1000,
          })
          w[end] = best.point
        }
      }
    }
    const wallNodes = new Map<string, JoinedWall & { node: WallNode }>()
    for (const w of walls) {
      if (dist(w.start, w.end) < 0.05) {
        defect(w.spec.id, 'wall_too_short', 'The wall is shorter than 5 cm after joining.')
        continue
      }
      const bend = w.spec.through ? bendThrough(w.start, w.end, w.spec.through) : 0
      const curve = bend ? normalizeWallCurveOffset(w, bend) : 0
      if (w.spec.through && !curve)
        say(`wall ${w.spec.id}: its through point is on the straight line: written straight`)
      else if (Math.abs(bend) > getMaxWallCurveOffset(w) + 1e-9)
        say(
          `wall ${w.spec.id}: its through point stands ${metres(Math.abs(bend))} off the straight line, more than half its ${metres(dist(w.start, w.end))} span: written as a half circle, ${metres(Math.abs(curve))} out`,
        )
      const { curtain } = w.spec
      const node = WallNode.parse({
        object: 'node',
        type: 'wall',
        id: mint('wall', w.spec.id),
        parentId: levelNode.id,
        visible: true,
        metadata: { authorScene: { id: w.spec.id } },
        children: [],
        start: w.start,
        end: w.end,
        ...(w.height === w.spec.height ? { height: w.spec.height } : {}),
        thickness: w.spec.thickness,
        ...(curve ? { curveOffset: curve } : {}),
        ...(curtain
          ? {
              wallType: 'curtain',
              curtainWall: CurtainWallConfig.parse({
                columns: {
                  layout: 'maximum-spacing',
                  spacing: Math.min(100, Math.max(0.2, curtain.spacing)),
                },
              }),
            }
          : {}),
      })
      place(node)
      wallNodes.set(w.spec.id, { ...w, node })
      if (w.spec.skirting)
        skirtings.push({
          id: w.spec.id,
          nodeId: node.id,
          levelId: levelNode.id,
          skirting: w.spec.skirting,
        })
      report.ids[w.spec.id] = node.id
      report.walls++
      // ---------- its openings: along the arc on a curved wall, as Pascal places them ----------
      const length = curve ? getWallCurveLength(node) : dist(w.start, w.end)
      ;(w.spec.openings ?? []).forEach((o, i) => {
        const id = `${w.spec.id}/${i}`
        const passage = o.kind === 'passage'
        const kind = passage ? 'door' : o.kind
        if (passage) {
          const leaf = (['type', 'style', 'leaves', 'hinge', 'swing', 'code'] as const).filter(
            (field) => o[field] !== undefined,
          )
          if (leaf.length) say(`passage ${id}: it has no leaf, its ${leaf.join(', ')} ignored`)
        }
        // A module supplies geometry; the declared type still describes how the opening works.
        let compiled: CompiledGeometryScript | undefined
        if (o.code && !passage) {
          compiled = input.compiled[id]
          if (!compiled) {
            defect(id, 'compile_failed', input.compileErrors?.[id] ?? 'The module did not compile.')
            return
          }
          if (compiled.mount !== 'wall') {
            defect(
              id,
              'wrong_mount',
              `A ${o.kind}'s module uses mount 'wall', not '${compiled.mount}'.`,
            )
            return
          }
          try {
            requireMeasured(compiled, { label: o.name ?? id, tool: 'author_scene' })
          } catch (error) {
            const e = error as { code?: string; message?: string }
            defect(id, e.code ?? 'unmeasurable_object', e.message ?? String(error))
            return
          }
          if (o.style) say(`${o.kind} ${id}: style ignored, its module builds it`)
        }
        const [width, height] = compiled ? scriptedSize(compiled.manifest) : [o.width, o.height]
        const door = {
          ...o,
          width,
          height,
          doorType: o.type && isDoorType(o.type) ? o.type : 'hinged',
        }
        const size =
          o.kind === 'door' && !compiled
            ? getDoorOpeningSize(door)
            : { width, height, leafOffsetX: 0 }
        if (size.width > length + 0.01) {
          defect(
            id,
            'opening_wider_than_wall',
            `${o.kind} ${width.toFixed(2)} m wide on a ${length.toFixed(2)} m wall.`,
          )
          return
        }
        // The leaf count a door is written with: its own, or the first its style allows.
        const allowed = wallOpeningOf(o.kind)?.leafCounts?.({
          doorType: o.type,
          slidingStyle: o.slidingStyle,
        })
        const leaves =
          allowed && !(o.leaves && allowed.counts.includes(o.leaves)) ? allowed.counts[0] : o.leaves
        // What the opening takes on its wall: its cutout and, for a face-mounted door, the rail
        // and parked leaves it runs along the face past it, which stay between the wall's ends.
        const parts =
          wallOpeningOf(o.kind)?.faceBand && !compiled
            ? doorWallEnvelope({
                ...door,
                ...(leaves ? { leafCount: leaves } : {}),
              } as Parameters<typeof doorWallEnvelope>[0])
            : [{ left: -size.width / 2, right: size.width / 2, bottom: 0, top: size.height }]
        const reach = envelopeReach(parts)
        // A face band keeps off a curtain wall's frame, as add_door has it; a cutout alone keeps
        // the check it had.
        const band = parts.length > 1
        const margin = band ? wallOpeningMargin(node) : 0
        if (reach.right - reach.left > length - 2 * margin + 0.01) {
          defect(
            id,
            'opening_wider_than_wall',
            `${o.kind} ${width.toFixed(2)} m wide on a ${length.toFixed(2)} m wall, ${(reach.right - reach.left).toFixed(2)} m along it with the leaves it parks on the wall face.`,
          )
          return
        }
        const centre = Math.min(
          Math.max(o.along, margin - reach.left),
          length - margin - reach.right,
        )
        // Parts on the wall face over the cutout (leaves lapping the head, their rail, an operator
        // box) need the wall up to their top, over the rail they run along, where the door lands.
        if (o.kind === 'door') {
          const top = wallEnvelopeUnderTop(node, draft, parts, band ? centre : o.along, o.sill)
          if (!top.fits) {
            defect(
              id,
              'wall_too_low',
              `Wall ${w.spec.id} is ${metres(top.wallHeight)} high, too low for a ${metres(top.height - o.sill)} door at sill ${metres(o.sill)}.`,
            )
            return
          }
        }
        // A door or window is flat, set on the arc at its centre: its ends leave the curve.
        if (curve) {
          const chord = dist(w.start, w.end)
          const radius = (chord * chord) / (8 * Math.abs(curve)) + Math.abs(curve) / 2
          const standoff = radius - Math.sqrt(Math.max(0, radius ** 2 - (size.width / 2) ** 2))
          const half = w.spec.thickness / 2
          if (standoff > half)
            warn(
              id,
              'flat_on_arc',
              `The ${metres(width)} ${o.kind} is flat on wall ${w.spec.id}, an arc of radius ${metres(radius)}: its ends stand ${metres(standoff)} off the curve, past the wall's faces. Set narrower ones side by side, at most ${metres(2 * Math.sqrt(radius ** 2 - (radius - half) ** 2))} wide.`,
            )
        }
        const x = centre + size.leafOffsetX
        if (Math.abs(centre - o.along) > 0.01)
          say(
            `${o.kind} ${id}: moved ${Math.abs(centre - o.along).toFixed(2)} m along the wall to fit inside it`,
          )
        const common = {
          object: 'node',
          id: mint(kind, id),
          parentId: node.id,
          visible: true,
          metadata: { authorScene: { id, color: o.color ?? null } },
          wallId: node.id,
          casingFaceA: true,
          casingFaceB: true,
          width,
          height,
          rotation: [0, 0, 0],
          ...(o.name ? { name: o.name } : {}),
          ...(o.shape ? { openingShape: o.shape } : {}),
          ...(o.archHeight === undefined ? {} : { archHeight: Math.min(o.archHeight, height) }),
          ...(compiled
            ? {
                source: scriptSource(compiled, { category: o.kind }),
                slots: exactSlots(compiled, id),
              }
            : {}),
        }
        let opening: AnyNode
        if (passage) {
          opening = DoorNode.parse({
            ...common,
            type: 'door',
            frameThickness: NEW_DOOR_FRAME_THICKNESS,
            position: [x, o.sill + height / 2, 0],
            openingKind: 'opening',
          })
          report.passages++
        } else if (o.kind === 'door') {
          const type = o.type
          if (type && !isDoorType(type))
            defect(id, 'type_mismatch', `${type} is a window type; the door is written hinged.`)
          const style = o.style && !compiled ? o.style : undefined
          if (style && !isDoorStyle(style))
            defect(
              id,
              'style_mismatch',
              `${style} is a window style; the door keeps its panel leaf.`,
            )
          if (allowed && o.leaves && !allowed.counts.includes(o.leaves))
            defect(
              id,
              'leaf_count_mismatch',
              `A ${allowed.label} has ${[...allowed.counts].sort((a, b) => a - b).join(' or ')} leaves; the door is written with ${allowed.counts[0]}.`,
            )
          const hingesSide = o.hinge === 'end' ? 'right' : 'left'
          const handleSide = hingesSide === 'right' ? 'left' : 'right'
          if (o.hinge) say(`door ${id}: handle set opposite the hinge (${handleSide})`)
          opening = DoorNode.parse({
            ...common,
            type: 'door',
            frameThickness: NEW_DOOR_FRAME_THICKNESS,
            position: [x, o.sill + height / 2, 0],
            ...(type && isDoorType(type) ? doorTypeFields(type) : {}),
            ...(style && isDoorStyle(style) ? doorStyleLook(style) : {}),
            ...(leaves ? { leafCount: leaves } : {}),
            sidelightLeft: o.sidelightLeft,
            sidelightRight: o.sidelightRight,
            transomHeight: o.transomHeight,
            slidingStyle: o.slidingStyle,
            ...(o.slideDirection ? { slideDirection: o.slideDirection } : {}),
            operator: o.operator,
            operatorHeight: o.operatorHeight,
            mounting: o.mounting,
            mountingOverlap: o.mountingOverlap,
            mountingOffset: o.mountingOffset,
            floorGuide: o.floorGuide,
            hingesSide,
            handleSide,
            handleStyle: o.handleStyle,
            ...(o.swing ? { swingDirection: o.swing === 'back' ? 'outward' : 'inward' } : {}),
          })
          report.doors++
        } else {
          const type = o.type
          if (type && !isWindowType(type))
            defect(id, 'type_mismatch', `${type} is a door type; the window is written fixed.`)
          const windowType = type && isWindowType(type) ? type : undefined
          if (!windowType && !compiled) untypedWindows++
          const style = o.style && !compiled ? o.style : undefined
          if (style && !isWindowStyle(style))
            defect(
              id,
              'style_mismatch',
              `${style} is a door style; the window keeps a single pane.`,
            )
          const takesStyle = windowTakesStyle(windowType ?? 'fixed')
          if (style && isWindowStyle(style) && !takesStyle)
            say(`window ${id}: style ${style} dropped, a ${windowType} window draws its own sashes`)
          opening = WindowNode.parse({
            ...common,
            type: 'window',
            hingesSide: o.hingesSide ?? (o.hinge === 'end' ? 'right' : 'left'),
            sashGrid:
              !windowTakesStyle(windowType ?? 'fixed') && (o.columns || o.rows) ? true : o.sashGrid,
            windowHandle: o.windowHandle,
            sillInterior: o.sillInterior,
            shutters: o.shutters,
            shutterWidth: o.shutterWidth,
            tiltTurnMode: o.tiltTurnMode,
            sillOverhang: o.sillOverhang,
            sillInteriorDepth: o.sillInteriorDepth,
            sillInteriorThickness: o.sillInteriorThickness,
            sillInteriorOverhang: o.sillInteriorOverhang,
            shutterOpen: o.shutterOpen,
            shutterSides: o.shutterSides,
            rollerShutter: o.rollerShutter,
            rollerShutterBoxHeight: o.rollerShutterBoxHeight,
            rollerShutterOpen: o.rollerShutterOpen,
            frameThickness: NEW_WINDOW_FRAME_THICKNESS,
            position: [x, o.sill + height / 2, 0],
            ...(windowType ? windowTypeFields(windowType) : {}),
            ...(o.openingDirection === undefined ? {} : { openingDirection: o.openingDirection }),
            ...(style && isWindowStyle(style) && takesStyle ? getWindowStyleOverrides(style) : {}),
            ...(o.columns
              ? { columnRatios: Array.from({ length: o.columns }, () => 1 / o.columns!) }
              : {}),
            ...(o.rows ? { rowRatios: Array.from({ length: o.rows }, () => 1 / o.rows!) } : {}),
          })
          report.windows++
        }
        const panel = kind === 'door' ? finishRef(o.color, id) : undefined
        const frame = finishRef(o.frameColor ?? o.color, id)
        if (panel || frame)
          opening = {
            ...opening,
            slots: {
              ...('slots' in opening ? opening.slots : {}),
              ...(panel ? { panel } : {}),
              ...(frame ? { frame } : {}),
            },
          } as AnyNode
        draft[opening.id] = opening
        report.ids[id] = opening.id
        node.children.push(opening.id as never)
      })
    }

    // ---------- slabs and columns ----------
    const slabs = level.slabs ?? []
    if (slabs.length > MANY_SLABS)
      warn(
        `level/${index}`,
        'many_slabs',
        `${slabs.length} slabs on "${level.name}": Pascal builds floor plates, caps and ceilings itself; a slab is a terrace, a platform, a balcony.`,
      )
    slabs.forEach((s, i) => {
      const id = `slab/${index}/${i}`
      const label = s.name ? `"${s.name}"` : `slab ${i}`
      const polygon = s.polygon as Vec2[]
      const slabLike = {
        polygon,
        elevation: s.top,
        thickness: s.thickness,
        recessed: false,
        autoFromWalls: false,
        slope: s.slope && s.slope.pitch > 0 ? s.slope : undefined,
      }
      const slabPlane = getSlabSlopePlane(slabLike)
      const slabIsSloped = slabPlane.sloped
      const maxOverlapTop = (wf: Vec2[]): number => {
        if (!slabIsSloped) return s.top
        const overlap = intersection(polygon, wf)
        let maxTop = Number.NEGATIVE_INFINITY
        for (const poly of overlap) {
          for (const [vx, vz] of poly.outer) {
            const top = sampleSlabSlopePlane(slabPlane, vx, vz)
            if (top > maxTop) maxTop = top
          }
        }
        if (Number.isFinite(maxTop)) return maxTop
        for (const [vx, vz] of wf) {
          if (pointInPolygon([vx, vz], polygon, true)) {
            const top = sampleSlabSlopePlane(slabPlane, vx, vz)
            if (top > maxTop) maxTop = top
          }
        }
        for (const [vx, vz] of polygon) {
          if (pointInPolygon([vx, vz], wf, true)) {
            const top = sampleSlabSlopePlane(slabPlane, vx, vz)
            if (top > maxTop) maxTop = top
          }
        }
        for (let i = 0; i < polygon.length; i++) {
          const [ax, az] = polygon[i]!
          const [bx, bz] = polygon[(i + 1) % polygon.length]!
          const edx = bx - ax
          const edz = bz - az
          for (let j = 0; j < wf.length; j++) {
            const [cx, cz] = wf[j]!
            const [dx, dz] = wf[(j + 1) % wf.length]!
            const fdx = dx - cx
            const fdz = dz - cz
            const denom = edx * fdz - edz * fdx
            if (Math.abs(denom) < 1e-12) continue
            const t = ((cx - ax) * fdz - (cz - az) * fdx) / denom
            const u = ((cx - ax) * edz - (cz - az) * edx) / denom
            if (t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
              const top = sampleSlabSlopePlane(slabPlane, ax + edx * t, az + edz * t)
              if (top > maxTop) maxTop = top
            }
          }
        }
        return Number.isFinite(maxTop) ? maxTop : slabPlane.maxTop
      }
      // A slab over a wall's footprint, higher than half the wall at the overlap: a cap, which
      // would lift the wall onto it. Pascal caps its walls itself.
      let lifted:
        | { wall: typeof wallNodes extends Map<unknown, infer V> ? V : never; overlapTop: number }
        | undefined
      for (const w of wallNodes.values()) {
        const wf = wallFootprint({
          ...w,
          thickness: w.spec.thickness,
          curveOffset: w.node.curveOffset,
        })
        if (!polygonsOverlap(polygon, wf)) continue
        const overlapTop = maxOverlapTop(wf)
        if (overlapTop > w.height / 2) {
          lifted = { wall: w, overlapTop }
          break
        }
      }
      if (lifted) {
        defect(
          id,
          'slab_over_wall',
          `${label} overlaps wall ${lifted.wall.spec.id} with its top at ${metres(lifted.overlapTop)}, above half the wall's ${metres(lifted.wall.height)}: it would lift the wall onto it. Pascal builds a wall's cap itself; fold it into the wall.`,
        )
        return
      }
      if (s.thickness < THIN_SLAB)
        warn(
          id,
          'thin_slab',
          `${label} is ${(s.thickness * 1000).toFixed(0)} mm thick: a slab is a terrace, a platform, a balcony; a finish goes on the room's floor.`,
        )
      const finish = finishRef(s.finish, id)
      const node = SlabNode.parse({
        object: 'node',
        type: 'slab',
        id: mint('slab', id),
        parentId: levelNode.id,
        visible: true,
        metadata: { authorScene: { finish: s.finish ?? null } },
        ...(s.name ? { name: s.name } : {}),
        polygon: s.polygon,
        elevation: s.top,
        thickness: s.thickness,
        ...(s.slope && s.slope.pitch > 0 ? { slope: s.slope } : {}),
        ...(finish ? { slots: { surface: finish } } : {}),
      })
      place(node)
      report.ids[id] = node.id
      report.slabs++
      // Railings are fences standing on the slab, so each keeps its height and its own finish.
      ;(s.railing ?? []).forEach((r, k) => {
        const railId = `${id}/railing/${k}`
        let fence: AnyNode = FenceNode.parse({
          object: 'node',
          id: mint('fence', railId),
          parentId: levelNode.id,
          visible: true,
          metadata: { authorScene: { id: railId } },
          name: 'Railing',
          start: r.start,
          end: r.end,
          height: r.height,
          style: 'rail',
          baseStyle: 'floating',
          baseHeight: 0,
          postCap: 'none',
          supportSlabId: node.id,
        })
        const railFinish = finishRef(r.color, railId)
        if (railFinish)
          fence = {
            ...fence,
            slots: Object.fromEntries(
              (nodeSlotDeclarations(fence) ?? []).map((slot) => [slot.slotId, railFinish]),
            ),
          } as AnyNode
        place(fence)
      })
    })
    ;(level.columns ?? []).forEach((c, i) => {
      const id = `column/${index}/${i}`
      let compiled: CompiledGeometryScript | undefined
      if (c.code) {
        compiled = input.compiled[id]
        if (!compiled) {
          defect(id, 'compile_failed', input.compileErrors?.[id] ?? 'The module did not compile.')
          return
        }
        if (compiled.mount !== 'floor') {
          defect(
            id,
            'wrong_mount',
            `A column's module uses mount 'floor', not '${compiled.mount}'.`,
          )
          return
        }
        try {
          requireMeasured(compiled, { label: c.name ?? id, tool: 'author_scene' })
        } catch (error) {
          const e = error as { code?: string; message?: string }
          defect(id, e.code ?? 'unmeasurable_object', e.message ?? String(error))
          return
        }
        if (c.color)
          say(`column ${id}: built by its module, which keeps its own colours; color ignored`)
      }
      const size = compiled && scriptedSize(compiled.manifest)
      let node = ColumnNode.parse({
        object: 'node',
        type: 'column',
        id: mint('column', id),
        parentId: levelNode.id,
        visible: true,
        metadata: { authorScene: { id } },
        ...(c.name ? { name: c.name } : {}),
        position: [c.position[0], 0, c.position[1]],
        rotation: (c.rotation * Math.PI) / 180,
        ...(compiled && size
          ? {
              source: scriptSource(compiled, { category: 'column' }),
              slots: exactSlots(compiled, id),
              width: size[0],
              height: size[1],
              depth: size[2],
            }
          : {
              crossSection: c.shape,
              ...(c.shape === 'round' ? { radius: c.width / 2 } : {}),
              width: c.width,
              depth: c.shape === 'round' ? c.width : (c.depth ?? c.width),
              height: c.height,
              baseHeight: 0,
              capitalHeight: 0,
            }),
      })
      const finish = !compiled && finishRef(c.color, id)
      if (finish)
        node = {
          ...node,
          slots: Object.fromEntries(
            (nodeSlotDeclarations(node) ?? []).map((slot) => [slot.slotId, finish]),
          ),
        }
      place(node)
      report.ids[id] = node.id
      report.columns++
    })

    levelWalls.push({ walls, wallNodes })
  })
  report.levels = levelNodes.length
  if (untypedWindows)
    say(
      `${untypedWindows} window${untypedWindows === 1 ? ' has' : 's have'} no type: written fixed (cannot open); give type`,
    )

  // ---------- which face of each wall looks into a room: read from the plan, as the editor does ----------
  for (const levelNode of levelNodes) {
    const boundaries = Object.values(draft).filter(
      (n): n is BoundaryNode => n.parentId === levelNode.id && isRoomBoundary(n),
    )
    for (const { wallId, ...sides } of detectSpacesForLevel(levelNode.id, boundaries).wallUpdates)
      draft[wallId] = { ...draft[wallId], ...sides } as AnyNode
  }

  // ---------- rooms: Pascal's own derivation, then the payload's names and floors ----------
  const { nodes: withZones, createdZoneIds } = migrateRoomZones(draft)
  const zones = createdZoneIds.map((id) => ZoneNode.parse(withZones[id]))
  for (const zone of zones) {
    draft[zone.id] = zone
    const level = draft[zone.parentId!] as AnyNode & { children: string[] }
    draft[zone.parentId!] = { ...level, children: [...level.children, zone.id] } as AnyNode
    report.rooms++
  }
  const joined = new Map<string, AuthorSceneRoom[]>()
  const roomIds = new Map<AuthorSceneRoom, string>()
  payload.levels.forEach((level, index) => {
    const levelNode = levelNodes[index]!
    for (const [i, room] of level.rooms.entries()) {
      const id = `room/${index}/${i}`
      roomIds.set(room, id)
      const zone = zones.find(
        (z) => z.parentId === levelNode.id && pointInPolygon(room.seed as Vec2, z.polygon),
      )
      // Several seeds in one enclosure name one open-plan room, in the order given.
      const sharing = zone && joined.get(zone.id)
      if (sharing) {
        sharing.push(room)
        continue
      }
      if (!zone) {
        defect(
          id,
          'room_not_enclosed',
          `No closed room around (${room.seed[0]}, ${room.seed[1]}) "${room.name}": its walls do not meet.`,
        )
        continue
      }
      if (room.floorRegions.length > MANY_REGIONS)
        warn(
          id,
          'many_regions',
          `"${room.name}" has ${room.floorRegions.length} floor regions: regions are fixed polygons that do not follow a resize; use one floor finish.`,
        )
      const finish = finishRef(room.floor, id)
      const regions = room.floorRegions.map((r, k) => ({
        id: `region_${k}`,
        polygon: r.polygon,
        finish: finishRef(r.finish, id) ?? r.finish,
      }))
      draft[zone.id] = ZoneNode.parse({
        ...zone,
        name: room.name,
        spaceRole: 'room',
        ...(finish || regions.length
          ? {
              floor: {
                ...zone.floor,
                ...(finish ? { finish } : {}),
                ...(regions.length ? { regions } : {}),
              },
            }
          : {}),
        metadata: { ...zone.metadata, authorScene: { seed: room.seed } },
      })
      joined.set(zone.id, [room])
      report.ids[id] = zone.id
      report.roomsNamed++
    }
  })
  for (const [zoneId, rooms] of joined) {
    if (rooms.length < 2) continue
    const [first, ...rest] = rooms.map((room) => room.name)
    // "Kitchen" joins as "kitchen"; a name that is not a capitalised word ("WC") stays as given.
    const names = [
      first!,
      ...rest.map((name) => name.replace(/^([A-Z])(?=[a-z])/, (c) => c.toLowerCase())),
    ]
    const name = `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
    draft[zoneId] = { ...draft[zoneId], name } as AnyNode
    report.roomsNamed += rest.length
    const floors = rooms
      .slice(1)
      .filter((room) => room.floor || room.floorCode || room.floorRegions.length)
    say(
      `${rooms.map((room) => `"${room.name}"`).join(', ')} are one enclosure, no wall between them: one open-plan room, "${name}"${floors.length ? `, with the floor of "${first}"` : ''}`,
    )
  }

  // ---------- units: one per distinct name, under the building, holding the rooms that name it ----------
  const units = new Map<string, { kind: UnitNode['kind']; color?: string; zones: string[] }>()
  for (const unit of payload.units) {
    const color = unit.color && HEX.test(unit.color) ? unit.color : undefined
    if (unit.color && !color)
      defect(`unit/${unit.name}`, 'invalid_color', `"${unit.color}" is not a #rrggbb colour.`)
    units.set(unit.name, { kind: unit.kind, color, zones: [] })
  }
  for (const [zoneId, rooms] of joined) {
    const names = [...new Set(rooms.flatMap((room) => (room.unit ? [room.unit] : [])))]
    // One enclosure is one room, so it is in one unit: seeds naming two want a wall between them.
    if (names.length > 1) {
      defect(
        roomIds.get(rooms[0]!)!,
        'unit_split_room',
        `${rooms.map((room) => `"${room.name}"`).join(', ')} are one open-plan room but name different units (${names.join(', ')}): the room is in none. Put a wall between them, or one unit on all of them.`,
      )
      continue
    }
    if (!names[0]) continue
    const entry = units.get(names[0]) ?? { kind: 'apartment' as const, zones: [] }
    entry.zones.push(zoneId)
    units.set(names[0], entry)
  }
  for (const [name, { kind, color, zones: members }] of units) {
    const unit = UnitNode.parse({
      id: mint('unit', `unit/${name}`),
      parentId: building.id,
      name,
      kind,
      ...(color ? { color } : {}),
      members,
    })
    draft[unit.id] = unit
    report.ids[`unit/${name}`] = unit.id
    report.units++
    if (!members.length) warn(`unit/${name}`, 'unit_no_rooms', `No room names unit "${name}".`)
  }

  // ---------- floors and ceilings, as the editor derives them on load ----------
  const levelIds = levelNodes.map((l) => l.id as `level_${string}`)
  initializeWallLayout(queryNodes(draft, {}))
  let written: Record<string, AnyNode> = {
    ...reconcileSceneStructure({ nodes: draft, levelIds, mintId: (kind) => mint(kind) }).nodes,
  }
  for (const opening of Object.values(written)) {
    const wall = written[opening.parentId ?? '']
    if (!isNativeDoor(opening) || !isNativeWall(wall) || scaffoldIds.has(opening.id)) continue
    const facing = doorFacing(wall)
    written[opening.id] = {
      ...opening,
      ...facing,
      hostedBy: {
        hostId: wall.id,
        surfaceId: facing.side === 'back' ? 'b' : 'a',
        cutMode: 'through',
      },
      position: doorPositionForFacing(opening, facing.rotation),
    }
  }
  // A room's plate and ceiling are named by its room, whose id follows its walls: a revision keeps
  // an unchanged room's, and a room it adds brings its own with it (never another room's renamed).
  const derivedIds = new Map<string, string>()
  for (const node of Object.values(written)) {
    const zones =
      node.type === 'ceiling' && node.zoneId
        ? [node.zoneId]
        : isNativeSlab(node) && node.plateRole === 'base'
          ? [...(node.zoneIds ?? [])].sort()
          : []
    if (zones.length && !scaffoldIds.has(node.id))
      derivedIds.set(node.id, mint(node.type, `${node.type}/${zones.join('+')}`))
  }
  if (derivedIds.size) {
    let json = JSON.stringify(written)
    for (const [from, to] of derivedIds) json = json.replaceAll(`"${from}"`, `"${to}"`)
    written = JSON.parse(json)
  }

  // ---------- the floor between storeys: each upper plate keeps its top and reaches down to the walls ----------
  for (const [index, { below, wallHeight, storey }] of floorsAbove) {
    const plates = (levelId: string) =>
      Object.values(written).filter(
        (node): node is SlabNode =>
          isNativeSlab(node) && node.parentId === levelId && node.plateRole === 'base',
      )
    // The carrying walls stand on the floor below; their tops, in this level's frame, are its underside.
    const lower = plates(levelNodes[index - 1]!.id)
    const underside = (lower.length ? Math.max(...lower.map((p) => p.elevation)) : 0) + wallHeight
    // Seen from outside, the band continues the cladding under it: the colour most of those walls
    // wear outside paints the plate's edge and sides.
    const outsides = (payload.levels[index - 1]!.walls ?? []).flatMap((w) =>
      w.colorOutside ? [w.colorOutside] : [],
    )
    const cladding = mostCommon(outsides)
    const bandRef = cladding && finishRef(cladding, `level/${index}/floor`)
    const depths = new Set<number>()
    for (const plate of plates(levelNodes[index]!.id)) {
      const thickness = roundFloorElevation(plate.elevation - (underside - storey))
      written[plate.id] = {
        ...plate,
        thickness,
        ...(bandRef ? { slots: { ...plate.slots, edge: bandRef, side: bandRef } } : {}),
      }
      depths.add(thickness)
    }
    if (depths.size)
      say(
        `"${payload.levels[index]!.name}" stands on a ${[...depths].map(metres).join(', ')} floor over the ${metres(wallHeight)} walls of "${below}": its plate reaches down to their tops`,
      )
  }

  /**
   * The room a plan point of a level is in, its ceiling, and the height in that level's frame that
   * ceiling hangs things from. Under an opening in the ceiling (a void, a stairwell) it is the
   * ceiling above, the room's double height.
   */
  const ceilingAt = (
    index: number,
    x: number,
    z: number,
  ): { room: ZoneNode; ceiling: CeilingNode; height: number } | undefined => {
    const levelId = levelNodes[index]!.id
    const room = Object.values(written).find(
      (node): node is ZoneNode =>
        node.type === 'zone' &&
        node.spaceRole === 'room' &&
        node.parentId === levelId &&
        pointInPolygon([x, z], node.polygon) &&
        !node.holes.some((hole) => pointInPolygon([x, z], hole)),
    )
    const ceiling =
      room &&
      Object.values(written).find(
        (node): node is CeilingNode =>
          node.type === 'ceiling' && node.zoneId === room.id && node.parentId === levelId,
      )
    if (!room || !ceiling) return undefined
    if (levelNodes[index + 1] && ceiling.holes.some((hole) => pointInPolygon([x, z], hole))) {
      const above = ceilingAt(index + 1, x, z)
      const climb = payload.levels[index + 1]!.elevation - payload.levels[index]!.elevation
      if (above) return { ...above, height: above.height + climb }
    }
    return { room, ceiling, height: resolveCeilingHeight(ceiling, written) - CEILING_DRAW_OFFSET }
  }

  // ---------- stairs, as create_stair builds them: up to the next level, opening its floor ----------
  let stairsWritten = false
  payload.levels.forEach((level, index) => {
    const levelNode = levelNodes[index]!
    const upper = levelNodes[index + 1]
    ;(level.stairs ?? []).forEach((stair, i) => {
      const id = `stair/${index}/${i}`
      if (!upper) {
        defect(
          id,
          'no_level_above',
          `A stair on "${level.name}", the top level, has nothing to rise to: give the level it reaches after this one in levels.`,
        )
        return
      }
      try {
        const outcome = createStair(
          written,
          {
            x: stair.start[0]!,
            z: stair.start[1]!,
            rotation: stair.rotation,
            layout: stair.layout,
            width: stair.width,
            ...(stair.turn ? { turn: stair.turn } : {}),
            ...(stair.length === undefined ? {} : { length: stair.length }),
            ...(stair.steps === undefined ? {} : { steps: stair.steps }),
            ...(stair.lowerSteps === undefined ? {} : { lowerSteps: stair.lowerSteps }),
            ...(stair.railing ? { railingMode: stair.railing } : {}),
            ...(stair.railingStyle ? { railingStyle: stair.railingStyle } : {}),
            ...(stair.name ? { name: stair.name } : {}),
            levelId: levelNode.id,
            toLevelId: upper.id,
          },
          { ...context, activeLevelId: levelNode.id },
        )
        const result = outcome.result as { slabHoleCut: boolean; message: string }
        // create_stair mints fresh ids; the conversion's own keep the stair across revisions.
        let json = JSON.stringify(outcome.changes)
        ;(outcome.changes?.create ?? []).forEach(({ node }, k) => {
          const kind = node.id.slice(0, node.id.indexOf('_'))
          json = json.replaceAll(node.id, mint(kind, k ? `${id}/${k}` : id))
        })
        const changes = JSON.parse(json) as SceneChanges
        const [made, ...rest] = changes.create!
        changes.create = [
          {
            ...made!,
            node: {
              ...made!.node,
              metadata: { ...made!.node.metadata, authorScene: { id } },
            } as AnyNode,
          },
          ...rest,
        ]
        written = applySceneChanges(written, changes)
        const finishes = [
          ['body', stair.color],
          ['treads', stair.treads ?? stair.color],
          ['railing', stair.railingColor],
        ] as const
        for (const [role, color] of finishes) {
          const finish = finishRef(color, id)
          if (!finish) continue
          if (
            !nodeSlotDeclarations(written[made!.node.id]!)?.some((slot) => slot.slotId === role)
          ) {
            say(
              `${id}: it has no ${role}, its ${role === 'railing' ? 'railingColor' : 'color'} ignored`,
            )
            continue
          }
          try {
            const { changes } = paint(
              written,
              { targets: [made!.node.id], material: finish, role },
              paintContext(levelNode.id),
            )
            written = applySceneChanges(written, changes!)
          } catch (error) {
            defect(id, 'paint_refused', (error as Error).message)
          }
        }
        report.ids[id] = made!.node.id
        report.stairs++
        stairsWritten = true
        if (result.slabHoleCut) say(`${id}: ${result.message}`)
        else warn(id, 'no_floor_opening', result.message)
      } catch (error) {
        const e = error as { code?: string; message?: string }
        defect(id, e.code ?? 'stair_refused', e.message ?? String(error))
      }
    })
  })
  /** The plan footprints of a level's walls as written, each grown by `grow` on both faces. */
  const wallFootprints = (levelId: string, grow = 0) => {
    const walls = Object.values(written).flatMap((node) =>
      isNativeWall(node) && node.parentId === levelId
        ? [grow ? { ...node, thickness: getWallThickness(node) + 2 * grow } : node]
        : [],
    )
    const miters = calculateWallMiters(walls)
    return walls.map((wall) => getWallPlanFootprint(wall, miters).map(({ x, y }): Vec2 => [x, y]))
  }

  // ---------- voids: openings in a level's floor, the room below rising through them ----------
  const voidCuts = new Map<number, MultiPolygon>()
  const voidsCut: {
    id: string
    index: number
    cut: MultiPolygon
    railing: { height: number; color?: string } | null
  }[] = []
  payload.levels.forEach((level, index) => {
    const levelNode = levelNodes[index]!
    ;(level.voids ?? []).forEach((v, i) => {
      const id = `void/${index}/${i}`
      const label = v.name ? `"${v.name}"` : `void ${i}`
      if (index === 0) {
        defect(
          id,
          'no_level_below',
          `${label} is in the floor of "${level.name}", the first level, with nothing under it to open onto: give it in the floor of the level above the room that rises through it.`,
        )
        return
      }
      // The cut stops at the faces of the walls standing on this floor, as the floor carries them,
      // and at the floor's own edge (a void drawn past a curved outside wall).
      const floor = union(
        Object.values(written).flatMap((node) =>
          isNativeSlab(node) && node.parentId === levelNode.id && node.plateRole === 'base'
            ? [node.polygon]
            : [],
        ),
      )
      const cut = intersection(
        difference(v.polygon as Vec2[], union(wallFootprints(levelNode.id))),
        floor,
      ).filter((part) => area([part]) > 1e-4)
      const opened = area(cut)
      if (opened < 1e-4) {
        defect(
          id,
          'no_floor',
          `No floor of "${level.name}" lies under ${label} clear of its walls: there is nothing to open.`,
        )
        return
      }
      if (cut.some((part) => part.holes.length))
        warn(
          id,
          'wall_in_void',
          `A wall of "${level.name}" stands inside ${label}, over the opening around it: end the void at the wall, or move the wall.`,
        )
      let cutsCeiling = false
      cut.forEach((part, k) => {
        const plan = cutFloorOpening(written, {
          levelId: levelNode.id,
          polygon: part.outer,
          drawnOn: 'floor',
          mintId: () => mint('floor-opening', k ? `${id}/${k}` : id) as FloorOpeningNode['id'],
        })
        for (const change of plan.changes) {
          if (change.op === 'create') {
            const opening = change.node as FloorOpeningNode
            cutsCeiling ||= opening.cutsAdjacent
            written[opening.id] = {
              ...opening,
              name: v.name ?? 'Void',
              metadata: { ...opening.metadata, authorScene: { id } },
            }
            if (!k) report.ids[id] = opening.id
          } else if (change.op === 'update')
            written[change.id] = { ...written[change.id], ...change.data } as AnyNode
        }
      })
      report.voids++
      say(
        `${id}: the floor of "${level.name}" opened over ${opened.toFixed(1)} m², ${cutsCeiling ? `and the ceiling of "${payload.levels[index - 1]!.name}" under it` : `with no ceiling of "${payload.levels[index - 1]!.name}" under it`}`,
      )
      voidCuts.set(index, union([...(voidCuts.get(index) ?? []), ...cut]))
      voidsCut.push({
        id,
        index,
        cut,
        railing: v.railing === null ? null : (v.railing ?? { height: 1.1 }),
      })
    })
  })

  // The openings the stairs and voids own cut the floor plates and ceilings they pass, as on load.
  if (stairsWritten || report.voids)
    written = {
      ...reconcileSceneStructure({ nodes: written, levelIds, mintId: (kind) => mint(kind) }).nodes,
    }

  // ---------- each void's railing: along its open edges, on the floor, as the slab railing looks ----------
  for (const { id, index, cut, railing } of voidsCut) {
    const levelNode = levelNodes[index]!
    // Inside the double height the floor's edge round the void continues the walls it rises
    // between: it wears their inside paint, where the facade's edge keeps the cladding.
    const insides = (payload.levels[index - 1]!.walls ?? []).flatMap((w) =>
      w.colorInside ? [w.colorInside] : [],
    )
    const edge = finishRef(mostCommon(insides), id)
    if (edge)
      for (const zone of Object.values(written))
        if (
          zone.type === 'zone' &&
          zone.parentId === levelNode.id &&
          zone.spaceRole === 'room' &&
          area(intersection(cut, zone.polygon)) > 1e-4
        )
          written[zone.id] = { ...zone, floorEdgeFinish: edge }
    if (!railing) continue
    // A run stops at a wall standing on the edge and where a stair arrives.
    const arrivals = Object.values(written).flatMap((node) =>
      isNativeStair(node) && node.toLevelId === levelNode.id
        ? [stairArrivalOpening(node as StairNode, written)]
        : [],
    )
    const cover = union([
      ...wallFootprints(levelNode.id, 0.005),
      ...arrivals.filter((ring) => ring.length >= 3),
    ])
    const runs = exposedIntervals(cut, [], cover).filter(
      ({ start, end }) => dist(start, end) >= 0.1,
    )
    const plate = Object.values(written)
      .filter(
        (node): node is SlabNode =>
          isNativeSlab(node) && node.parentId === levelNode.id && node.plateRole === 'base',
      )
      .map((node) => ({ node, shared: area(intersection(cut, node.polygon)) }))
      .sort((a, b) => b.shared - a.shared)[0]?.node
    const fences = runs.map((run, k) =>
      FenceNode.parse({
        object: 'node',
        id: mint('fence', `${id}/railing/${k}`),
        parentId: levelNode.id,
        visible: true,
        metadata: { authorScene: { id } },
        name: 'Railing',
        start: run.start,
        end: run.end,
        height: railing.height,
        style: 'rail',
        baseStyle: 'floating',
        baseHeight: 0,
        postCap: 'none',
        ...(plate ? { supportSlabId: plate.id } : {}),
      }),
    )
    if (!fences.length) continue
    const level = written[levelNode.id] as AnyNode & { children: string[] }
    written[level.id] = {
      ...level,
      children: [...level.children, ...fences.map((f) => f.id)],
    } as AnyNode
    for (const fence of fences) written[fence.id] = fence
    const finish = finishRef(railing.color, id)
    if (finish)
      try {
        const { changes } = paint(
          written,
          { targets: fences.map((fence) => fence.id), material: finish },
          paintContext(levelNode.id),
        )
        for (const u of changes?.update ?? [])
          written[u.id] = { ...written[u.id], ...u.data } as AnyNode
      } catch (error) {
        defect(id, 'paint_refused', (error as Error).message)
      }
    say(
      `${id}: a ${metres(railing.height)} railing along ${metres(runs.reduce((sum, run) => sum + dist(run.start, run.end), 0))} of its edges`,
    )
  }

  // ---------- items, on their floors and ceilings, then each wall's paint ----------
  payload.levels.forEach((level, index) => {
    const levelNode = levelNodes[index]!
    const { walls, wallNodes } = levelWalls[index]!
    // ---------- items, hosts first ----------
    const pending = [...(level.items ?? [])]
    let progress = true
    while (pending.length && progress) {
      progress = false
      for (const item of [...pending]) {
        const hostItemId = item.host ? itemNodeIds.get(item.host) : undefined
        const hostWall = item.host && !hostItemId ? wallNodes.get(item.host) : undefined
        if (item.host && !hostItemId && !hostWall) continue
        pending.splice(pending.indexOf(item), 1)
        progress = true
        const compiled = input.compiled[item.id]
        if (!compiled) {
          defect(
            item.id,
            'compile_failed',
            input.compileErrors?.[item.id] ?? 'The module did not compile.',
          )
          continue
        }
        if (/^(stairs?|staircases?)$/i.test(item.category))
          warn(
            item.id,
            'use_stairs',
            `"${item.name}" is a stair written as an item: give it as its level's stairs, so it rises with the storey and opens the floor above.`,
          )
        const world: Vec3 = [item.position[0]!, item.position[1]!, item.position[2]!]
        const yaw = (item.rotation * Math.PI) / 180
        let placed: {
          compiled: CompiledGeometryScript
          parentId: string
          position: Vec3
          rotation: number
          side?: 'front' | 'back'
          wallT?: number
          frame: Frame
        }
        if (hostWall && isCurvedWall(hostWall.node)) {
          defect(
            item.id,
            'curved_host',
            `Wall ${item.host} is curved: nothing hangs on a curved wall, as in the editor. Hang "${item.name}" on a straight wall, or stand it on the floor.`,
          )
          continue
        }
        if (hostWall) {
          // On the wall as place_items puts a wall-side item there: along it from its start, the
          // payload's height for its bottom, on the face nearest the point, facing the room.
          const [width, height] = scriptedSize(compiled.manifest)
          const wallHeight = hostWall.height
          if (height > wallHeight) {
            defect(
              item.id,
              'item_too_tall',
              `"${item.name}" is ${metres(height)} tall; wall ${item.host} is ${metres(wallHeight)}.`,
            )
            continue
          }
          const length = dist(hostWall.start, hostWall.end)
          const along = projectWorldPointToWallLocalX(hostWall, world)
          const x = Math.max(width / 2, Math.min(length - width / 2, along))
          const y = Math.max(0, Math.min(wallHeight - height, world[1]))
          const [dx, dz] = [
            hostWall.end[0] - hostWall.start[0],
            hostWall.end[1] - hostWall.start[1],
          ]
          // The wall's left (its local +z) is its front.
          const localZ =
            (-dz * (world[0] - hostWall.start[0]) + dx * (world[2] - hostWall.start[1])) / length
          const left = localZ >= 0
          const faceZ = getWallLocalFaceZ(hostWall.node, left ? 'a' : 'b')
          const offset = (localZ - faceZ) * (left ? 1 : -1)
          const z = faceZ + (left ? 1 : -1) * Math.max(0, offset)
          if (offset < -1e-9)
            say(`${item.id}: point inside wall ${item.host}, moved to its nearest face`)
          if (item.rotation)
            say(`${item.id}: rotation ignored on wall ${item.host}, it faces the room`)
          const [ux, uz] = [dx / length, dz / length]
          placed = {
            compiled: { ...compiled, mount: 'wall-side' },
            parentId: hostWall.node.id,
            position: [x, y, z],
            rotation: left ? 0 : 180,
            side: left ? 'front' : 'back',
            wallT: x / length,
            frame: {
              position: [
                hostWall.start[0] + ux * x - uz * z,
                y,
                hostWall.start[1] + uz * x + ux * z,
              ],
              yaw: -Math.atan2(dz, dx) + (left ? 0 : Math.PI),
            },
          }
        } else if (compiled.mount === 'ceiling' && !item.host) {
          // From the ceiling of the room its plan point is in, its top on that ceiling.
          const over = ceilingAt(index, world[0], world[2])
          if (!over) {
            defect(
              item.id,
              'no_ceiling',
              `"${item.name}" hangs from a ceiling, and no room on "${level.name}" contains (${world[0]}, ${world[2]}): move it into a room, or build it with mount 'floor'.`,
            )
            continue
          }
          say(`${item.id}: hung from the ceiling of ${over.room.name}, ${metres(over.height)} up`)
          placed = {
            compiled,
            parentId: over.ceiling.id,
            position: [world[0], 0, world[2]],
            rotation: item.rotation,
            frame: { position: [world[0], over.height, world[2]], yaw },
          }
        } else {
          const host = hostItemId ? itemFrames.get(item.host!) : undefined
          const opening = voidCuts.get(index)
          if (!host && opening && containsPoint(opening, [world[0], world[2]]))
            warn(
              item.id,
              'over_void',
              `"${item.name}" stands at (${world[0]}, ${world[2]}), over a void in the floor of "${level.name}": nothing is under it. Move it onto the floor.`,
            )
          placed = {
            compiled,
            parentId: hostItemId ?? levelNode.id,
            position: host ? toLocal(host, world) : world,
            rotation: host ? item.rotation - (host.yaw * 180) / Math.PI : item.rotation,
            frame: { position: world, yaw },
          }
        }
        try {
          const outcome = addObject(
            written,
            {
              compiled: { ...placed.compiled, nodeId: mint('item', item.id) },
              name: item.name,
              category: item.category,
              reason: `author_scene: ${item.name}`,
              position: placed.position,
              rotation: placed.rotation,
              parentId: placed.parentId,
              ...(placed.side ? { side: placed.side } : {}),
            },
            { ...context, activeLevelId: levelNode.id },
          )
          for (const { node, parentId } of outcome.changes?.create ?? []) {
            written[node.id] = {
              ...node,
              slots: exactSlots(compiled, item.id),
              ...(placed.wallT === undefined ? {} : { wallT: placed.wallT }),
            } as AnyNode
            const parent = written[parentId ?? levelNode.id] as AnyNode & { children?: string[] }
            written[parent.id] = {
              ...parent,
              children: [...(parent.children ?? []), node.id],
            } as AnyNode
            itemNodeIds.set(item.id, node.id)
            itemFrames.set(item.id, placed.frame)
            report.ids[item.id] = node.id
            report.items++
          }
        } catch (error) {
          const e = error as { code?: string; message?: string }
          defect(item.id, e.code ?? 'item_refused', e.message ?? String(error))
        }
      }
    }
    for (const item of pending)
      defect(item.id, 'host_missing', `Its host ${item.host} was not placed.`)

    // ---------- wall paint, through the editor's paint: both faces, or each its own ----------
    const inside: Record<'left' | 'right' | 'both' | 'neither', string[]> = {
      left: [],
      right: [],
      both: [],
      neither: [],
    }
    for (const w of walls) {
      const node = wallNodes.get(w.spec.id)?.node
      if (!node) continue
      const coats: { role?: string; material: string }[] = []
      if (w.spec.curtain) {
        // Glass and mullions: no face to paint; its frame takes the colour.
        const ignored = (
          ['color', 'colorInside', 'colorOutside', 'colorLeft', 'colorRight'] as const
        ).filter((field) => w.spec[field])
        if (ignored.length)
          say(
            `wall ${w.spec.id}: a curtain wall has no faces to paint, its ${ignored.join(', ')} ignored; curtain.frameColor colours its frame`,
          )
        const frame = finishRef(w.spec.curtain.frameColor, w.spec.id)
        if (frame) coats.push({ role: 'curtain-frame', material: frame })
      }
      const { colorInside, colorOutside } = w.spec.curtain ? {} : w.spec
      // A face is inside when a room of this level stands on it, known once the rooms are derived.
      const cover = colorInside || colorOutside ? roomFaceCover(written, node.id) : undefined
      const meant = (face: WallFace) =>
        cover && (cover[face] === 'none' ? colorOutside : colorInside)
      if (cover) {
        const faces = (['a', 'b'] as const).filter((face) => cover[face] !== 'none')
        inside[
          faces.length === 2
            ? 'both'
            : faces.length === 0
              ? 'neither'
              : faces[0] === 'a'
                ? 'left'
                : 'right'
        ].push(w.spec.id)
      }
      const faces: Partial<Record<WallFace, string>> = w.spec.curtain
        ? {}
        : {
            a: w.spec.colorLeft ?? meant('a') ?? w.spec.color,
            b: w.spec.colorRight ?? meant('b') ?? w.spec.color,
          }
      if (faces.a && faces.a === faces.b) {
        const ref = finishRef(faces.a, w.spec.id)
        if (ref) coats.push({ material: ref })
      } else
        for (const face of ['a', 'b'] as const) {
          const ref = finishRef(faces[face], w.spec.id)
          if (ref) coats.push({ role: face, material: ref })
        }
      for (const coat of coats) {
        try {
          const { changes } = paint(
            written,
            { targets: [node.id], ...coat },
            paintContext(levelNode.id),
          )
          for (const u of changes?.update ?? [])
            written[u.id] = { ...written[u.id], ...u.data } as AnyNode
        } catch (error) {
          defect(w.spec.id, 'paint_refused', (error as Error).message)
        }
      }
    }
    const resolved = [
      inside.left.length && `the left face of ${inside.left.join(', ')}`,
      inside.right.length && `the right face of ${inside.right.join(', ')}`,
      inside.both.length && `both faces of ${inside.both.join(', ')}`,
      inside.neither.length && `neither face of ${inside.neither.join(', ')}`,
    ].filter(Boolean)
    if (resolved.length)
      say(
        `colorInside / colorOutside on "${level.name}", left and right as seen from each wall's start to its end: inside is ${resolved.join('; ')}`,
      )
  })

  // ---------- skirting, native on each wall, along the faces its rooms stand on ----------
  for (const { id, nodeId, levelId, skirting } of skirtings) {
    const finish = finishRef(skirting.color, id)
    try {
      const { changes } = setWallSkirting(
        written,
        {
          wallIds: [nodeId],
          height: skirting.height,
          depth: skirting.depth,
          ...(finish ? { finish } : {}),
        },
        paintContext(levelId),
      )
      for (const u of changes?.update ?? [])
        written[u.id] = { ...written[u.id], ...u.data } as AnyNode
    } catch (error) {
      const e = error as { code?: string; message?: string }
      defect(
        id,
        'skirting_refused',
        e.code === 'side_unknown'
          ? `No room stands on either face of wall ${id}: its skirting was not written.`
          : `Wall ${id}: ${e.message ?? String(error)}`,
      )
    }
  }

  // ---------- face modules: which faces they build on is known now; the host compiles them ----------
  const faces = resolveFaceScripts(payload, report.ids, written)
  report.defects.push(...faces.defects)
  report.warnings.push(...faces.warnings)

  // Ceilings exist only after structure reconciliation; lights can now use their room's host.
  payload.levels.forEach((level, index) => {
    const levelNode = levelNodes[index]!
    const entries: { id: string; light: (typeof level.lights)[number]; room?: string }[] =
      level.lights.map((light, i) => ({ id: `light/${index}/${i}`, light }))
    // A named room with no light of its own (none whose plan point is in it, given or built into
    // an item) gets a plain ceiling light at its seed.
    const lit: Vec2[] = [
      ...level.lights.map((light): Vec2 => [light.position[0]!, light.position[2]!]),
      ...(level.items ?? []).flatMap((item): Vec2[] => {
        const frame = itemFrames.get(item.id)
        return frame && input.compiled[item.id]?.manifest.lights?.length
          ? [[frame.position[0], frame.position[2]]]
          : []
      }),
    ]
    const seen = new Set<string>()
    level.rooms.forEach((room, i) => {
      const zone = written[report.ids[`room/${index}/${i}`] ?? ''] as ZoneNode | undefined
      if (!zone || seen.has(zone.id)) return
      seen.add(zone.id)
      const inside = (p: Vec2) =>
        pointInPolygon(p, zone.polygon) && !zone.holes.some((hole) => pointInPolygon(p, hole))
      if (lit.some(inside)) return
      const over = ceilingAt(index, room.seed[0]!, room.seed[1]!)
      if (!over) return
      entries.push({
        id: roomLightId(index, i),
        light: {
          position: [room.seed[0]!, over.height - 0.1, room.seed[1]!],
          color: '#ffffff',
          intensity: 1,
        },
        room: zone.name ?? room.name,
      })
    })
    for (const { id, light, room: unlit } of entries) {
      const at: Vec3 = [light.position[0]!, light.position[1]!, light.position[2]!]
      let hostId = light.fixture ? itemNodeIds.get(light.fixture) : undefined
      let hostFrame = light.fixture ? itemFrames.get(light.fixture) : undefined
      const over = light.fixture ? undefined : ceilingAt(index, at[0], at[2])
      if (over) {
        const { room, ceiling } = over
        const compiled = input.compiled[id]
        if (!compiled) {
          defect(
            id,
            'compile_failed',
            input.compileErrors?.[id] ?? 'The ceiling point module did not compile.',
          )
          continue
        }
        try {
          const outcome = addObject(
            written,
            {
              compiled: { ...compiled, nodeId: mint('item', id) },
              name: `Ceiling point in ${room.name}`,
              category: 'light',
              reason: 'author_scene: ceiling point for a light without a fixture',
              parentId: ceiling.id,
              position: [at[0], 0, at[2]],
              rotation: 0,
            },
            { ...context, activeLevelId: levelNode.id },
          )
          const node = outcome.changes!.create![0]!.node
          written[node.id] = { ...node, slots: exactSlots(compiled, id) } as AnyNode
          written[ceiling.id] = { ...ceiling, children: [...ceiling.children, node.id as never] }
          hostId = node.id
          hostFrame = {
            position: [at[0], over.height, at[2]],
            yaw: 0,
          }
          report.ids[id] = node.id
          report.items++
          say(
            unlit
              ? `${unlit} had no light: a ceiling light at its centre`
              : `light at [${at.join(', ')}] has no fixture: a ceiling point in ${room.name}`,
          )
        } catch (error) {
          const e = error as { code?: string; message?: string }
          defect(id, e.code ?? 'item_refused', e.message ?? String(error))
          continue
        }
      }
      if (!hostId) {
        let best: { key: string; d: number } | null = null
        for (const item of level.items ?? []) {
          const frame = itemFrames.get(item.id)
          if (!frame) continue
          const d = Math.hypot(frame.position[0] - at[0], frame.position[2] - at[2])
          if (!best || d < best.d) best = { key: item.id, d }
        }
        if (!best) {
          defect(
            id,
            'light_unhosted',
            'No item on this level to hold the light; Pascal keeps lights inside objects.',
          )
          continue
        }
        hostId = itemNodeIds.get(best.key)!
        hostFrame = itemFrames.get(best.key)!
        say(
          `light at [${at.join(', ')}] has no fixture: ${!light.fixture ? 'no room contains its point; ' : ''}hosted on the nearest item ${best.key} (${best.d.toFixed(2)} m away); moving that item moves the light`,
        )
      }
      const hostNode = written[hostId] as AnyNode & {
        asset: { interactive?: { controls: unknown[]; effects: unknown[] } }
      }
      const interactive = hostNode.asset.interactive ?? { controls: [], effects: [] }
      const controls = interactive.controls.some((c) => (c as { kind?: string }).kind === 'toggle')
        ? interactive.controls
        : [...interactive.controls, { kind: 'toggle', label: 'Lights', default: true }]
      const effects = [
        ...interactive.effects,
        {
          kind: 'light',
          color: light.color,
          intensityRange: [0, light.intensity],
          offset: toLocal(hostFrame!, at),
          spot: lightSpot(light, at, hostFrame!),
          shadows: light.shadows,
          glow: light.glow,
        },
      ]
      written[hostNode.id] = {
        ...hostNode,
        asset: { ...hostNode.asset, interactive: { controls, effects } },
      } as unknown as AnyNode
      report.lights++
    }
  })

  // ---------- the roof: on the building's roof level above the top storey, as create_roof puts it ----------
  const roof = payload.roof
  if (roof && (roof.segments.length || roof.items?.length)) {
    const top = levelNodes.at(-1)!
    const segments = roof.segments.map((spec, i) => {
      const segment = RoofSegmentNode.parse({
        roofType: spec.roofType,
        width: spec.width,
        depth: spec.depth,
        wallHeight: 0,
        rotation: (spec.rotation * Math.PI) / 180,
        position: [spec.center[0], 0, spec.center[1]],
        ...(spec.pitch !== undefined && { pitch: spec.pitch }),
        ...(spec.gableOverhang !== undefined && { gableOverhang: spec.gableOverhang }),
      })
      // The overhang is asked in plan; the segment stores it along its slope (a barrel's, at its ends).
      const overhang =
        spec.roofType === 'barrel'
          ? spec.overhang
          : spec.overhang / getSegmentSlopeFrame(segment).cosTheta
      return { ...segment, id: mint('rseg', `roof/segment/${i}`), overhang }
    })
    const peak = Math.max(0, ...segments.map((segment) => getActiveRoofHeight(segment)))
    // Nothing stands above the payload's top level in its candidate: the plan is a roof level.
    const plan = planRoofLevel(written, top.id, peak)
    const created = plan.kind === 'roof' ? plan.create : null
    const levelId = created ? mint('level', 'level/roof') : plan.levelId
    if (created)
      written = applySceneChanges(written, {
        create: [{ node: { ...created, id: levelId } as AnyNode, parentId: building!.id }],
      })
    report.ids['level/roof'] = levelId
    // A roof measured from the top storey's floor stands this much lower on the roof level.
    const offset = plan.storeyOffset
    let rises = peak
    if (segments.length) {
      const cx = segments.reduce((sum, s) => sum + s.position[0], 0) / segments.length
      const cz = segments.reduce((sum, s) => sum + s.position[2], 0) / segments.length
      const node = RoofNode.parse({
        id: mint('roof', 'roof'),
        name: roof.name ?? 'Roof',
        parentId: levelId,
        position: [cx, 0, cz],
        rotation: 0,
        support: { kind: 'walls' },
        children: segments.map((segment) => segment.id),
        metadata: { authorScene: { id: 'roof' } },
      })
      written = applySceneChanges(written, {
        create: [
          { node, parentId: levelId },
          ...segments.map((segment) => ({
            node: RoofSegmentNode.parse({
              ...segment,
              parentId: node.id,
              containedIn: levelId,
              position: [segment.position[0] - cx, 0, segment.position[2] - cz],
            }),
            parentId: node.id,
          })),
        ],
      })
      const elevation = resolveRoofElevation(written[node.id] as RoofNode, written)
      written[node.id] = { ...node, position: [cx, elevation, cz] } as AnyNode
      rises = elevation + peak
      report.ids.roof = node.id
      report.roofSegments = segments.length
      for (const [role, color] of [
        ['top', roof.color],
        ['wall', roof.wallColor],
      ] as const) {
        const finish = finishRef(color, 'roof')
        if (finish)
          try {
            const { changes } = paint(
              written,
              { targets: [node.id], material: finish, role },
              paintContext(levelId),
            )
            for (const u of changes?.update ?? [])
              written[u.id] = { ...written[u.id], ...u.data } as AnyNode
          } catch (error) {
            defect('roof', 'paint_refused', (error as Error).message)
          }
      }
    }
    for (const item of roof.items ?? []) {
      const compiled = input.compiled[item.id]
      if (!compiled) {
        defect(
          item.id,
          'compile_failed',
          input.compileErrors?.[item.id] ?? 'The module did not compile.',
        )
        continue
      }
      try {
        const outcome = addObject(
          written,
          {
            compiled: { ...compiled, nodeId: mint('item', item.id) },
            name: item.name,
            category: item.category,
            reason: `author_scene: ${item.name}`,
            position: [item.position[0]!, item.position[1]! + offset, item.position[2]!],
            rotation: item.rotation,
            parentId: levelId,
            role: 'roof',
          },
          { ...context, activeLevelId: levelId },
        )
        for (const { node } of outcome.changes?.create ?? []) {
          written = applySceneChanges(written, {
            create: [
              {
                node: { ...node, slots: exactSlots(compiled, item.id) } as AnyNode,
                parentId: levelId,
              },
            ],
          })
          report.ids[item.id] = node.id
          report.items++
          rises = Math.max(rises, item.position[1]! + offset + scriptedSize(compiled.manifest)[1])
        }
      } catch (error) {
        const e = error as { code?: string; message?: string }
        defect(item.id, e.code ?? 'item_refused', e.message ?? String(error))
      }
    }
    // A roof level made for it is as tall as the roof rises over it.
    if (created) written[levelId] = { ...written[levelId], height: Math.max(rises, 0.2) } as AnyNode
  }

  if (report.slabs) {
    const authoredSlabs = new Map(
      Object.entries(report.ids)
        .filter(([key]) => key.startsWith('slab/'))
        .map(([key, id]) => [id, key]),
    )
    for (const levelId of levelIds) {
      for (const issue of slabFloorOverlaps(written, levelId)) {
        const key = issue.nodeIds.map((id) => authoredSlabs.get(id)).find(Boolean)
        if (key) warn(key, issue.type, issue.message)
      }
    }
  }

  const nodes = plain(
    Object.fromEntries(Object.entries(written).filter(([id]) => !scaffoldIds.has(id))),
  )
  const candidate: AuthorSceneCandidate = { buildingId: building.id, seed, ids: report.ids, nodes }
  const outcome = {
    result: report,
    candidate,
    buildingId: building.id,
    changes: finishes.created.length ? { materials: finishes.created } : {},
  }
  return input.prepareOnly ? outcome : finalizeAuthorScene(scene, outcome)
}

/** Commit the complete candidate after the host has compiled all of its finishes. */
export function finalizeAuthorScene(
  scene: SceneNodes,
  outcome: AgentOperationOutcome & {
    result: AuthorSceneReport
    candidate: AuthorSceneCandidate
    buildingId: string
  },
) {
  const building = scene[outcome.buildingId]
  if (building?.type !== 'building') refuse('no_building', 'The target building no longer exists.')
  const { candidate } = outcome
  const current = Object.fromEntries(
    Object.entries(scene).map(([id, node]) => [id, withoutBookkeeping(node as AnyNode)]),
  ) as SceneNodes
  const base =
    authoredBaseline(scene, building)?.nodes ??
    Object.fromEntries(
      queryNodes(current, { type: 'level', parentId: building.id }).map((node) => [node.id, node]),
    )
  const changes = authoredSceneChanges(current, base, candidate.nodes)

  // Each written node keeps its own baseline; each written level lists what stands on it and the
  // building what it holds itself (its units), so a revision finds every node of the last one.
  const holderOf = (id: string): string | undefined => {
    let node = candidate.nodes[id]
    while (node && node.type !== 'level') {
      if (node.parentId === building.id) return building.id
      node = node.parentId ? candidate.nodes[node.parentId] : undefined
    }
    return node?.id
  }
  const keyOf = new Map(Object.entries(candidate.ids).map(([key, id]) => [id, key]))
  const writtenOn = new Map<string, AuthorSceneWritten>()
  for (const id of Object.keys(candidate.nodes)) {
    const holder = holderOf(id)
    if (!holder) continue
    const written = writtenOn.get(holder) ?? { ids: [], keys: {} }
    written.ids.push(id)
    const key = keyOf.get(id)
    if (key) written.keys[key] = id
    writtenOn.set(holder, written)
  }
  const bookkeeping = (id: string): Record<string, unknown> => ({
    authorSceneBase: withoutBookkeeping(candidate.nodes[id]!),
    ...(writtenOn.has(id) ? { authorSceneWritten: writtenOn.get(id) } : {}),
  })
  const create = (changes.create ?? []).map((entry) =>
    candidate.nodes[entry.node.id]
      ? {
          ...entry,
          node: {
            ...entry.node,
            metadata: { ...entry.node.metadata, ...bookkeeping(entry.node.id) },
          } as AnyNode,
        }
      : entry,
  )
  const created = new Set<string>(create.map((entry) => entry.node.id))
  const removed = new Set(changes.delete ?? [])
  const updated = new Map((changes.update ?? []).map((entry) => [entry.id, entry]))
  for (const id of Object.keys(candidate.nodes)) {
    const now = scene[id as keyof typeof scene] as AnyNode | undefined
    if (created.has(id) || removed.has(id) || !now) continue
    const kept = { ...bookkeeping(id) }
    const stored = Object.fromEntries(
      BOOKKEEPING.flatMap((key) =>
        now.metadata && key in now.metadata ? [[key, now.metadata[key]]] : [],
      ),
    )
    const entry = updated.get(id)
    if (!entry && equalJson(stored, kept)) continue
    const metadata = (entry?.data.metadata ??
      current[id as keyof typeof current]?.metadata ??
      {}) as Record<string, unknown>
    updated.set(id, {
      id,
      data: { ...entry?.data, metadata: { ...metadata, ...kept } } as Partial<AnyNode>,
    })
  }
  const state: AuthorSceneState = { version: 2, buildingId: building.id, seed: candidate.seed }
  updated.set(building.id, {
    id: building.id,
    data: {
      ...updated.get(building.id)?.data,
      metadata: {
        ...withoutBookkeeping(building).metadata,
        authorSceneState: state,
        ...(writtenOn.has(building.id) ? { authorSceneWritten: writtenOn.get(building.id) } : {}),
      },
    } as Partial<AnyNode>,
  })
  return {
    ...outcome,
    changes: {
      ...changes,
      create,
      ...(outcome.changes?.materials ? { materials: outcome.changes.materials } : {}),
      update: [...updated.values()],
    },
  }
}

const equalJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
