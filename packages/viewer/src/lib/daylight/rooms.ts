import {
  Box3,
  type Camera,
  Color,
  DataTexture,
  FloatType,
  Frustum,
  type Intersection,
  MathUtils,
  Matrix4,
  Mesh,
  NearestFilter,
  type Object3D,
  type OrthographicCamera,
  type PerspectiveCamera,
  Raycaster,
  RGBAFormat,
  SRGBColorSpace,
  Vector2,
  Vector3,
} from 'three'
import {
  abs,
  cameraPosition,
  clamp,
  dot,
  Fn,
  float,
  If,
  int,
  ivec2,
  Loop,
  max,
  mix,
  normalize,
  normalWorld,
  positionWorld,
  pow,
  reflect,
  renderGroup,
  select,
  smoothstep,
  uniform,
  vec3,
  vec4,
} from 'three/tsl'
import { MeshBVH } from 'three-mesh-bvh'
import {
  type RoomSnapshotOptions,
  reuseRoomInputRevisions,
  snapshotRoomInput,
  snapshotRoomInputSteps,
} from './build-input'
import {
  type DocumentRoomWall,
  DocumentWallGrid,
  documentWallBlocks,
  documentWallFootprints,
} from './document-walls'
import type { VerticalOpening } from './room-capture-bounds'
import { RoomGIGrid, roomGridBounds } from './room-gi-grid'
import { CELL, type MapLevel, type MapWalls, RoomMap, TILE, type TileCells } from './room-map'
import { bumpDaylightTextureRevision, lookupTexture } from './runtime'

/**
 * "Room-aware" interior light, the game-engine way (ported from the enhanced viewer):
 *
 * - Zone polygons are rasterized per level into a top-down room-id map (10 cm cells). A fragment
 *   finds its room a step off itself along its normal — a wall face looks *into* the room it
 *   faces, so light never leaks through walls and there are no shadow maps to pay for.
 * - Each room owns its lamps and window "portals": glass rectangles that emit sky (+ ground
 *   bounce) radiance inwards with an analytic rectangle form factor, plus the internally
 *   reflected component (split-flux) and the sky patch on the floor. Enclosed rooms see only
 *   a tenth of the sky environment.
 * - Openings between rooms (doorways, arches, open plan) carry light from the neighbour and
 *   crossfade room-wide terms at the threshold.
 * - At night, lit rooms throw light out through their windows (a gobo of the main lamp + the
 *   pane glow), and lamps outside every room light exterior surfaces analytically.
 *
 * Everything feeds the material lighting through `getGI` / `getAO` contexts: real diffuse
 * irradiance (× albedo, × AO), not a post overlay. Shader inputs are uniforms and data textures,
 * so rebuilding after an edit never recompiles a material.
 */

type N = any
/** Texels per room header: h0 [enclosed, lampStart, lampCount, portalStart], h1 [portalCount, dayBounce.rgb], h2 [coverY, roof, level, skyVisibility], h3 [lampBounce.rgb, ceilingY], h4/h5 [grid min/size]. */
export const ROOM_HEADER_STRIDE = 6
/** Texels per portal: [center, halfW] [normal, halfH] [radiance, neighbour] [floorY, mainLamp, gain, kind]. */
const PSTRIDE = 4
/** Target average lamp irradiance of a room at night (same units as the ~1.5 sky irradiance of day). */
const LAMP_E_TARGET = 1.1
/**
 * Share of a room's lit-lamp split-flux energy distributed as room-wide indirect inter-reflection
 * (`h3.rgb`), soft-capped at `LAMP_BOUNCE_MAX` so multi-lamp rooms never wash out twilight contrast.
 */
const LAMP_BOUNCE_RHO = 0.45
const LAMP_BOUNCE_SHARE = 0.14
const LAMP_BOUNCE_MAX = 0.22
/**
 * Enclosed rooms whose split-flux daylight irradiance falls below this (≈ blind rooms and deep
 * basements with negligible glazing; a standard 4×4 m bedroom with one window sits around 0.12–0.20)
 * turn their default lamps on even by day.
 */
export const DARK_ROOM_DAY_E = 0.06
/** Glazing-to-floor ratio at which an enclosed room reaches full indoor sky visibility (1.0). */
const FULL_SKY_GLAZING_RATIO = 0.12
/** Minimum non-zero sky visibility for a room that does have at least one exterior daylight portal. */
const MIN_DAYLIT_SKY_VISIBILITY = 0.25
/** Lamps have a size (shade/diffuser): never evaluate the inverse square closer than ~0.8 m. */
const LAMP_MIN_D2 = 0.64
const DATA_W = 256
/** Texels per exterior lamp: [pos, range] [rgb, cosInner] [spot dir, cosOuter]. */
const EXT_STRIDE = 3

export type RoomLamp = {
  position: Vector3
  color: Color
  /** Candela-ish, after the per-room soft cap. */
  intensity: number
  range: number
  itemId?: string
  /** Lit right now (the lamp's own switch). */
  on: boolean
  /** Spotlight cone (exterior lamps keep it; inside, lamps fill their room). */
  spot?: { direction: Vector3; cosOuter: number; cosInner: number }
  /**
   * The light's authored intensity (cd, as the real light shines at it). Exterior lamps light
   * façades and ground with it, as the scene's lights do — `intensity` is a room-metering value,
   * log-compressed from it, and only caps it (layouts with physical-looking 1800 cd stay tame).
   */
  candela?: number
}

export type RoomZone = {
  id: string
  /** World XZ. */
  polygon: [number, number][]
  holes?: [number, number][][]
  levelIndex: number
  /**
   * Open to the outside (a porch/deck/patio, or a room left open on a side): lit and metered as
   * outdoors even under a cover, never as a sealed interior. See core `isOpenAirRoom`.
   */
  open?: boolean
  /**
   * Open-plan group id: indoor rooms joined by an open side (no wall between) share one id and are
   * lit as a single space — one shared light set, no seam across the open threshold. Absent for a
   * room that stands on its own. See core `openPlanRoomGroups`.
   */
  group?: string
}

export type RoomOpeningRoot = { object: Object3D; kind: 'window' | 'door'; id: string }

/** What the room system needs from a scene (live parametric or baked artifact). */
export type RoomSceneInput = {
  verticalOpenings?: VerticalOpening[]
  bounds: Box3
  /** Every level: assembled (not exploded) world Y of its floor and its building's index. */
  levels: MapLevel[]
  zones: RoomZone[]
  /** Ceilings, roofs and slabs (enclosure rays) with their kind. */
  covers: { object: Object3D; kind: 'ceiling' | 'roof' | 'slab'; levelIndex?: number }[]
  /**
   * Wall meshes only (openings and their parts excluded), each with its level: walkable-opening
   * rays test them, and their footprints keep rooms from reaching past a wall's far face.
   */
  walls: { object: Object3D; levelIndex: number }[]
  /** Graph-backed walls; baked artifacts retain the mesh inputs above. */
  documentWalls?: DocumentRoomWall[]
  /** Glazing admits light but remains solid in the room map and doorway tests. */
  glazedWalls?: (Pick<DocumentRoomWall, 'wall' | 'levelIndex' | 'frame' | 'bottom' | 'top'> & {
    openings: { t0: number; t1: number }[]
  })[]
  openings: RoomOpeningRoot[]
  lamps: RoomLamp[]
  /** Whether rooms without lamps of their own get their virtual ceiling lamp lit. */
  virtualLampsOn: boolean
  /** Layers the enclosure/opening rays test (batched originals live off layer 0). */
  configureRaycaster?: (raycaster: Raycaster) => void
}

type Portal = {
  center: Vector3
  /** Points into the room. */
  normal: Vector3
  width: number
  height: number
  room: number
  /** 0 window glass · 1 interior opening (neighbour light) · 2 exterior opening. */
  kind: 0 | 1 | 2
  neighbor: number
  doorId?: string
  gain: number
}

type Opening = {
  a: number
  b: number
  center: Vector3
  /** Horizontal, from room a towards b. */
  normal: Vector3
  width: number
  height: number
  doorId?: string
}

/** Boundary cells between two rooms (or a room and outside) on one level, each with its grid normal from a to b. */
type OpeningSamples = {
  a: number
  b: number
  level: number
  pts: Vector3[]
  facing: Vector3[]
}

type Room = {
  bounds: Box3
  zone: RoomZone
  levelIndex: number
  enclosed: boolean
  area: number
  centroid: Vector3
  ceilingY: number
  /** Height of the topmost cover above the room, and whether it is opaque from above. */
  coverY: number
  coverIsRoof: boolean
  /** Interior surface area (floor + ceiling + walls) — used by the meters. */
  surfaces: number
  /** Average irradiance from lamps at full level (after the soft cap), and from daylight. */
  lampE: number
  dayE: number
  /**
   * 0…1 multiplier on `indoorEnv` sky IBL: 0 for completely blind enclosed rooms (zero exterior
   * daylight portals in their open-plan group), proportional to glazing ratio for daylit rooms,
   * and 1 for open-air rooms. Written into header slot `h2.w`.
   */
  skyVisibility: number
  lamps: RoomLamp[]
  portals: Portal[]
}

// A compatible replacement keeps atlas slots, capture origins and grid coordinates stable.
function sameCaptureLayout(before: Room[], after: Room[]) {
  return (
    before.length === after.length &&
    after.every((room, i) => {
      const old = before[i]!
      return (
        old.zone.id === room.zone.id &&
        old.enclosed === room.enclosed &&
        old.levelIndex === room.levelIndex &&
        old.bounds.equals(room.bounds) &&
        old.centroid.equals(room.centroid)
      )
    })
  )
}

function exteriorLampRange(lamp: RoomLamp): number {
  return Math.max(6, lamp.range)
}

function lampKey(lamp: RoomLamp) {
  return JSON.stringify([
    lamp.position,
    lamp.color.toArray(),
    lamp.intensity,
    lamp.range,
    lamp.on,
    lamp.spot,
    lamp.candela,
  ])
}

export type SkySampler = (outward: Vector3) => Color

const _viewProj = new Matrix4()
const _frustum = new Frustum()
const _toCamera = new Vector3()
const _roomsLight = new Color()

type CachedMeshBox = {
  local: Box3
  world: Box3
  kind?: string
}

type CachedRoomEntry = {
  key: string
  zone: RoomZone
  floorY: number
  nextY: number | undefined
  centroidX: number
  centroidZ: number
  room: Room
}

type CachedOpeningTile = {
  strip: object | undefined
  key: string
  samples: OpeningSamples[]
  floorY: number
  cos: number
  sin: number
  box: Box3
  roomIds: number[]
  enclosureMask: string
}

type CachedOpeningPair = {
  sources: OpeningSamples[]
  floorY: number
  aCeilingY: number
  bCeilingY: number | undefined
  bounds: Box3
  openings: Opening[]
}

type CachedDoorEntry = {
  id: string
  revision: number | undefined
  box: Box3
  hole: Box3
}

type CachedGlassEntry = {
  revision: number | undefined
  portal: { center: Vector3; normal: Vector3; width: number; height: number } | null
}

function sameRingCoords(a: [number, number][], b: [number, number][]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false
  }
  return true
}

function sameZoneInput(a: RoomZone, b: RoomZone): boolean {
  if (a === b) return true
  if (a.id !== b.id || a.levelIndex !== b.levelIndex || a.open !== b.open || a.group !== b.group)
    return false
  if (!sameRingCoords(a.polygon, b.polygon)) return false
  const ah = a.holes ?? []
  const bh = b.holes ?? []
  if (ah.length !== bh.length) return false
  for (let i = 0; i < ah.length; i++) {
    if (!sameRingCoords(ah[i]!, bh[i]!)) return false
  }
  return true
}

function intersectsAnyBox(box: Box3, list: readonly Box3[]): boolean {
  for (let i = 0; i < list.length; i++) {
    if (box.intersectsBox(list[i]!)) return true
  }
  return false
}

function sameRefList<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function documentWallWorldBox(wall: DocumentRoomWall): Box3 {
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of wall.footprint) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  let maxY = Number.NEGATIVE_INFINITY
  for (let i = 0; i < wall.top.length; i++) {
    if (wall.top[i]! > maxY) maxY = wall.top[i]!
  }
  return new Box3(new Vector3(minX, wall.bottom, minZ), new Vector3(maxX, maxY, maxZ))
}

export class RoomLighting {
  readonly gi = new RoomGIGrid(8)
  rooms: Room[] = []
  /** Lamps outside every room (lanterns, garden lights), lit analytically on outside surfaces. */
  exteriorLamps: RoomLamp[] = []
  portals: Portal[] = []
  openings: Opening[] = []
  levels: MapLevel[] = []
  /** Which room a point is in (tiled per level; see `room-map.ts`). */
  readonly map = new RoomMap()
  private data = new Float32Array(4)
  private lampTexel = new Map<RoomLamp, number>()
  private lampRooms = new Map<RoomLamp, number[]>()
  private lastSky: [SkySampler, Vector3, Color, number] | null = null
  /** Incremented whenever room daylight or portal visibility changes (for per-room lamp defaults). */
  skyVersion = 0
  get verticalOpenings() {
    return this.builtInput?.verticalOpenings
  }
  private builtInput?: RoomSceneInput
  private roomCache = new Map<string, CachedRoomEntry>()
  private openingTiles = new Map<string, CachedOpeningTile>()
  private openingPairCache = new Map<string, CachedOpeningPair>()
  private coverGridBoxes = new Map<number, CachedMeshBox>()
  private wallGridBoxes = new Map<number, CachedMeshBox>()
  private docWallBoxes = new Map<string, { revision: string; box: Box3 }>()
  private doorCache = new Map<string, CachedDoorEntry>()
  private doorOrder: string[] = []
  private glassCache = new Map<string, CachedGlassEntry>()
  reusedRooms = 0
  reusedOpeningTiles = 0
  testedOpeningTiles = 0
  reusedOpeningPairs = 0
  recomputedOpeningPairs = 0
  reusedGlassPortals = 0
  recomputedGlassPortals = 0
  private doorOpenness: ((doorId: string) => number) | null = null

  // ---- runtime controls (the enhanced viewer's daylight preset) -------------------------------
  readonly portalGain = uniform(2.5).setGroup(renderGroup)
  readonly bounceGain = uniform(1.5).setGroup(renderGroup)
  readonly lampGain = uniform(1).setGroup(renderGroup)
  /**
   * Lamp light as drawn, not as metered: eased below 1 while the camera is outside at night, so
   * lit rooms seen from out there keep an indoor-like exposure (the meters ignore it).
   */
  readonly lampView = uniform(1).setGroup(renderGroup)
  /** Sky-IBL multiplier in enclosed rooms. */
  readonly indoorEnv = uniform(0.1).setGroup(renderGroup)
  /** Window spill outside at night. */
  readonly spillGain = uniform(1).setGroup(renderGroup)
  /** Ceiling for lamp irradiance on any surface (soft): ≈3× the room-average target. */
  readonly lampMaxE = uniform(3.2).setGroup(renderGroup)
  /** Sky patch on the floor (0 on the Low tier). */
  readonly skyPatch = uniform(3).setGroup(renderGroup)
  /** Light through interior openings + threshold crossfade (off on the Low tier). */
  readonly softRooms = uniform(1).setGroup(renderGroup)
  /** Camera world Y (live). */
  readonly cameraY = uniform(0).setGroup(renderGroup)

  // ---- shader inputs that change with the scene ----------------------------------------------
  private readonly u = {
    portalCount: uniform(0, 'int').setGroup(renderGroup),
    portalBase: uniform(0, 'int').setGroup(renderGroup),
    extLampStart: uniform(0, 'int').setGroup(renderGroup),
    extLampCount: uniform(0, 'int').setGroup(renderGroup),
    // Compact lists of what can light the outside right now (one texel per entry: its index).
    activeBase: uniform(0, 'int').setGroup(renderGroup),
    spillCount: uniform(0, 'int').setGroup(renderGroup),
    extActiveCount: uniform(0, 'int').setGroup(renderGroup),
    data: lookupTexture(emptyTexture()) as N,
  }

  // Direct lighting edits invalidate reflections immediately. Probe publications
  // have their own blend and can share a capture until the tile settles.
  lightingRevision = 0

  /** Texture upload version, including GI publication and resets. */
  get dataVersion(): number {
    return (this.u.data.value as DataTexture).version
  }

  private footprints = new Map<number, number[]>()
  rebuiltFootprints = 0

  /** A replacement owns all mutable data until commit, including map textures. */
  prepare(input: RoomSceneInput, options: RoomSnapshotOptions = {}) {
    let snapshot = options.sliced ? undefined : snapshotRoomInput(input)
    const next = new RoomLighting()
    next.map.textureLimit = this.map.textureLimit
    next.map.warnedOverflow = this.map.warnedOverflow
    const previous = this
    const geometryChanges = new Set<number>()
    const steps = (function* () {
      try {
        snapshot ??= yield* snapshotRoomInputSteps(input, options.restOpening)
        yield* next.buildSteps(snapshot.input, previous)
        if (previous.builtInput && sameCaptureLayout(previous.rooms, next.rooms)) {
          yield* next.changedCaptureGeometry(previous.builtInput, snapshot.input, geometryChanges)
        }
      } finally {
        snapshot?.dispose()
        snapshot = undefined
      }
    })()
    let status: 'running' | 'ready' | 'committed' | 'cancelled' = 'running'
    return {
      next,
      // Once the last live root has been copied, every remaining step reads the private scene.
      get needsLevelPose() {
        return !snapshot && status === 'running'
      },
      advance: (budget = 4) => {
        if (status !== 'running') return status === 'ready'
        const start = performance.now()
        let result: IteratorResult<void>
        do {
          result = steps.next()
        } while (!result.done && performance.now() - start < budget)
        if (result.done) {
          status = 'ready'
        }
        return !!result.done
      },
      cancel: () => {
        if (status === 'committed' || status === 'cancelled') return
        steps.return(undefined)
        snapshot?.dispose()
        snapshot = undefined
        status = 'cancelled'
        next.dispose()
      },
      commit: () => {
        if (status !== 'ready') return
        status = 'committed'
        // Apply current switches before transferring textures and sampling the sky once.
        if (this.doorOpenness) next.updateDoors(this.doorOpenness)
        return this.adopt(next, geometryChanges)
      },
    }
  }

  // Snapshot revisions cover the actual meshes, including apertures that changed
  // shape without changing their analytical light transfer. Diff them off-frame.
  private *changedCaptureGeometry(
    before: RoomSceneInput,
    after: RoomSceneInput,
    affected: Set<number>,
  ) {
    if (JSON.stringify(before.verticalOpenings) !== JSON.stringify(after.verticalOpenings))
      for (let i = 0; i < this.rooms.length; i++) affected.add(i)
    const roots = (input: RoomSceneInput) => [...input.walls, ...input.covers, ...input.openings]
    const previous = new Map(
      roots(before).map(({ object }) => [object.userData.roomSourceId, object]),
    )
    const bounds = new Box3()
    const touch = (object: Object3D) => {
      bounds.setFromObject(object).expandByScalar(0.35)
      this.rooms.forEach((room, i) => {
        if (room.bounds.intersectsBox(bounds)) affected.add(i)
      })
    }
    for (const { object } of roots(after)) {
      const id = object.userData.roomSourceId
      const old = previous.get(id)
      if (!old || old.userData.roomRevision !== object.userData.roomRevision) {
        if (old) touch(old)
        touch(object)
      }
      previous.delete(id)
      yield
    }
    for (const old of previous.values()) {
      touch(old)
      yield
    }
  }

  private adopt(next: RoomLighting, geometryChanges: Set<number>) {
    const previousRooms = this.rooms
    const affected = sameCaptureLayout(previousRooms, next.rooms) ? geometryChanges : null
    if (affected) {
      next.rooms.forEach((room, i) => {
        const old = previousRooms[i]!
        if (
          this.roomCache.get(room.zone.id) !== next.roomCache.get(room.zone.id) ||
          JSON.stringify(old.portals) !== JSON.stringify(room.portals) ||
          old.skyVisibility !== room.skyVisibility ||
          JSON.stringify(old.lamps.map(lampKey)) !== JSON.stringify(room.lamps.map(lampKey))
        ) {
          affected.add(i)
        }
        // Keep displaying the last complete tile while the replacement is baking.
        const slot = (i * ROOM_HEADER_STRIDE + 5) * 4 + 3
        next.data[slot] = this.data[slot]!
      })
      // Count identical overlapping fixtures, so removing one still changes the lighting.
      const exteriorChanges = new Map<string, { lamp: RoomLamp; count: number }>()
      const countLamp = (lamp: RoomLamp, delta: number) => {
        const key = lampKey(lamp)
        const entry = exteriorChanges.get(key)
        if (entry) entry.count += delta
        else exteriorChanges.set(key, { lamp, count: delta })
      }
      for (const lamp of this.exteriorLamps) countLamp(lamp, -1)
      for (const lamp of next.exteriorLamps) countLamp(lamp, 1)
      for (const { lamp, count } of exteriorChanges.values()) {
        if (count !== 0) next.addLampRooms(lamp, affected)
      }
      const newNeighbors = new Set(affected)
      this.includeNeighbors(affected)
      next.includeNeighbors(newNeighbors)
      for (const index of newNeighbors) affected.add(index)
    }
    this.builtInput = next.builtInput
    this.footprints = next.footprints
    this.rebuiltFootprints = next.rebuiltFootprints
    this.roomCache = next.roomCache
    this.openingTiles = next.openingTiles
    this.openingPairCache = next.openingPairCache
    this.coverGridBoxes = next.coverGridBoxes
    this.wallGridBoxes = next.wallGridBoxes
    this.docWallBoxes = next.docWallBoxes
    this.doorCache = next.doorCache
    this.doorOrder = next.doorOrder
    this.glassCache = next.glassCache
    this.reusedRooms = next.reusedRooms
    this.reusedOpeningTiles = next.reusedOpeningTiles
    this.testedOpeningTiles = next.testedOpeningTiles
    this.reusedOpeningPairs = next.reusedOpeningPairs
    this.recomputedOpeningPairs = next.recomputedOpeningPairs
    this.reusedGlassPortals = next.reusedGlassPortals
    this.recomputedGlassPortals = next.recomputedGlassPortals
    this.rooms = next.rooms
    this.exteriorLamps = next.exteriorLamps
    this.portals = next.portals
    this.openings = next.openings
    this.levels = next.levels
    this.portalBase = next.portalBase
    this.activeBase = next.activeBase
    this.data = next.data
    if (!affected) this.gi.reset()
    this.lampRooms = next.lampRooms
    this.lightingRevision++
    this.skyVersion++
    this.lampTexel = next.lampTexel
    this.map.adopt(next.map)
    for (const key of Object.keys(this.u) as (keyof typeof this.u)[]) {
      const old = this.u[key].value
      this.u[key].value = next.u[key].value
      if (old instanceof DataTexture) old.dispose()
    }
    if (this.lastSky) this.updateSky(...this.lastSky, affected ?? undefined)
    else if (affected) this.resetGI(affected)
    if (this === daylightRooms) bumpDaylightTextureRevision()
    return affected
  }

  private addLampRooms(lamp: RoomLamp, affected: Set<number>) {
    const group = this.lampRooms.get(lamp)
    if (group) for (const index of group) affected.add(index)
    else {
      const range = exteriorLampRange(lamp)
      this.rooms.forEach((room, index) => {
        if (room.bounds.distanceToPoint(lamp.position) <= range) affected.add(index)
      })
    }
  }

  private includeNeighbors(affected: Set<number>) {
    const changed = new Set(affected)
    // Open-plan members share bounce and can have their own doorways.
    const groups = new Set([...changed].map((i) => this.rooms[i]?.zone.group).filter(Boolean))
    this.rooms.forEach((room, i) => {
      if (room.zone.group && groups.has(room.zone.group)) {
        changed.add(i)
        affected.add(i)
      }
    })
    for (const { a, b } of this.openings) {
      if (changed.has(a) && b >= 0) affected.add(b)
      if (changed.has(b) && a >= 0) affected.add(a)
    }
  }

  dispose() {
    this.builtInput = undefined
    this.roomCache.clear()
    this.footprints.clear()
    this.openingTiles.clear()
    this.openingPairCache.clear()
    this.coverGridBoxes.clear()
    this.wallGridBoxes.clear()
    this.docWallBoxes.clear()
    this.doorCache.clear()
    this.doorOrder = []
    this.glassCache.clear()
    this.map.dispose()
    ;(this.u.data.value as DataTexture).dispose()
  }

  build(input: RoomSceneInput) {
    const snapshot = snapshotRoomInput(input)
    try {
      for (const _ of this.buildSteps(snapshot.input)) {
        /* synchronous reference */
      }
    } finally {
      snapshot.dispose()
    }
  }

  /** Rebuild from a scene: rooms, lamps, portals, openings, room-id map. */
  *buildSteps(input: RoomSceneInput, previous?: RoomLighting): Generator<void> {
    yield* reuseRoomInputRevisions(input, previous?.builtInput)
    this.builtInput = input
    this.roomCache = new Map()
    this.openingTiles = new Map()
    this.openingPairCache = new Map()
    this.coverGridBoxes = new Map()
    this.wallGridBoxes = new Map()
    this.docWallBoxes = new Map()
    this.doorCache = new Map()
    this.doorOrder = []
    this.glassCache = new Map()
    this.reusedRooms = this.reusedOpeningTiles = this.testedOpeningTiles = 0
    this.gi.reset()
    this.reusedOpeningPairs = this.recomputedOpeningPairs = 0
    this.reusedGlassPortals = this.recomputedGlassPortals = 0
    this.rooms = []
    this.exteriorLamps = []
    this.portals = []
    this.openings = []
    this.lampTexel.clear()
    this.lampRooms.clear()
    this.levels = input.levels.length ? input.levels : [{ y: 0, building: 0 }]

    // ---- rooms ---------------------------------------------------------------------------
    const raycaster = new Raycaster()
    input.configureRaycaster?.(raycaster)
    const surfaces = new Map<Object3D, RoomSceneInput['covers'][number]>()
    for (const cover of input.covers) cover.object.traverse((o) => surfaces.set(o, cover))
    const owner = (mesh: Object3D) => {
      const index = surfaces.get(mesh)!.levelIndex
      return index === undefined ? undefined : this.levels[index]?.building
    }
    const coverGrid = new MeshGrid()
    const changedCoverBoxes = yield* coverGrid.build(
      input.covers.map((c) => c.object),
      previous?.coverGridBoxes,
      this.coverGridBoxes,
      (mesh) => `${surfaces.get(mesh)!.kind}:${owner(mesh)}`,
    )
    const canFastReuseRooms = !!previous && changedCoverBoxes.length <= 64
    // Level order inside each building (for the ceiling fallback) before the map is built.
    const above = this.levels.map((level, i) => {
      let next = -1
      this.levels.forEach((other, j) => {
        if (j === i || other.building !== level.building || other.y <= level.y) return
        if (next < 0 || other.y < this.levels[next]!.y) next = j
      })
      return next
    })
    for (const zone of input.zones) {
      yield
      const levelIndex = MathUtils.clamp(zone.levelIndex, 0, this.levels.length - 1)
      const { y: floorY, building } = this.levels[levelIndex]!
      const nextY = above[levelIndex]! >= 0 ? this.levels[above[levelIndex]!]!.y : undefined
      const cached = previous?.roomCache.get(zone.id)
      if (
        canFastReuseRooms &&
        cached &&
        previous.levels[levelIndex]?.building === building &&
        cached.floorY === floorY &&
        cached.nextY === nextY &&
        sameZoneInput(cached.zone, zone)
      ) {
        let coverChanged = false
        const cx = cached.centroidX
        const cz = cached.centroidZ
        const minY = floorY + 1.2
        for (let i = 0; i < changedCoverBoxes.length; i++) {
          const b = changedCoverBoxes[i]!
          if (b.min.x <= cx && b.max.x >= cx && b.min.z <= cz && b.max.z >= cz && b.max.y >= minY) {
            coverChanged = true
            break
          }
        }
        if (!coverChanged) {
          this.rooms.push({ ...cached.room, zone, lamps: [], portals: [] })
          this.roomCache.set(zone.id, cached)
          this.reusedRooms++
          continue
        }
      }
      const holes = zone.holes ?? []
      const area = Math.max(
        0,
        Math.abs(polygonArea(zone.polygon)) -
          holes.reduce((sum, hole) => sum + Math.abs(polygonArea(hole)), 0),
      )
      const c = interiorPoint(zone.polygon, holes)
      // Enclosed = a cover overhead (ceiling / roof / slab above) AND closed in on the sides.
      // Open terraces, and rooms left open on a side, get sky light under their cover, never a
      // sealed interior's virtual lamp — `open` carries the side state (core `isOpenAirRoom`).
      const startY = floorY + 1.2
      raycaster.set(new Vector3(c.x, startY, c.y), new Vector3(0, 1, 0))
      raycaster.far = Math.max(0, coverGrid.top - startY + 0.01)
      const covers = coverGrid.near(c.x, c.y, c.x, c.y, startY).filter((mesh) => {
        const ownerBuilding = owner(mesh)
        return ownerBuilding === undefined || ownerBuilding === building
      })
      const key = JSON.stringify([
        zone,
        floorY,
        nextY,
        covers.map((mesh) => [mesh.userData.roomRevision ?? mesh.uuid, surfaces.get(mesh)!.kind]),
      ])
      if (cached?.key === key) {
        this.rooms.push({ ...cached.room, zone, lamps: [], portals: [] })
        this.roomCache.set(zone.id, cached)
        this.reusedRooms++
        continue
      }
      const extent = covers.length
        ? yield* coverExtentSteps(raycaster, covers, coverGrid)
        : undefined
      const top = extent?.top
      const topKind = top && surfaces.get(top.object)?.kind
      const ceilingY = extent?.ceilingY ?? nextY ?? floorY + 2.7
      const room: Room = {
        bounds: roomGridBounds(zone.polygon, floorY, ceilingY),
        zone,
        levelIndex,
        enclosed: !!extent && !zone.open,
        area,
        centroid: new Vector3(c.x, floorY, c.y),
        ceilingY,
        coverY: top ? top.point.y : ceilingY,
        coverIsRoof: topKind === 'roof' || topKind === 'slab',
        surfaces:
          2 * Math.max(area, 2) + polygonPerimeter(zone.polygon) * Math.max(2.2, ceilingY - floorY),
        lampE: 0,
        dayE: 0,
        skyVisibility: 0,
        lamps: [],
        portals: [],
      }
      this.roomCache.set(zone.id, {
        key,
        zone,
        floorY,
        nextY,
        centroidX: c.x,
        centroidZ: c.y,
        room: { ...room, lamps: [], portals: [] },
      })
      this.rooms.push(room)
    }

    yield

    // ---- room map + openings between rooms (walked on each level's grid) ---------------------
    const openings = yield* this.openingSearch(input, raycaster, previous)
    this.footprints = new Map()
    const { footprints, rebuilt } = yield* wallFootprints(
      input.walls,
      this.footprints,
      previous?.footprints,
    )
    this.rebuiltFootprints = rebuilt
    yield* this.map.buildSteps(
      this.levels,
      this.rooms.map((room) => ({
        level: room.levelIndex,
        polygon: room.zone.polygon,
        holes: room.zone.holes,
      })),
      openings.walk,
      [...footprints, ...documentWallFootprints(input.documentWalls ?? [])],
      previous?.map,
    )
    this.openings = yield* openings.finish()
    yield

    // ---- lamps ---------------------------------------------------------------------------
    for (const lamp of input.lamps) {
      const ri = this.roomAt(lamp.position.clone().add(new Vector3(0, -0.3, 0)))
      const room = ri >= 0 ? this.rooms[ri] : undefined
      if (room?.enclosed) room.lamps.push(lamp)
      else this.exteriorLamps.push(lamp)
    }
    for (const room of this.rooms) {
      if (room.lamps.length || !room.enclosed) continue
      // Virtual lamp: one warm source just under the ceiling, sized to the room (follows the
      // time-of-day lamp default, like lamps nobody switched).
      const diag = Math.sqrt(room.area) * 1.41
      room.lamps.push({
        position: room.centroid.clone().setY(room.ceilingY - 0.35),
        color: kelvin(2900),
        intensity: Math.min(14, 4 + room.area * 0.35),
        range: Math.max(3.5, diag * 0.9),
        on: input.virtualLampsOn,
      })
    }
    // Open-plan groups: indoor rooms joined by an open side (no wall between) are one lit space. Each
    // keeps its own lamp (so every nook stays covered), but the group shares one pooled lamp set and
    // one soft cap over the combined surfaces, so a fragment either side of an open threshold sees the
    // same lights — no seam, and no nook lit on its own as if a wall closed it off.
    const groups = new Map<string, Room[]>()
    for (const room of this.rooms) {
      const key = room.zone.group ?? room.zone.id
      const list = groups.get(key)
      if (list) list.push(room)
      else groups.set(key, [room])
    }
    // Per-group soft cap: average lamp irradiance ≈ ρ·Σ(4πI)/A_surfaces (+ multi-bounce), compressed
    // with E_t·(1 − e^(−E/E_t)) so a hall with ten chandeliers can't flood while dim rooms stay dim.
    for (const members of groups.values()) {
      const lamps: RoomLamp[] = members.flatMap((room) => room.lamps)
      if (lamps.length === 0) continue
      const surfaces = members.reduce((sum, room) => sum + room.surfaces, 0)
      const raw = (lamps.reduce((sum, l) => sum + 4 * Math.PI * l.intensity, 0) / surfaces) * 0.6
      const soft = raw > 0 ? LAMP_E_TARGET * (1 - Math.exp(-raw / LAMP_E_TARGET)) : 0
      const scaled =
        raw > 0 ? lamps.map((l) => ({ ...l, intensity: l.intensity * (soft / raw) })) : lamps
      for (const room of members) {
        const roomIndex = this.rooms.indexOf(room)
        room.lamps = scaled
        room.lampE = soft
        for (const l of scaled) {
          const list = this.lampRooms.get(l)
          if (list) list.push(roomIndex)
          else this.lampRooms.set(l, [roomIndex])
        }
      }
    }

    // Signed one-based room index encodes the inward normal. Zero means no sky.
    const probe = new Vector3()
    const facingRoom = (center: Vector3, n: Vector3) => {
      const a = this.roomAt(probe.copy(center).addScaledVector(n, 0.45))
      const b = this.roomAt(probe.copy(center).addScaledVector(n, -0.45))
      const insideA = this.rooms[a]?.enclosed
      const insideB = this.rooms[b]?.enclosed
      if (insideA && !insideB) return a + 1
      if (insideB && !insideA) return -(b + 1)
      return 0
    }
    const addGlass = (side: number, center: Vector3, n: Vector3, width: number, height: number) => {
      if (!side || width * height < 0.08) return
      const room = Math.abs(side) - 1
      const normal = side > 0 ? n : n.clone().negate()
      const p: Portal = { center, normal, width, height, room, kind: 0, neighbor: -1, gain: 1 }
      this.rooms[room]!.portals.push(p)
      this.portals.push(p)
    }

    // ---- window portals (glass of windows and glazed doors) ---------------------------------
    for (const root of input.openings) {
      yield
      const rev = root.object.userData.roomRevision as number | undefined
      const cachedGlass = rev !== undefined ? previous?.glassCache.get(root.id) : undefined
      let extracted: CachedGlassEntry['portal']
      if (cachedGlass && cachedGlass.revision === rev) {
        extracted = cachedGlass.portal
        this.glassCache.set(root.id, cachedGlass)
        this.reusedGlassPortals++
      } else {
        this.recomputedGlassPortals++
        extracted = null
        const glass: Object3D[] = []
        root.object.traverse((o) => {
          if ((o as { isMesh?: boolean }).isMesh && o.userData.slotId === 'glass') glass.push(o)
        })
        if (glass.length) {
          // Glass box in the opening's local frame → width/height/normal independent of wall angle.
          root.object.updateWorldMatrix(true, true)
          const inv = root.object.matrixWorld.clone().invert()
          const box = new Box3()
          for (const g of glass) {
            const geometry = (
              g as unknown as {
                geometry: { boundingBox: Box3 | null; computeBoundingBox(): void }
              }
            ).geometry
            if (!geometry.boundingBox) geometry.computeBoundingBox()
            box.union(
              geometry.boundingBox!.clone().applyMatrix4(inv.clone().multiply(g.matrixWorld)),
            )
          }
          if (!box.isEmpty()) {
            const size = box.getSize(new Vector3())
            const thinAxis = size.x < size.z ? 'x' : 'z'
            const localN = new Vector3(thinAxis === 'x' ? 1 : 0, 0, thinAxis === 'z' ? 1 : 0)
            const center = box.getCenter(new Vector3()).applyMatrix4(root.object.matrixWorld)
            const n = localN.transformDirection(root.object.matrixWorld).setY(0)
            if (n.lengthSq() >= 1e-6) {
              n.normalize()
              const width = thinAxis === 'x' ? size.z : size.x
              const height = size.y
              if (width * height >= 0.08) {
                extracted = { center, normal: n, width, height }
              }
            }
          }
        }
        this.glassCache.set(root.id, { revision: rev, portal: extracted })
      }
      if (!extracted) continue
      const { center, normal: n, width, height } = extracted
      addGlass(facingRoom(center, n), center, n, width, height)
    }

    // ---- opening portals ---------------------------------------------------------------------
    const glassNear = (room: number, c: Vector3) =>
      this.rooms[room]!.portals.some((p) => p.kind === 0 && p.center.distanceTo(c) < 0.9)
    const addOpening = (
      room: number,
      normal: Vector3,
      op: Opening,
      kind: 1 | 2,
      neighbor: number,
    ) => {
      const r = this.rooms[room]!
      if (!r.enclosed) return
      if (kind === 2 && glassNear(room, op.center)) return // glazed door: already a window portal
      const p: Portal = {
        center: op.center.clone(),
        normal,
        width: op.width,
        height: op.height,
        room,
        kind,
        neighbor,
        doorId: op.doorId,
        gain: 1,
      }
      r.portals.push(p)
      this.portals.push(p)
    }
    for (const op of this.openings) {
      const A = this.rooms[op.a]!
      const B = op.b >= 0 ? this.rooms[op.b]! : null
      if (B && A.enclosed && B.enclosed) {
        // Two members of one open-plan group are a single lit space (shared, pooled lamps and
        // daylight). An interior opening between them would throw the neighbour's light back in as
        // a second, directional source — the hard diagonal across the open threshold. Skip it: the
        // pooled light already fills both sides to the same level.
        if (!(A.zone.group && A.zone.group === B.zone.group)) {
          addOpening(op.a, op.normal.clone().negate(), op, 1, op.b)
          addOpening(op.b, op.normal.clone(), op, 1, op.a)
        }
      } else if (B && A.enclosed && !B.enclosed)
        addOpening(op.a, op.normal.clone().negate(), op, 2, -1)
      else if (B?.enclosed && !A.enclosed) addOpening(op.b, op.normal.clone(), op, 2, -1)
      else if (!B) addOpening(op.a, op.normal.clone().negate(), op, 2, -1)
    }

    // Split a long facade at room boundaries. Hosted windows and doors already
    // own their spans and must not be counted again as a full-height pane.
    for (const wall of input.glazedWalls ?? []) {
      yield
      const [x, z, yaw] = wall.frame
      const world = new Matrix4().makeRotationY(yaw).setPosition(x, 0, z)
      const bottom = Math.max(wall.bottom, this.levels[wall.levelIndex]!.y)
      const height = Math.min(...wall.top) - bottom
      if (height <= 0) continue
      const endpoint = ([u, v]: [number, number]) =>
        new Vector3(u, 0, v).applyMatrix4(world).setY(bottom + height / 2)
      const start = endpoint(wall.wall.start)
      const end = endpoint(wall.wall.end)
      const width = start.distanceTo(end)
      const n = new Vector3(start.z - end.z, 0, end.x - start.x).normalize()
      const count = Math.max(1, Math.ceil(width / (4 * CELL)))
      const sample = new Vector3()
      let run = 0
      let side = 0
      for (let i = 0; i <= count; i++) {
        const t = (i + 0.5) / count
        const cut = wall.openings.some(({ t0, t1 }) => t >= t0 && t <= t1)
        const next = i === count || cut ? 0 : facingRoom(sample.lerpVectors(start, end, t), n)
        if (next === side) continue
        if (side) {
          const center = start.clone().lerp(end, (run + i) / (2 * count))
          addGlass(side, center, n, (width * (i - run)) / count, height)
        }
        run = i
        side = next
      }
    }

    this.computeSkyVisibility()
    yield
    this.allocateData()
    if (this.lastSky) this.updateSky(...this.lastSky)
    else this.skyVersion++
    if (this === daylightRooms) bumpDaylightTextureRevision()
  }

  /**
   * Compute per-room `skyVisibility` (0…1) from exterior daylight portals pooled over each
   * open-plan group. Completely blind enclosed rooms (0 exterior daylight portals) get exact 0.
   */
  private computeSkyVisibility() {
    const groupExtArea = new Map<string, number>()
    const groupArea = new Map<string, number>()
    for (const r of this.rooms) {
      const key = r.zone.group ?? r.zone.id
      let extArea = 0
      for (const p of r.portals) {
        if (p.kind === 1) continue
        extArea += p.width * p.height * (p.kind === 2 ? p.gain : 1)
      }
      groupExtArea.set(key, (groupExtArea.get(key) ?? 0) + extArea)
      groupArea.set(key, (groupArea.get(key) ?? 0) + r.area)
    }
    for (const r of this.rooms) {
      if (!r.enclosed) {
        r.skyVisibility = 1
        continue
      }
      const key = r.zone.group ?? r.zone.id
      const extArea = groupExtArea.get(key) ?? 0
      if (extArea <= 1e-4) {
        r.skyVisibility = 0
        continue
      }
      const floorArea = Math.max(groupArea.get(key) ?? r.area, 4)
      const glazingRatio = extArea / floorArea
      r.skyVisibility = MathUtils.clamp(
        glazingRatio / FULL_SKY_GLAZING_RATIO,
        MIN_DAYLIT_SKY_VISIBILITY,
        1,
      )
    }
  }

  /** CPU-side room lookup in assembled space (same rule as the shader, without the normal offset). */
  roomAt(p: Vector3): number {
    return this.map.roomAt(p.x, p.y, p.z)
  }

  /**
   * Whether each level is on screen. A camera over a level whose upper floors are hidden stands
   * in those floors' rooms by height alone, but it is outdoors: metered and white-balanced as
   * such, not as a lamplit room it cannot see.
   */
  levelShown: boolean[] = []
  /** Per level: focused (its rooms open from above when the camera is over their cover). */
  levelFocused: boolean[] = []
  /** Per level: the highest one shown in its building (its rooms seen from above). */
  private levelTopShown: boolean[] = []

  /**
   * What the lit rooms in view add to an outside camera's meter: a blend of the exterior reading
   * and the rooms' own irradiance (their indoor meter), weighted by the share of the frame each
   * fills — fully where it is open from above (its level the top one shown), a little where only
   * its windows show — counted twice over, as the eye goes to the lit rooms. Rooms only ever
   * brighten the reading, so daytime views are unchanged. `roomsE` is the rooms' own reading (0
   * with none in view): what they meter at from inside. Given the outdoor illuminant, `illuminant`
   * is the light the eye adapts to: the outdoors shifted towards the rooms' light by their pull.
   */
  viewedMeter(
    camera: Camera,
    exteriorE: number,
    skyE: number,
    outdoor?: Color,
    skyLum = 0,
  ): { sceneE: number; roomsE: number; illuminant: Color | null } {
    _viewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    _frustum.setFromProjectionMatrix(_viewProj)
    const ortho = (camera as OrthographicCamera).isOrthographicCamera
    const view = ortho
      ? (() => {
          const c = camera as OrthographicCamera
          return ((c.right - c.left) * (c.top - c.bottom)) / (c.zoom * c.zoom)
        })()
      : (() => {
          const c = camera as PerspectiveCamera
          const t = Math.tan(MathUtils.degToRad(c.fov) / 2)
          return 4 * t * t * c.aspect
        })()
    let weight = 0
    let weighted = 0
    _roomsLight.setRGB(0, 0, 0)
    this.rooms.forEach((r, index) => {
      if (!r.enclosed || this.levelShown[r.levelIndex] === false) return
      if (!_frustum.containsPoint(r.centroid)) return
      _toCamera.subVectors(camera.position, r.centroid)
      const facing = Math.max(0.2, _toCamera.y / Math.max(_toCamera.length(), 1e-4))
      const reach = ortho ? 1 : Math.max(_toCamera.lengthSq(), 1)
      const open = this.levelTopShown[r.levelIndex] !== false ? 1 : 0.15
      const w = (r.area * facing * open) / reach / view
      const E = this.meter(index, skyE)
      weight += w
      weighted += w * E
      if (!outdoor) return
      const light = this.roomIlluminant(index, outdoor, skyLum)
      const L = light ? luminance(light) : 0
      // Each room's light colour (unit luminance), as much as it outshines the exterior.
      if (light && L > 1e-6)
        _roomsLight.add(light.multiplyScalar((w * Math.max(0, E - exteriorE)) / L))
    })
    if (weight <= 0) return { sceneE: exteriorE, roomsE: 0, illuminant: null }
    const roomsE = weighted / weight
    const share = Math.min(1, weight * 2)
    const sceneE = Math.max(exteriorE, (1 - share) * exteriorE + share * roomsE)
    let illuminant: Color | null = null
    const roomsL = luminance(_roomsLight)
    const outdoorL = outdoor ? luminance(outdoor) : 0
    if (outdoor && roomsL > 1e-6 && outdoorL > 1e-6) {
      // The rooms' pull: their part of the reading above the exterior's.
      const pull = MathUtils.clamp((sceneE - exteriorE) / Math.max(sceneE, 1e-6), 0, 1)
      illuminant = outdoor
        .clone()
        .multiplyScalar(1 / outdoorL)
        .lerp(_roomsLight.multiplyScalar(1 / roomsL), pull)
    }
    return { sceneE, roomsE, illuminant }
  }

  isEnclosedAt(p: Vector3): { room: number; inside: boolean } {
    const room = this.roomAt(p)
    const r = room >= 0 ? this.rooms[room] : undefined
    if (!r || this.levelShown[r.levelIndex] === false) return { room: -1, inside: false }
    return { room, inside: r.enclosed && p.y < r.ceilingY }
  }

  /**
   * Brightest lit overhead lamp near `cameraPos` inside an enclosed room (for an optional soft
   * shadow-casting hero accent light that grounds furniture, stools, and vehicles under lamplight).
   */
  heroShadowLamp(
    room: number,
    cameraPos: Vector3,
  ): { position: Vector3; color: Color; range: number; floorY: number } | null {
    const r = this.rooms[room]
    if (!r?.enclosed) return null
    const floorY = this.levels[r.levelIndex]?.y ?? 0
    let best: RoomLamp | null = null
    let bestScore = -1
    for (const l of r.lamps) {
      if (!l.on || l.intensity <= 0) continue
      // Overhead ceiling fixtures only (>= 2.0 m above floor), never low floor lamps.
      if (l.position.y < floorY + 2.0) continue
      const dist = l.position.distanceTo(cameraPos)
      const score = l.intensity / Math.max(dist, 3.0)
      if (score > bestScore) {
        bestScore = score
        best = l
      }
    }
    if (!best) return null
    return {
      position: best.position,
      color: best.color,
      range: Math.max(8, Math.min(best.range, 16)),
      floorY,
    }
  }

  /**
   * Live level presentation, per level: explode offset (live world Y − assembled), whether it is
   * shown, and whether it is the selected level of a cutaway (solo / levels above hidden). A shown
   * level is focused — its rooms open from above — when selected so, or when every level over it
   * in its building is hidden.
   */
  setLevelPresentation(offsets: number[], shown: boolean[], selected: boolean[]) {
    this.levelShown = shown
    const focused = this.levels.map((_, i) => {
      if (shown[i] === false) return false
      if (selected[i]) return true
      let up = this.map.levelAbove(i)
      if (up < 0) return false
      for (; up >= 0; up = this.map.levelAbove(up)) if (shown[up] !== false) return false
      return true
    })
    this.levelFocused = focused
    this.levelTopShown = this.levels.map((_, i) => {
      if (shown[i] === false) return false
      for (let up = this.map.levelAbove(i); up >= 0; up = this.map.levelAbove(up))
        if (shown[up] !== false) return false
      return true
    })
    this.map.setPresentation(offsets, shown, focused)
  }

  /** Re-run the light transfer (after a quality-tier change of the soft room map). */
  refresh() {
    if (this.lastSky) this.updateSky(...this.lastSky)
    if (this === daylightRooms) bumpDaylightTextureRevision()
  }

  /** Lamp switches changed: rewrite lamp texels (+ room lamp bounce + the light carried through openings). */
  setLampStates(isOn: (lamp: RoomLamp) => boolean, affected = new Set<number>()): boolean {
    let dirty = false
    for (const l of this.lampTexel.keys()) {
      const on = isOn(l)
      if (on === l.on) continue
      l.on = on
      this.writeLamp(l)
      this.addLampRooms(l, affected)
      dirty = true
    }
    if (dirty) {
      this.writeLampBounce()
      this.writeInteriorPortals()
      this.writeActiveLists()
      this.includeNeighbors(affected)
      this.markData(affected)
    }
    return dirty
  }

  /** Door openness (0 closed … 1 open) → portal gain; a closed interior door leaves a crack. */
  setDoorOpenness(openness: ((doorId: string) => number) | null) {
    this.doorOpenness = openness
  }

  updateDoors(openness: ((doorId: string) => number) | null, affected = new Set<number>()) {
    this.doorOpenness = openness
    let dirty = false
    this.portals.forEach((p, k) => {
      if (!p.doorId) return
      const open = MathUtils.clamp(openness ? openness(p.doorId) : 1, 0, 1)
      const gain = p.kind === 1 ? Math.max(0.06, open) : open
      if (Math.abs(gain - p.gain) < 0.01) return
      affected.add(p.room)
      p.gain = gain
      this.data[(this.portalBase + k * PSTRIDE + 3) * 4 + 2] = gain
      dirty = true
    })
    if (dirty) {
      this.computeSkyVisibility()
      this.rooms.forEach((r, i) => {
        this.data[(i * ROOM_HEADER_STRIDE + 2) * 4 + 3] = r.skyVisibility
      })
      this.writeActiveLists()
      this.includeNeighbors(affected)
      if (this.lastSky) this.updateSky(...this.lastSky, affected)
      else this.markData(affected) // exterior doors feed the bounce too
    }
  }

  /** Whether an enclosed room receives too little daylight to stand unlit by day. */
  isRoomDark(room: number): boolean {
    const r = this.rooms[room]
    return !!r?.enclosed && r.dayE < DARK_ROOM_DAY_E
  }

  /** Whether a room lamp sits inside a dark enclosed room (all of its group rooms are dark). */
  isLampInDarkRoom(lamp: RoomLamp): boolean {
    const rooms = this.lampRooms.get(lamp)
    if (!rooms?.length) return false
    return rooms.every((ri) => this.isRoomDark(ri))
  }

  /** Feed lamp keys belonging to enclosed rooms whose daylight is below `DARK_ROOM_DAY_E`. */
  darkRoomLampKeys(): Set<string> {
    const keys = new Set<string>()
    for (const [lamp, rooms] of this.lampRooms) {
      if (!lamp.itemId) continue
      if (rooms.length > 0 && rooms.every((ri) => this.isRoomDark(ri))) {
        keys.add(lamp.itemId)
      }
    }
    return keys
  }

  /** 0…1: share of the room's lamp power currently lit. */
  lampFraction(room: number) {
    const r = this.rooms[room]
    if (!r) return 0
    let all = 0
    let lit = 0
    for (const l of r.lamps) {
      all += l.intensity
      lit += l.on ? l.intensity : 0
    }
    return all > 0 ? lit / all : 0
  }

  /**
   * Matches the shader's enclosed `skyScale` (`rooms.ts` `lightingNode`): sealed rooms use
   * `skyVisibility` (0 when blind); rooms with portals dim smoothly across `0.85 → 1.0`.
   */
  private skyEnclosureScale(room: { skyVisibility: number; portals: readonly unknown[] }): number {
    return room.portals.length > 0 ? 0.85 + 0.15 * room.skyVisibility : room.skyVisibility
  }

  /**
   * Analytic light meter: the average irradiance a camera standing in `room` would see —
   * daylight (portals + bounce, scaled like the shader's gains) + lamps + leftover sky IBL.
   */
  meter(room: number, skyE: number) {
    const r = this.rooms[room]
    if (!r) return skyE
    const portalW = this.portalGain.value as number
    return (
      r.dayE * (0.5 * portalW + 0.5 * (this.bounceGain.value as number)) +
      r.lampE * this.lampFraction(room) * (this.lampGain.value as number) +
      skyE * (this.indoorEnv.value as number) * this.skyEnclosureScale(r)
    )
  }

  /** The illuminant colour inside `room` (daylight through the windows + its lit lamps). */
  roomIlluminant(room: number, outdoor: Color, skyLum: number): Color | null {
    const r = this.rooms[room]
    if (!r) return null
    const lampCol = new Color(0, 0, 0)
    for (const l of r.lamps) if (l.on) lampCol.add(l.color.clone().multiplyScalar(l.intensity))
    const lampLum = luminance(lampCol)
    const lampE = r.lampE * this.lampFraction(room) * (this.lampGain.value as number)
    const dayE = r.dayE * (this.portalGain.value as number)
    const skyWeight = dayE + (this.indoorEnv.value as number) * this.skyEnclosureScale(r) * skyLum
    const outLum = Math.max(luminance(outdoor), 1e-5)
    return new Color(0, 0, 0)
      .add(skyWeight > 0 ? outdoor.clone().multiplyScalar(skyWeight / outLum) : new Color(0, 0, 0))
      .add(lampLum > 0 ? lampCol.multiplyScalar(lampE / lampLum) : new Color(0, 0, 0))
  }

  /** Sky reaches exterior portals, their open-plan group and the adjoining rooms that see them. */
  skyAffectedRooms(): Set<number> {
    const affected = new Set<number>()
    this.rooms.forEach((room, i) => {
      if (this.skyEnclosureScale(room) <= 0) return
      affected.add(i)
      for (const portal of room.portals)
        if (portal.kind === 1 && portal.neighbor >= 0) affected.add(portal.neighbor)
    })
    return affected
  }

  /**
   * Per sun/sky change: radiance leaving each portal into the room, and the per-room sun
   * bounce (sun patch on the floor re-radiating — the main thing screen-space GI misses).
   * `skyRadiance(dir)` returns linear sky radiance seen *through* the window (outward dir).
   */
  updateSky(
    skyRadiance: SkySampler,
    sunDir: Vector3,
    sunColor: Color,
    sunIrradiance: number,
    affected?: Set<number>,
  ) {
    this.lastSky = [skyRadiance, sunDir.clone(), sunColor.clone(), sunIrradiance]
    const groundAlbedo = 0.3
    const glassT = 0.8
    const skyUp = skyRadiance(new Vector3(0, 1, 0))
    // Ground seen through the window: sunlit + skylit grass/paving, warm-ish.
    const groundL = sunColor
      .clone()
      .multiplyScalar((sunIrradiance * Math.max(sunDir.y, 0)) / Math.PI)
      .add(skyUp.clone().multiplyScalar(0.8))
      .multiplyScalar(groundAlbedo)
      .multiply(new Color(1.0, 0.95, 0.85))
    const portalL: Color[] = []
    this.portals.forEach((p, k) => {
      if (p.kind === 1) {
        portalL.push(new Color(0, 0, 0)) // filled below from the neighbour's meter
        return
      }
      const out = p.normal.clone().negate()
      const up = skyRadiance(out.clone().setY(0.5).normalize())
      const hz = skyRadiance(out.clone().setY(0.08).normalize())
      // A vertical window sees ~half sky, ~half ground. Open doorways have no glass.
      const rad = up
        .multiplyScalar(0.3)
        .add(hz.multiplyScalar(0.25))
        .add(groundL.clone().multiplyScalar(0.45))
        .multiplyScalar(p.kind === 0 ? glassT : 1)
      portalL.push(rad)
      this.set(this.portalBase + k * PSTRIDE + 2, rad.r, rad.g, rad.b, p.neighbor)
    })
    // BRE split-flux internally reflected component: flux entering through the room's
    // windows (sky + direct sun), spread over all interior surfaces with multi-bounce gain:
    //   E_irc = Φ·ρ / (A_surfaces·(1 − ρ))
    const rho = 0.5
    const interiorTint = new Color(1.0, 0.93, 0.84) // white walls + wood/textile floors
    // Low skips soft portal shading, but exterior openings still admit daylight.
    // Window flux per room, then pooled across each open-plan group so both sides of an open
    // threshold share one daylight fill (no bounce/dayE seam), the same way the lamps are pooled.
    const roomFlux = this.rooms.map((r) => {
      const flux = new Color(0, 0, 0)
      for (const p of r.portals) {
        if (p.kind === 1) continue
        const A = p.width * p.height * (p.kind === 2 ? p.gain : 1)
        const k = this.portals.indexOf(p)
        flux.add(portalL[k]!.clone().multiplyScalar(Math.PI * A))
        const cos = Math.max(0, -p.normal.dot(sunDir))
        if (sunDir.y > 0)
          flux.add(
            sunColor.clone().multiplyScalar(sunIrradiance * cos * A * (p.kind === 0 ? glassT : 1)),
          )
      }
      return flux
    })
    const groupFlux = new Map<string, Color>()
    const groupSurfaces = new Map<string, number>()
    this.rooms.forEach((r, i) => {
      const key = r.zone.group ?? r.zone.id
      const existing = groupFlux.get(key)
      if (existing) existing.add(roomFlux[i]!)
      else groupFlux.set(key, roomFlux[i]!.clone())
      groupSurfaces.set(key, (groupSurfaces.get(key) ?? 0) + r.surfaces)
    })
    this.rooms.forEach((r, i) => {
      const key = r.zone.group ?? r.zone.id
      const flux = groupFlux.get(key)!
      const surfaces = groupSurfaces.get(key)!
      // Daylight meter for the space: direct flux spread over its surfaces + the multi-bounce part.
      r.dayE = ((flux.r + flux.g + flux.b) / 3 / surfaces) * (1 + rho / (1 - rho))
      const e = flux
        .clone()
        .multiplyScalar(rho / (surfaces * (1 - rho)))
        .multiply(interiorTint)
      this.set(i * ROOM_HEADER_STRIDE + 1, r.portals.length, e.r, e.g, e.b)
    })
    this.writeInteriorPortals()
    this.skyVersion++
    this.markData(affected)
  }

  // ---- data texture --------------------------------------------------------------------------
  // rooms:   [enclosed, lampStart, lampCount, portalStart] [portalCount, dayBounce.rgb]
  //          [coverY, roof, level, skyVisibility] [lampBounce.rgb, ceilingY]
  // lamps:   [pos.xyz, range] [rgb·intensity·on, cosInner] (+ exterior: [spot dir.xyz, cosOuter])
  // portals: [center.xyz, halfW] [normal.xyz, halfH] [radiance.rgb, neighbour] [floorY, mainLamp, gain, kind]
  // active:  [portal index] per spilling window, then [exterior lamp index] per lit exterior lamp
  private portalBase = 0
  private activeBase = 0

  private allocateData() {
    // Members of an open-plan group share one pooled lamp list: write it once and point every
    // member at that range, so each lamp has a single texel that switches update.
    const lampLists = [...new Set(this.rooms.map((r) => r.lamps))]
    const nRoomLamps = lampLists.reduce((s, lamps) => s + lamps.length, 0)
    const nLamps = nRoomLamps + this.exteriorLamps.length
    const texels =
      this.rooms.length * ROOM_HEADER_STRIDE +
      nLamps * 2 +
      this.exteriorLamps.length +
      this.portals.length * PSTRIDE +
      this.portals.length +
      this.exteriorLamps.length +
      4
    const rows = Math.max(1, Math.ceil(texels / DATA_W))
    this.data = new Float32Array(DATA_W * rows * 4)
    const lampBase = this.rooms.length * ROOM_HEADER_STRIDE
    this.portalBase = lampBase + nLamps * 2 + this.exteriorLamps.length
    let lamp = 0
    const listStart = new Map<RoomLamp[], number>()
    for (const lamps of lampLists) {
      listStart.set(lamps, lampBase + lamp * 2)
      for (const l of lamps) {
        this.lampTexel.set(l, lampBase + lamp * 2)
        this.set(lampBase + lamp * 2, l.position.x, l.position.y, l.position.z, l.range)
        this.writeLamp(l)
        lamp++
      }
    }
    this.rooms.forEach((r, i) => {
      const h = i * ROOM_HEADER_STRIDE
      this.set(h, r.enclosed ? 1 : 0, listStart.get(r.lamps)!, r.lamps.length, 0)
      this.set(h + 1, r.portals.length, 0, 0, 0)
      this.set(
        h + 2,
        r.coverY,
        r.coverIsRoof ? 1 : 0,
        this.map.gpuLevel(r.levelIndex),
        r.skyVisibility,
      )
      this.set(h + 3, 0, 0, 0, r.ceilingY)
      const { min } = r.bounds
      const size = r.bounds.getSize(new Vector3())
      this.set(h + 4, min.x, min.y, min.z, Math.min(size.x, size.y, size.z) > 0 ? 1 : 0)
      this.set(h + 5, size.x, size.y, size.z, 0)
    })
    this.writeLampBounce()
    // Exterior lamps after the room lamps — evaluated analytically on outside surfaces.
    const extLampStart = lampBase + lamp * 2
    this.exteriorLamps.forEach((l, i) => {
      const texel = extLampStart + i * EXT_STRIDE
      this.lampTexel.set(l, texel)
      this.set(texel, l.position.x, l.position.y, l.position.z, exteriorLampRange(l))
      this.writeLamp(l)
      // Omni lamps: a cone that takes everything (cos ≥ −1 > −2).
      const spot = l.spot
      if (spot)
        this.set(texel + 2, spot.direction.x, spot.direction.y, spot.direction.z, spot.cosOuter)
      else this.set(texel + 2, 0, -1, 0, -2)
    })
    // Every room's portals contiguous.
    this.portals = this.rooms.flatMap((r) => r.portals)
    let ps = 0
    this.rooms.forEach((r, i) => {
      this.data[i * ROOM_HEADER_STRIDE * 4 + 3] = this.portalBase + ps * PSTRIDE
      ps += r.portals.length
    })
    this.portals.forEach((p, k) => {
      const t = this.portalBase + k * PSTRIDE
      this.set(t, p.center.x, p.center.y, p.center.z, p.width / 2)
      this.set(t + 1, p.normal.x, p.normal.y, p.normal.z, p.height / 2)
      const room = this.rooms[p.room]!
      const main = room.lamps.slice().sort((a, b) => b.intensity - a.intensity)[0]
      this.set(t + 2, 0, 0, 0, p.neighbor)
      this.set(
        t + 3,
        this.levels[room.levelIndex]?.y ?? 0,
        main ? this.lampTexel.get(main)! : -1,
        p.gain,
        p.kind,
      )
    })
    const previous = this.u.data.value as DataTexture
    const tex = new DataTexture(this.data, DATA_W, rows, RGBAFormat, FloatType)
    tex.magFilter = tex.minFilter = NearestFilter
    tex.needsUpdate = true
    this.lightingRevision++
    this.u.data.value = tex
    previous.dispose()
    if (this === daylightRooms) bumpDaylightTextureRevision()
    this.u.portalCount.value = this.portals.length
    this.u.portalBase.value = this.portalBase
    this.u.extLampStart.value = extLampStart
    this.u.extLampCount.value = this.exteriorLamps.length
    this.activeBase = this.portalBase + this.portals.length * PSTRIDE
    this.u.activeBase.value = this.activeBase
    this.writeActiveLists()
  }

  /**
   * The outside is lit only by windows of rooms whose lamp is on and by exterior lamps that are
   * on: list just those, so the per-pixel spill and lantern loops run over nothing by day and
   * over the lit few at night, not over every window of the building.
   */
  private writeActiveLists() {
    let spill = 0
    this.portals.forEach((p, k) => {
      if (p.kind === 1 || p.gain <= 0.01) return
      const room = this.rooms[p.room]
      if (!room?.lamps.some((lamp) => lamp.on && lamp.intensity > 0)) return
      this.set(this.activeBase + spill, k, 0, 0, 0)
      spill++
    })
    let lit = 0
    this.exteriorLamps.forEach((lamp, i) => {
      if (!lamp.on || lamp.intensity <= 0) return
      this.set(this.activeBase + this.portals.length + lit, i, 0, 0, 0)
      lit++
    })
    this.u.spillCount.value = spill
    this.u.extActiveCount.value = lit
  }

  private markData(affected?: Set<number>) {
    this.lightingRevision++
    this.resetGI(affected ?? this.rooms.keys())
    this.markDataTextureDirty()
  }

  private markDataTextureDirty() {
    ;(this.u.data.value as DataTexture).needsUpdate = true
    if (this === daylightRooms) bumpDaylightTextureRevision()
  }

  /** Marks one room's GI probe tile as published in the shader header without resetting other rooms. */
  markRoomGIPublished(roomIndex: number) {
    if (roomIndex < 0 || roomIndex >= this.rooms.length) return
    const slot = (roomIndex * ROOM_HEADER_STRIDE + 5) * 4 + 3
    if (this.data[slot] !== 1) {
      this.data[slot] = 1
      this.markDataTextureDirty()
    }
  }

  /** Resets all rooms' GI probes, or invalidates only the listed room indices. */
  resetGI(roomIndices?: Iterable<number>) {
    if (!roomIndices) {
      this.gi.reset()
      let dirty = false
      for (let i = 0; i < this.rooms.length; i++) {
        const slot = (i * ROOM_HEADER_STRIDE + 5) * 4 + 3
        if (this.data[slot] !== 0) {
          this.data[slot] = 0
          dirty = true
        }
      }
      if (dirty) this.markDataTextureDirty()
      return
    }
    this.gi.invalidateRooms(roomIndices)
  }

  private writeLamp(l: RoomLamp) {
    const exterior = l.candela !== undefined && this.exteriorLamps.includes(l)
    const k = (l.on ? 1 : 0) * (exterior ? Math.min(l.candela!, l.intensity) : l.intensity)
    const cosInner = l.spot ? l.spot.cosInner : -1
    this.set(this.lampTexel.get(l)! + 1, l.color.r * k, l.color.g * k, l.color.b * k, cosInner)
  }

  /**
   * Physically normalized split-flux inter-reflection from lit lamps, pooled per open-plan group
   * and stored in header texel `h3.rgb`. Strictly 0 when all lamps are off; soft-capped at
   * `LAMP_BOUNCE_MAX` so multi-fixture halls keep rich twilight contrast instead of flooding.
   */
  private writeLampBounce() {
    const groupSurfaces = new Map<string, number>()
    for (const r of this.rooms) {
      const key = r.zone.group ?? r.zone.id
      groupSurfaces.set(key, (groupSurfaces.get(key) ?? 0) + r.surfaces)
    }
    const groupBounce = new Map<string, Color>()
    for (const r of this.rooms) {
      const key = r.zone.group ?? r.zone.id
      if (groupBounce.has(key)) continue
      const surfaces = Math.max(groupSurfaces.get(key) ?? r.surfaces, 1)
      const bounce = new Color(0, 0, 0)
      for (const l of r.lamps) {
        if (!l.on || l.intensity <= 0) continue
        const p = 4 * Math.PI * l.intensity
        bounce.r += l.color.r * p
        bounce.g += l.color.g * p
        bounce.b += l.color.b * p
      }
      const scale = ((LAMP_BOUNCE_RHO / (1 - LAMP_BOUNCE_RHO)) * LAMP_BOUNCE_SHARE) / surfaces
      bounce.multiplyScalar(scale)
      const lum = luminance(bounce)
      if (lum > 1e-5) {
        const capped = LAMP_BOUNCE_MAX * (1 - Math.exp(-lum / LAMP_BOUNCE_MAX))
        bounce.multiplyScalar(capped / lum)
      }
      groupBounce.set(key, bounce)
    }
    this.rooms.forEach((r, i) => {
      const b = groupBounce.get(r.zone.group ?? r.zone.id)!
      this.set(i * ROOM_HEADER_STRIDE + 3, b.r, b.g, b.b, r.ceilingY)
    })
  }

  /** Interior portals emit the neighbour room's average radiance: L = E_avg·ρ/π (lamps + daylight). */
  private writeInteriorPortals() {
    const lampGain = this.lampGain.value as number
    this.portals.forEach((p, k) => {
      if (p.kind !== 1) return
      const nb = this.rooms[p.neighbor]!
      const lampCol = new Color(0, 0, 0)
      let full = 0
      for (const l of nb.lamps) {
        lampCol.add(l.color.clone().multiplyScalar(l.on ? l.intensity : 0))
        full += l.intensity * ((l.color.r + l.color.g + l.color.b) / 3)
      }
      const L = lampCol.multiplyScalar((nb.lampE * lampGain) / Math.max(1e-4, full))
      L.add(new Color(1.0, 0.95, 0.88).multiplyScalar(nb.dayE))
      L.multiplyScalar(0.5 / Math.PI)
      this.set(this.portalBase + k * PSTRIDE + 2, L.r, L.g, L.b, p.neighbor)
    })
  }

  private set(texel: number, a: number, b: number, c: number, d: number) {
    this.data.set([a, b, c, d], texel * 4)
  }

  /**
   * Walk every boundary between two room cells (or a room and outside) on each level's grid and
   * cast short horizontal rays against the walls at 0.35 m and 1.6 m: open at both heights = a
   * walkable opening (doorway, arch, open-plan edge). Windows don't count (sills are above 0.35 m).
   * `walk` runs per level while its grid exists; `finish` clusters the samples into openings.
   */
  private *openingSearch(input: RoomSceneInput, ray: Raycaster, previous?: RoomLighting) {
    const doors: { id: string; box: Box3 }[] = []
    const doorHoles: Box3[] = []
    const changedDoorBoxes: Box3[] = []
    const changedDoorMatchBoxes: Box3[] = []
    const prevDoors = previous?.doorCache
    const seenDoorIds = new Set<string>()
    for (const opening of input.openings) {
      if (opening.kind === 'door') {
        const rev = opening.object.userData.roomRevision as number | undefined
        const prev = prevDoors?.get(opening.id)
        let entry: CachedDoorEntry
        if (rev !== undefined && prev && prev.revision === rev) {
          entry = prev
        } else {
          const box = new Box3().setFromObject(opening.object)
          const hole = box.clone().expandByScalar(0.05)
          entry = { id: opening.id, revision: rev, box, hole }
          changedDoorBoxes.push(hole)
          changedDoorMatchBoxes.push(box.clone().expandByScalar(0.25))
          if (prev) {
            changedDoorBoxes.push(prev.hole)
            changedDoorMatchBoxes.push(prev.box.clone().expandByScalar(0.25))
          }
        }
        seenDoorIds.add(opening.id)
        this.doorOrder.push(opening.id)
        this.doorCache.set(opening.id, entry)
        doors.push({ id: entry.id, box: entry.box })
        doorHoles.push(entry.hole)
      }
      yield
    }
    if (prevDoors) {
      for (const [id, prev] of prevDoors) {
        if (!seenDoorIds.has(id)) {
          changedDoorBoxes.push(prev.hole)
          changedDoorMatchBoxes.push(prev.box.clone().expandByScalar(0.25))
        }
      }
    }
    const doorOrderChanged = !previous || !sameRefList(previous.doorOrder, this.doorOrder)
    ray.far = 0.9
    const inputDocWalls = input.documentWalls ?? []
    const documentWallGrid = new DocumentWallGrid(inputDocWalls)
    const wallGrid = new MeshGrid()
    const changedWallBoxes = yield* wallGrid.build(
      input.walls.map((wall) => wall.object),
      previous?.wallGridBoxes,
      this.wallGridBoxes,
    )
    const prevDocBoxes = previous?.docWallBoxes
    const seenDocKeys = new Set<string>()
    for (let i = 0; i < inputDocWalls.length; i++) {
      const wall = inputDocWalls[i]!
      const docKey = `${wall.levelIndex}|${wall.id}`
      const rev = wall.revision
      seenDocKeys.add(docKey)
      const prev = prevDocBoxes?.get(docKey)
      if (prev && prev.revision === rev) {
        this.docWallBoxes.set(docKey, prev)
      } else {
        const box = documentWallWorldBox(wall)
        this.docWallBoxes.set(docKey, { revision: rev, box })
        changedWallBoxes.push(box)
        if (prev) changedWallBoxes.push(prev.box)
      }
    }
    if (prevDocBoxes) {
      for (const [docKey, prev] of prevDocBoxes) {
        if (!seenDocKeys.has(docKey)) changedWallBoxes.push(prev.box)
      }
    }
    const canFastSkipTiles =
      !!previous && changedWallBoxes.length <= 64 && changedDoorBoxes.length <= 64
    const samples = new Map<string, OpeningSamples>()
    const sampleSources = new Map<string, OpeningSamples[]>()
    const v = new Vector3()
    const dirV = new Vector3()

    const mergeSamples = (list: OpeningSamples[]) => {
      for (const sample of list) {
        const key = `${sample.level}|${sample.a}|${sample.b}`
        const existing = samples.get(key)
        if (existing) {
          existing.pts.push(...sample.pts)
          existing.facing.push(...sample.facing)
          sampleSources.get(key)!.push(sample)
        } else {
          samples.set(key, { ...sample, pts: [...sample.pts], facing: [...sample.facing] })
          sampleSources.set(key, [sample])
        }
      }
    }
    const enclosureMaskOf = (roomIds: readonly number[]) => {
      let mask = ''
      for (let i = 0; i < roomIds.length; i++) {
        mask += this.rooms[roomIds[i]! - 1]?.enclosed ? '1' : '0'
      }
      return mask
    }
    const walk = function* (this: RoomLighting, tile: TileCells): Generator<void> {
      const { cells, stride, i0, j0, x0, z0, ci0, cj0, level: l } = tile
      // The tile lies in its building's turned frame: points and directions go back to the world.
      const [cos, sin] = tile.turn
      const floorY = this.levels[l]?.y ?? 0
      const address = `${l}|${Math.round(x0 / CELL) + i0}|${Math.round(z0 / CELL) + j0}`
      const cached = previous?.openingTiles.get(address)
      if (
        canFastSkipTiles &&
        tile.revision &&
        cached &&
        cached.strip === tile.revision &&
        cached.floorY === floorY &&
        cached.cos === cos &&
        cached.sin === sin &&
        cached.enclosureMask === enclosureMaskOf(cached.roomIds) &&
        !intersectsAnyBox(cached.box, changedWallBoxes) &&
        !intersectsAnyBox(cached.box, changedDoorBoxes)
      ) {
        mergeSamples(cached.samples)
        this.openingTiles.set(address, cached)
        this.reusedOpeningTiles++
        return
      }
      const corners = [
        [x0 + tile.i0 * CELL - 0.5, z0 + tile.j0 * CELL - 0.5],
        [x0 + (tile.i0 + TILE) * CELL + 0.5, z0 + (tile.j0 + TILE) * CELL + 0.5],
      ]
      const box = new Box3()
      for (const mx of [corners[0]![0]!, corners[1]![0]!])
        for (const mz of [corners[0]![1]!, corners[1]![1]!])
          box.expandByPoint(new Vector3(mx * cos - mz * sin, floorY, mx * sin + mz * cos))
      const nearby = wallGrid.near(
        box.min.x,
        box.min.z,
        box.max.x,
        box.max.z,
        floorY + 0.35,
        floorY + 1.6,
      )
      box.min.y = floorY + 0.35
      box.max.y = floorY + 1.6
      const documentWalls = documentWallGrid.near(box)
      const localDoors = doorHoles.filter((hole) => hole.intersectsBox(box))
      const roomIdSet = new Set<number>()
      if (tile.uniform) {
        roomIdSet.add(cells[j0 * stride + i0]!)
        for (let k = 0; k < TILE; k++) {
          roomIdSet.add(cells[(j0 + k) * stride + i0 + TILE]!)
          roomIdSet.add(cells[(j0 + TILE) * stride + i0 + k]!)
        }
      } else
        for (let j = j0; j <= j0 + TILE; j++)
          for (let i = i0; i <= i0 + TILE; i++) roomIdSet.add(cells[j * stride + i]!)
      const roomIds = [...roomIdSet]
      const enclosureMask = enclosureMaskOf(roomIds)
      const enclosureKey = roomIds.map((id) => [id, !!this.rooms[id - 1]?.enclosed])
      const key = JSON.stringify([
        floorY,
        cos,
        sin,
        enclosureKey,
        nearby.map((mesh) => mesh.userData.roomRevision ?? mesh.uuid),
        documentWalls.map((wall) => wall.revision),
        localDoors.map((hole) => [hole.min.toArray(), hole.max.toArray()]),
      ])
      if (tile.revision && cached?.strip === tile.revision && cached.key === key) {
        mergeSamples(cached.samples)
        this.openingTiles.set(address, cached)
        this.reusedOpeningTiles++
        return
      }
      this.testedOpeningTiles++
      const tileSamples = new Map<string, OpeningSamples>()
      const visit = (i: number, j: number, axis: 'x' | 'z') => {
        const di = axis === 'x' ? 1 : 0
        const dj = axis === 'z' ? 1 : 0
        if ((axis === 'x' ? cj0 + j : ci0 + i) % 2) return // every 2nd cell along the edge (0.2 m)
        const A = cells[j * stride + i]!
        const B = cells[(j + dj) * stride + i + di]!
        if (A === B) return
        const a = A ? A - 1 : -1
        const b = B ? B - 1 : -1
        // Outside openings only from enclosed rooms.
        if (a < 0 && !this.rooms[b]!.enclosed) return
        if (b < 0 && !this.rooms[a]!.enclosed) return
        const mx = x0 + (i + 0.5 + di * 0.5) * CELL
        const mz = z0 + (j + 0.5 + dj * 0.5) * CELL
        const x = mx * cos - mz * sin
        const z = mx * sin + mz * cos
        dirV.set(di * cos - dj * sin, 0, di * sin + dj * cos)
        for (const h of [0.35, 1.6]) {
          v.set(x, floorY + h, z).addScaledVector(dirV, -0.45)
          ray.set(v, dirV)
          // A doorway is open whatever wall-attached geometry crosses it (finishes, trims).
          const near = wallGrid.near(
            Math.min(v.x, v.x + dirV.x * 0.9),
            Math.min(v.z, v.z + dirV.z * 0.9),
            Math.max(v.x, v.x + dirV.x * 0.9),
            Math.max(v.z, v.z + dirV.z * 0.9),
            v.y,
            v.y,
          )
          const blocked =
            documentWallBlocks(ray, documentWalls, localDoors) ||
            blocksOpening(ray, near, localDoors)
          if (blocked) return
        }
        // Normalise so key/direction are from the lower room id (outside = last).
        const lo = a < 0 ? b : b < 0 ? a : Math.min(a, b)
        const hi = lo === a ? b : a
        const dir = lo === a ? 1 : -1
        const key = `${l}|${lo}|${hi}`
        let s = tileSamples.get(key)
        if (!s) {
          s = { a: lo, b: hi, pts: [], facing: [], level: l }
          tileSamples.set(key, s)
        }
        s.pts.push(new Vector3(x, floorY, z))
        s.facing.push(dirV.clone().multiplyScalar(dir))
      }
      // Each edge belongs to the tile of the cell before it. A uniform tile has none inside: only
      // its borders with the next tiles can hold one.
      const iEnd = i0 + TILE
      const jEnd = j0 + TILE
      if (tile.uniform) {
        for (let j = j0; j < jEnd; j++) {
          visit(iEnd - 1, j, 'x')
        }
        for (let i = i0; i < iEnd; i++) {
          visit(i, jEnd - 1, 'z')
        }
      } else
        for (let j = j0; j < jEnd; j++)
          for (let i = i0; i < iEnd; i++) {
            visit(i, j, 'x')
            visit(i, j, 'z')
            if (i % 8 === 0) yield
          }
      const list = [...tileSamples.values()]
      mergeSamples(list)
      this.openingTiles.set(address, {
        strip: tile.revision,
        key,
        samples: list,
        floorY,
        cos,
        sin,
        box,
        roomIds,
        enclosureMask,
      })
      yield
    }

    const finish = function* (this: RoomLighting): Generator<void, Opening[]> {
      const openings: Opening[] = []
      // Boundary samples a step apart along an edge belong to one opening. Off the grid axes (a
      // rotated building) the edge is a staircase of cells, so adjacency is by distance.
      const gap = Math.max(0.45, CELL * 3)
      const canReusePairs = !doorOrderChanged && changedDoorMatchBoxes.length <= 64
      for (const [pairKey, s] of samples) {
        yield
        const sources = sampleSources.get(pairKey)!
        const floorY = this.levels[s.level]?.y ?? 0
        const aCeilingY = this.rooms[s.a]!.ceilingY
        const bCeilingY = s.b >= 0 ? this.rooms[s.b]!.ceilingY : undefined
        const cachedPair = previous?.openingPairCache.get(pairKey)
        if (
          canReusePairs &&
          cachedPair &&
          cachedPair.floorY === floorY &&
          cachedPair.aCeilingY === aCeilingY &&
          cachedPair.bCeilingY === bCeilingY &&
          sameRefList(cachedPair.sources, sources) &&
          (cachedPair.bounds.isEmpty() ||
            !intersectsAnyBox(cachedPair.bounds, changedDoorMatchBoxes))
        ) {
          for (const op of cachedPair.openings) openings.push(op)
          this.openingPairCache.set(pairKey, cachedPair)
          this.reusedOpeningPairs++
          continue
        }
        this.recomputedOpeningPairs++
        const pairOpenings: Opening[] = []
        const pairBounds = new Box3()
        const order = s.pts.map((_, k) => k).sort((p, q) => s.pts[p]!.x - s.pts[q]!.x)
        const seen = new Uint8Array(order.length)
        for (let seed = 0; seed < order.length; seed++) {
          if (seen[seed]) continue
          seen[seed] = 1
          const members: number[] = []
          const queue = [seed]
          while (queue.length) {
            const k = queue.pop()!
            const p = s.pts[order[k]!]!
            members.push(order[k]!)
            for (const step of [-1, 1]) {
              for (let m = k + step; m >= 0 && m < order.length; m += step) {
                const q = s.pts[order[m]!]!
                if (Math.abs(q.x - p.x) > gap) break
                if (seen[m] || Math.hypot(q.x - p.x, q.z - p.z) > gap) continue
                seen[m] = 1
                queue.push(m)
              }
            }
          }
          if (members.length < 3) continue // < 0.5 m
          const op = this.openingFromRun(members, s, doors)
          pairBounds.expandByPoint(new Vector3(op.center.x, floorY + 1, op.center.z))
          pairOpenings.push(op)
          openings.push(op)
        }
        this.openingPairCache.set(pairKey, {
          sources,
          floorY,
          aCeilingY,
          bCeilingY,
          bounds: pairBounds,
          openings: pairOpenings,
        })
      }
      return openings
    }
    return { walk: walk.bind(this), finish: finish.bind(this) }
  }

  /** One opening from its boundary samples: measured along their own line, facing room b. */
  private openingFromRun(
    members: number[],
    s: OpeningSamples,
    doors: { id: string; box: Box3 }[],
  ): Opening {
    const run = members.map((k) => s.pts[k]!)
    const c = run.reduce((acc, p) => acc.add(p), new Vector3()).multiplyScalar(1 / run.length)
    // Principal direction of the samples (2×2 covariance in XZ).
    let xx = 0
    let xz = 0
    let zz = 0
    for (const p of run) {
      const dx = p.x - c.x
      const dz = p.z - c.z
      xx += dx * dx
      xz += dx * dz
      zz += dz * dz
    }
    const angle = 0.5 * Math.atan2(2 * xz, xx - zz)
    const tangent = new Vector3(Math.cos(angle), 0, Math.sin(angle))
    let lo = Number.POSITIVE_INFINITY
    let hi = Number.NEGATIVE_INFINITY
    for (const p of run) {
      const t = (p.x - c.x) * tangent.x + (p.z - c.z) * tangent.z
      lo = Math.min(lo, t)
      hi = Math.max(hi, t)
    }
    c.addScaledVector(tangent, (lo + hi) / 2)
    const width = hi - lo + 2 * CELL
    const facing = members.reduce((acc, k) => acc.add(s.facing[k]!), new Vector3())
    const normal = new Vector3(-tangent.z, 0, tangent.x)
    if (normal.dot(facing) < 0) normal.negate()
    const roomA = this.rooms[s.a]!
    const roomB = s.b >= 0 ? this.rooms[s.b] : undefined
    const floorY = this.levels[s.level]?.y ?? 0
    // Door in this opening? → its height + state. Otherwise floor to the lower ceiling.
    const door = doors.find((d) =>
      d.box
        .clone()
        .expandByScalar(0.25)
        .containsPoint(c.clone().setY(floorY + 1)),
    )
    const ceil = Math.min(roomA.ceilingY, roomB?.ceilingY ?? roomA.ceilingY)
    const height = door
      ? Math.min(door.box.max.y - floorY, ceil - floorY)
      : Math.max(1.9, ceil - floorY)
    return {
      a: s.a,
      b: s.b,
      center: c.setY(floorY + height / 2),
      normal,
      width: door ? Math.min(width, door.box.getSize(new Vector3()).length()) : width,
      height,
      doorId: door?.id,
    }
  }

  // ---- TSL ---------------------------------------------------------------------------------

  /** Room index (−1 outside) at a world-space position (live heights). */
  roomAtNode = Fn(([p]: [N]) => this.map.roomAtNode(p))

  /**
   * The room a surface faces, probed off it along its normal: 30 cm sideways, 18 cm up or down.
   * Sideways it must clear a wall from inside it: a shutter, a door leaf or a pane set half-way
   * into a 30 cm wall looks out past the wall's face, not into the cells along it, where a wall
   * off the grid axes reads as room and outside in turn. One node per material: its lighting and
   * its exterior mask share the lookup.
   */
  probeRoomNode(): N {
    return this.roomAtNode(positionWorld.add(normalWorld.mul(vec3(0.3, 0.18, 0.3))))
  }

  /** E' = Emax·(1 − e^(−E/Emax)), on luminance, hue kept — near-field hot spots compress, never blow out. */
  private softClampLamps(e: N): N {
    const L = dot(e, vec3(0.2126, 0.7152, 0.0722)).max(1e-5)
    const Lc = this.lampMaxE.mul(float(1).sub(L.div(this.lampMaxE).negate().exp()))
    return e.mul(Lc.div(L))
  }

  /**
   * Dollhouse / roofless views: an enclosed room is open to the sky when the camera is above its
   * topmost cover and that cover is hidden from there: a ceiling (hidden from above), or anything
   * once its level is focused (the levels over it hidden). From inside, under the cover, the room
   * stays enclosed whatever is focused: it must not take the full sky on top of its windows.
   * `h2` is the room's third header texel: [coverY, roof, level, 0]; `level` its level's
   * [th, entryOffset, offset, flags] (flag 1: focused).
   */
  private openToSky(h2: N, level: N): N {
    const focused = level.w.mod(2).greaterThan(0.5)
    return this.gi.capturing
      .lessThan(0.5)
      .and(this.cameraY.sub(level.z).greaterThan(h2.x).and(h2.y.lessThan(0.5).or(focused)))
  }

  private texel(i: N): N {
    const idx = int(i)
    return this.u.data.load(ivec2(idx.mod(DATA_W), idx.div(DATA_W))).setUpdateMatrix(false)
  }

  /**
   * vec4(irradiance, enclosure):
   *  irradiance — lamp + portal + bounce diffuse irradiance (linear)
   *  enclosure  — multiplier for the sky IBL (1 outdoors, `indoorEnv` in enclosed rooms)
   */
  lightingNode = Fn(([probeRoom]: [N], builder?: N) => {
    const room = int(probeRoom).toVar()
    const irr = vec3(0).toVar()
    const enclosure = float(1).toVar()
    If(room.greaterThanEqual(0), () => {
      const h0 = this.texel(room.mul(ROOM_HEADER_STRIDE))
      const h1 = this.texel(room.mul(ROOM_HEADER_STRIDE).add(1))
      const h2 = this.texel(room.mul(ROOM_HEADER_STRIDE).add(2))
      const h3 = this.texel(room.mul(ROOM_HEADER_STRIDE).add(3))
      const level = this.map.levelTexel1(h2.z)
      If(h0.x.greaterThan(0.5).and(this.openToSky(h2, level).not()), () => {
        // Sealed blind rooms (no portals, `h2.w === 0`) receive zero outdoor sky IBL.
        // Enclosed rooms with portals dim smoothly with `skyVisibility` (`0.85 → 1.0`) so
        // doorway-connected corridors stay neutral instead of collapsing to pitch-black voids.
        const skyScale = select(h1.x.greaterThan(0.5), mix(float(0.85), float(1.0), h2.w), h2.w)
        enclosure.assign(this.indoorEnv.mul(skyScale))
      })
      // Shade in assembled space so exploded floors stay lit exactly as when stacked.
      const P = positionWorld.sub(vec3(0, level.z, 0))
      const Nw = normalWorld
      // Lamps: windowed inverse-square with sculpted wrap (0.78·N·L + 0.22) and architectural
      // downward fixture distribution (tapers direct uplight above the fixture so ceiling slabs
      // don't blow out), plus physically normalized split-flux room bounce (`h3.rgb`) modulated by
      // normal Y (ceilings catch soft upward bounce, floors stay grounded).
      const lampIrr = vec3(0).toVar()
      Loop({ start: int(0), end: int(h0.z), type: 'int', condition: '<' }, ({ i }: N) => {
        const a = this.texel(int(h0.y).add(i.mul(2)))
        const c = this.texel(int(h0.y).add(i.mul(2)).add(1))
        const L = a.xyz.sub(P)
        const d2 = dot(L, L)
        const d = max(d2.sqrt(), 1e-4)
        const Ldir = L.div(d)
        const win = clamp(float(1).sub(d.div(a.w).pow(4)), 0, 1).pow(2)
        const atten = win.div(max(d2, LAMP_MIN_D2))
        const wrap = max(dot(Nw, Ldir).mul(0.78).add(0.22), 0)
        // Architectural fixtures emit mainly down & sideways: attenuate direct light thrown up onto
        // the ceiling slab right above the lamp (`Ldir.y < 0` when fragment is above the fixture).
        const downDist = mix(float(1.0), float(0.22), smoothstep(0.05, 0.55, Ldir.y.negate()))
        lampIrr.addAssign(c.xyz.mul(atten).mul(wrap).mul(downDist))
      })
      const bounceDir = Nw.y.mul(-0.35).add(0.85)
      const gridMin = this.texel(room.mul(ROOM_HEADER_STRIDE).add(4))
      const gridSize = this.texel(room.mul(ROOM_HEADER_STRIDE).add(5))
      const useGrid = this.gi.published
        .greaterThan(0)
        .and(this.gi.presented.greaterThan(0))
        .and(gridSize.w.greaterThan(0.5))
        .and(h0.x.greaterThan(0.5))
        .and(h2.w.greaterThan(0))
        .and(this.openToSky(h2, level).not())
        .and(gridMin.w.greaterThan(0))
        .and(P.y.greaterThanEqual(gridMin.y.sub(0.02)))
        .and(P.y.lessThanEqual(h3.w.add(0.02)))
        .and(this.gi.capturing.lessThan(0.5))
      const probesEnabled = builder?.context?.roomProbesEnabled !== false
      const weight = probesEnabled
        ? select(
            useGrid,
            select(room.equal(this.gi.lastPublished), this.gi.blend, float(1)),
            float(0),
          )
        : float(0)
      const analytical = float(1).sub(weight).mul(this.gi.capturing.oneMinus())
      const daylightBounceGain = this.bounceGain.mul(Nw.y.mul(-0.2).add(1)).mul(analytical)
      lampIrr.addAssign(h3.xyz.mul(bounceDir).mul(analytical))
      lampIrr.assign(this.softClampLamps(lampIrr))
      irr.addAssign(lampIrr.mul(this.lampGain).mul(this.lampView))

      // Window portals: Lambertian rectangle, approximated as a disk of equal area
      // E = L·A·cosθe·cosθr / (π·d² + A) — finite at the glass, physically-shaped falloff.
      const portalIrr = vec3(0).toVar()
      const patchIrr = vec3(0).toVar()
      const fade = vec3(0).toVar()
      const fadeEnc = float(0).toVar()
      Loop({ start: int(0), end: int(h1.x), type: 'int', condition: '<' }, ({ i }: N) => {
        const base = int(h0.w).add(i.mul(PSTRIDE))
        const a = this.texel(base)
        const b = this.texel(base.add(1))
        const c = this.texel(base.add(2))
        const m = this.texel(base.add(3))
        const isWindow = m.w.lessThan(0.5)
        const isInterior = m.w.greaterThan(0.5).and(m.w.lessThan(1.5))
        // Openings (kind 1/2) belong to the soft room map; door state lives in m.z.
        const gain = m.z.mul(select(isWindow, float(1), this.softRooms))
        const toP = P.sub(a.xyz)
        // Clamp the sample point onto the window rectangle → wide windows light wide areas.
        const right = normalize(vec3(b.z.negate(), 0, b.x))
        const along = clamp(dot(toP, right), a.w.negate(), a.w)
        const up = clamp(toP.y, b.w.negate(), b.w)
        const q = a.xyz.add(right.mul(along)).add(vec3(0, up, 0))
        const v = P.sub(q)
        const d2 = max(dot(v, v), 1e-4)
        const dir = v.div(d2.sqrt())
        const cosE = max(dot(b.xyz, dir), 0)
        const cosR = max(dot(Nw, dir.negate()).mul(0.8).add(0.2), 0)
        const A = a.w.mul(b.w).mul(4)
        portalIrr.addAssign(c.xyz.mul(A).mul(cosE).mul(cosR).div(d2.mul(Math.PI).add(A)).mul(gain))
        // Threshold crossfade: within 0.6 m of an interior opening, room-wide terms fade towards
        // the neighbour's — w = ½·(1−t)/(1+t).
        const dp = dot(P.sub(a.xyz), b.xyz)
        const lateral = abs(dot(P.sub(a.xyz), right)).sub(a.w)
        const vertical = abs(P.y.sub(a.y)).sub(b.w)
        const t = clamp(dp.div(0.6), 0, 1)
        const w = float(0.5)
          .mul(float(1).sub(t))
          .div(float(1).add(t))
          .mul(smoothstep(0.3, 0.0, lateral))
          .mul(smoothstep(0.3, 0.0, vertical))
          .mul(float(1).sub(abs(dot(Nw, b.xyz)).mul(0.5)))
          .mul(
            select(
              isInterior.and(dp.greaterThan(-0.05)).and(dp.lessThan(0.6)),
              m.z.mul(this.softRooms),
              float(0),
            ),
          )
        If(w.greaterThan(0.001), () => {
          const nb = int(c.w)
          const g0 = this.texel(nb.mul(ROOM_HEADER_STRIDE))
          const g1 = this.texel(nb.mul(ROOM_HEADER_STRIDE).add(1))
          const g2 = this.texel(nb.mul(ROOM_HEADER_STRIDE).add(2))
          const g3 = this.texel(nb.mul(ROOM_HEADER_STRIDE).add(3))
          const nbLamps = vec3(0).toVar()
          Loop({ start: int(0), end: int(g0.z), type: 'int', condition: '<' }, ({ i: j }: N) => {
            const la = this.texel(int(g0.y).add(j.mul(2)))
            const lc = this.texel(int(g0.y).add(j.mul(2)).add(1))
            const L = la.xyz.sub(P)
            const ld2 = dot(L, L)
            const ld = max(ld2.sqrt(), 1e-4)
            const Ldir = L.div(ld)
            const lwin = clamp(float(1).sub(ld.div(la.w).pow(4)), 0, 1).pow(2)
            const downDist = mix(float(1.0), float(0.22), smoothstep(0.05, 0.55, Ldir.y.negate()))
            nbLamps.addAssign(
              lc.xyz
                .mul(lwin.div(max(ld2, LAMP_MIN_D2)))
                .mul(max(dot(Nw, Ldir).mul(0.78).add(0.22), 0))
                .mul(downDist),
            )
          })
          nbLamps.addAssign(g3.xyz.mul(bounceDir).mul(analytical))
          nbLamps.assign(this.softClampLamps(nbLamps))
          const lamps = this.lampGain.mul(this.lampView)
          const mine = lampIrr.mul(lamps).add(h1.yzw.mul(daylightBounceGain))
          const theirs = nbLamps.mul(lamps).add(g1.yzw.mul(daylightBounceGain))
          fade.addAssign(theirs.sub(mine).mul(w))
          const nbLevel = this.map.levelTexel1(g2.z)
          const nbSkyScale = select(g1.x.greaterThan(0.5), mix(float(0.85), float(1.0), g2.w), g2.w)
          fadeEnc.addAssign(
            select(
              g0.x.greaterThan(0.5).and(this.openToSky(g2, nbLevel).not()),
              this.indoorEnv.mul(nbSkyScale),
              float(1),
            )
              .sub(enclosure)
              .mul(w),
          )
        })
        // Sky patch: the window shape projected onto the room from a virtual sky source up and
        // out from the window (wide penumbra) — the soft light rectangle on the floor/wall that
        // shaded façades still get on a bright day.
        const S = a.xyz.sub(b.xyz.mul(2.2)).add(vec3(0, b.w.mul(2).add(1.6), 0))
        const dS = P.sub(S)
        const den = dot(dS, b.xyz)
        const tS = dot(a.xyz.sub(S), b.xyz).div(den)
        const X = S.add(dS.mul(tS))
        const softS = float(0.22)
        const inS = smoothstep(a.w.add(softS), a.w.sub(softS), abs(dot(X.sub(a.xyz), right))).mul(
          smoothstep(b.w.add(softS), b.w.sub(softS), abs(X.y.sub(a.y))),
        )
        const okS = den.greaterThan(0).and(tS.lessThan(1)).and(tS.greaterThan(0))
        const ds2 = max(dot(dS, dS), 0.25)
        const cosS = max(dot(Nw, dS.negate().div(ds2.sqrt())), 0)
        patchIrr.addAssign(
          select(okS.and(isWindow), c.xyz.mul(inS).mul(cosS).mul(A).div(ds2), vec3(0)),
        )
      })
      irr.addAssign(fade)
      enclosure.addAssign(fadeEnc)
      irr.addAssign(patchIrr.mul(this.skyPatch).mul(this.portalGain).mul(Math.PI))
      irr.addAssign(portalIrr.mul(this.portalGain).mul(Math.PI))
      // Internally reflected component: near-uniform fill; ceilings catch a bit more (light
      // arrives mostly from the sunlit floor), floors a bit less.
      irr.addAssign(h1.yzw.mul(daylightBounceGain))
      if (probesEnabled)
        If(useGrid, () => {
          const bentNormal = (
            builder?.context as { getBentNormal?: (b: N) => N | null } | undefined
          )?.getBentNormal?.(builder)
          irr.addAssign(
            this.gi
              .irradiance(room, P, Nw, gridMin.xyz, gridSize.xyz, bentNormal ?? Nw)
              .mul(weight),
          )
        })
    })
    return vec4(irr, enclosure)
  })

  /**
   * Local indoor specular environment radiance (added to `builder.context.radiance` only — never
   * `iblIrradiance` — via `DaylightRoomEnvironmentNode`). Gives metals, car paint, chrome, and
   * interior glass physically grounded reflections inside enclosed rooms even when `skyVisibility`
   * is 0 (blind underground rooms):
   *  1. Analytic roughness-widened specular highlights from the room's lit lamps;
   *  2. Directional reflections of daylight/neighbour portals;
   *  3. A synthetic room-box vertical gradient (bright ceiling, mid walls, dark grounded floor)
   *     driven strictly by the room's own actual irradiance (bounce + lit lamps).
   */
  roomSpecularNode = Fn(([probeRoom, rough]: [N, N]) => {
    const room = int(probeRoom).toVar()
    const spec = vec3(0).toVar()
    If(room.greaterThanEqual(0), () => {
      const h0 = this.texel(room.mul(ROOM_HEADER_STRIDE))
      const h1 = this.texel(room.mul(ROOM_HEADER_STRIDE).add(1))
      const h2 = this.texel(room.mul(ROOM_HEADER_STRIDE).add(2))
      const h3 = this.texel(room.mul(ROOM_HEADER_STRIDE).add(3))
      const level = this.map.levelTexel1(h2.z)
      If(h0.x.greaterThan(0.5).and(this.openToSky(h2, level).not()), () => {
        const P = positionWorld.sub(vec3(0, level.z, 0))
        const N = normalWorld
        const V = normalize(cameraPosition.sub(positionWorld))
        const R = reflect(V.negate(), N)
        const r = clamp(rough, 0.04, 1.0)
        const r2 = r.mul(r)

        // 1. Analytic roughness-widened GGX highlights from the room's lit lamps + lamp energy sum.
        const lampSpec = vec3(0).toVar()
        const lampAmbient = vec3(0).toVar()
        const aSpec = clamp(r2.add(0.06), 0.06, 0.95)
        const a2 = aSpec.mul(aSpec)
        Loop({ start: int(0), end: int(h0.z), type: 'int', condition: '<' }, ({ i }: N) => {
          const a = this.texel(int(h0.y).add(i.mul(2)))
          const c = this.texel(int(h0.y).add(i.mul(2)).add(1))
          const L = a.xyz.sub(P)
          const d2 = dot(L, L)
          const d = max(d2.sqrt(), 1e-4)
          const Ldir = L.div(d)
          const win = clamp(float(1).sub(d.div(a.w).pow(4)), 0, 1).pow(2)
          const atten = win.div(max(d2, LAMP_MIN_D2))
          const downDist = mix(float(1.0), float(0.22), smoothstep(0.05, 0.55, Ldir.y.negate()))
          lampAmbient.addAssign(c.xyz.mul(atten).mul(downDist))
          // `specRoughFade` zeroes `lampSpec` at roughness >= 0.68; skip GGX lobe math for matte surfaces.
          If(r.lessThan(0.68), () => {
            const NdotL = max(dot(N, Ldir), 0)
            const Hvec = Ldir.add(V)
            const Hlen = max(dot(Hvec, Hvec).sqrt(), 1e-4)
            const H = Hvec.div(Hlen)
            const NdotH = max(dot(N, H), 0)
            const denom = NdotH.mul(NdotH).mul(a2.sub(1)).add(1)
            const ndf = a2.div(max(denom.mul(denom).mul(Math.PI), 1e-4))
            const lobe = ndf.mul(NdotL).div(aSpec.mul(2.0).add(1.0))
            lampSpec.addAssign(c.xyz.mul(atten).mul(downDist).mul(lobe))
          })
        })

        // Fade analytic GGX on satin/matte wood, plaster & ceilings so lamps only glint on glossy
        // and metallic surfaces (cars, chrome, marble, glass) without ceiling/floor specular blobs.
        const lampsGain = this.lampGain.mul(this.lampView)
        const specRoughFade = smoothstep(0.68, 0.2, r)
        const ceilingSpecMask = float(1).sub(smoothstep(-0.35, -0.75, N.y))
        const specRaw = lampSpec.mul(lampsGain).mul(0.45).mul(specRoughFade).mul(ceilingSpecMask)
        const specL = dot(specRaw, vec3(0.2126, 0.7152, 0.0722)).max(1e-5)
        const specCap = float(5.0).mul(float(1).sub(specL.div(5.0).negate().exp()))
        spec.addAssign(specRaw.mul(specCap.div(specL)))

        // 2. Directional specular reflections of exterior windows and bright interior portals.
        const portalEnv = vec3(0).toVar()
        const coneExp = mix(float(12.0), float(1.5), r)
        Loop({ start: int(0), end: int(h1.x), type: 'int', condition: '<' }, ({ i }: N) => {
          const base = int(h0.w).add(i.mul(PSTRIDE))
          const a = this.texel(base)
          const b = this.texel(base.add(1))
          const c = this.texel(base.add(2))
          const m = this.texel(base.add(3))
          const isWindow = m.w.lessThan(0.5)
          const gain = m.z.mul(select(isWindow, float(1), this.softRooms))
          const toWin = a.xyz.sub(P)
          const d2 = max(dot(toWin, toWin), 0.5)
          const Wdir = toWin.div(d2.sqrt())
          const align = max(dot(R, Wdir), 1e-4)
          const facing = max(dot(b.xyz, Wdir.negate()), 0)
          const A = a.w.mul(b.w).mul(4)
          const wSpec = pow(align, coneExp).mul(facing).mul(A).div(d2.mul(Math.PI).add(A))
          portalEnv.addAssign(c.xyz.mul(wSpec).mul(gain))
        })
        spec.addAssign(portalEnv.mul(this.portalGain).mul(1.0))

        // 3. Synthetic room-box vertical gradient (bright ceiling, mid walls, dark floor) scaled
        // strictly by the room's own actual irradiance (split-flux daylight bounce + normalized
        // lit-lamp bounce `h3.xyz`).
        const lampEnvIrr = this.softClampLamps(lampAmbient.add(h3.xyz)).mul(lampsGain)
        const roomIrr = h1.yzw.mul(this.bounceGain).add(lampEnvIrr)
        const horizon = smoothstep(-0.35, 0.55, R.y)
        const boxGrad = mix(mix(float(0.24), float(1.45), horizon), float(0.75), r2)
        const boxTint = mix(vec3(0.88, 0.9, 0.94), vec3(1.04, 1.01, 0.96), horizon)
        const envWeight = mix(float(0.95), float(0.45), smoothstep(0.55, 0.92, r))
        spec.addAssign(roomIrr.div(Math.PI).mul(boxGrad).mul(boxTint).mul(envWeight))
      })
    })
    return spec
  })

  /**
   * Light thrown *out* of lit rooms through their windows onto exterior surfaces (ground,
   * terraces, balconies, reveals). Two terms per exterior portal:
   *  - gobo: the room's main lamp projected through the window rectangle — the crisp,
   *    window-shaped pool on a lawn at night (exact for an unoccluded point lamp)
   *  - glow: the pane as a soft area emitter (lamp-lit room radiance), for the halo
   * Receivers below the window's storey floor − 0.18 m get nothing, so upper windows can't
   * project through slabs onto the ground.
   */
  exteriorSpillNode = Fn(([P, Nw]: [N, N]) => {
    const total = vec3(0).toVar()
    Loop({ start: int(0), end: this.u.spillCount, type: 'int', condition: '<' }, ({ i }: N) => {
      const portal = int(this.texel(this.u.activeBase.add(i)).x)
      const base = this.u.portalBase.add(portal.mul(PSTRIDE))
      const a = this.texel(base)
      const b = this.texel(base.add(1))
      const m = this.texel(base.add(3))
      const isInterior = m.w.greaterThan(0.5).and(m.w.lessThan(1.5))
      const gain = m.z.mul(select(m.w.lessThan(0.5), float(1), this.softRooms))
      If(
        P.y
          .greaterThan(m.x.sub(0.18))
          .and(m.y.greaterThanEqual(0))
          .and(isInterior.not())
          .and(gain.greaterThan(0.01)),
        () => {
          const lampPos = this.texel(int(m.y)).xyz
          const lampCol = this.texel(int(m.y).add(1)).xyz
          const out = b.xyz.negate()
          const right = normalize(vec3(b.z.negate(), 0, b.x))
          // gobo: intersect lamp→P with the window plane
          const d = P.sub(lampPos)
          const denom = dot(d, out)
          const t = dot(a.xyz.sub(lampPos), out).div(denom)
          const X = lampPos.add(d.mul(t))
          const lx = abs(dot(X.sub(a.xyz), right))
          const ly = abs(X.y.sub(a.y))
          const soft = float(0.06)
          const inRect = smoothstep(a.w.add(soft), a.w.sub(soft), lx).mul(
            smoothstep(b.w.add(soft), b.w.sub(soft), ly),
          )
          const valid = denom.greaterThan(0).and(t.lessThan(1)).and(t.greaterThan(0))
          const d2 = max(dot(d, d), 0.04)
          const cosR = max(dot(Nw, d.negate().div(d2.sqrt())), 0)
          const gobo = select(valid, inRect.mul(cosR).div(d2), float(0))
          // glow: pane as a soft emitter
          const toP = P.sub(a.xyz)
          const q = a.xyz
            .add(right.mul(clamp(dot(toP, right), a.w.negate(), a.w)))
            .add(vec3(0, clamp(toP.y, b.w.negate(), b.w), 0))
          const v = P.sub(q)
          const e2 = max(dot(v, v), 1e-3)
          const dir = v.div(e2.sqrt())
          const A = a.w.mul(b.w).mul(4)
          const glow = max(dot(out, dir), 0)
            .mul(max(dot(Nw, dir.negate()), 0))
            .mul(A)
            .div(e2.mul(Math.PI).add(A))
          total.addAssign(lampCol.mul(gobo.mul(1.4).add(glow.mul(0.35))).mul(gain))
        },
      )
    })
    return total.mul(this.lampGain).mul(this.lampView).mul(this.spillGain)
  })

  /**
   * Exterior lamps (lanterns, bollards, garden lights) as sized sources with the same falloff and
   * soft clamp as room lamps — no hot spots a bollard's height from the paving. Applied to
   * outside surfaces only.
   */
  exteriorLampsNode = Fn(([P, Nw]: [N, N]) => {
    const out = vec3(0).toVar()
    Loop({ start: int(0), end: this.u.extActiveCount, type: 'int', condition: '<' }, ({ i }: N) => {
      const lamp = int(this.texel(this.u.activeBase.add(this.u.portalCount).add(i)).x)
      const base = this.u.extLampStart.add(lamp.mul(EXT_STRIDE))
      const a = this.texel(base)
      const L = a.xyz.sub(P)
      const d2 = dot(L, L)
      // Beyond its reach a lamp adds nothing (its window falls to zero there): skip the rest.
      If(d2.lessThan(a.w.mul(a.w)), () => {
        const c = this.texel(base.add(1))
        const s = this.texel(base.add(2))
        const d = d2.sqrt()
        const win = clamp(float(1).sub(d.div(a.w).pow(4)), 0, 1).pow(2)
        // Spotlights keep their cone (soft edge = the penumbra); omni lamps pass everywhere.
        const cone = smoothstep(s.w, c.w, dot(L.div(d).negate(), s.xyz))
        // Spots shade plainly (N·L), as the scene's lights do: a sconce's own wall, edge-on and
        // close, stays nearly dark. Omni lamps keep a little wrap for the bounce they'd bring.
        const wrap = select(s.w.lessThan(-1.5), float(0.25), float(0))
        const facing = dot(Nw, L.div(d)).mul(float(1).sub(wrap)).add(wrap)
        out.addAssign(
          c.xyz
            .mul(win.div(max(d2, LAMP_MIN_D2)))
            .mul(max(facing, 0))
            .mul(cone),
        )
      })
    })
    return this.softClampLamps(out).mul(this.lampGain).mul(this.lampView)
  })

  /** 1 where exterior lights may shine (outside, or rooms open to the sky), 0 inside. */
  exteriorMaskNode = Fn(([probeRoom]: [N]) => {
    const room = int(probeRoom).toVar()
    const mask = float(1).toVar()
    If(room.greaterThanEqual(0), () => {
      const h0 = this.texel(room.mul(ROOM_HEADER_STRIDE))
      const h2 = this.texel(room.mul(ROOM_HEADER_STRIDE).add(2))
      If(h0.x.greaterThan(0.5).and(this.openToSky(h2, this.map.levelTexel1(h2.z)).not()), () => {
        mask.assign(0)
      })
    })
    return mask
  })

  /** Linear lamp radiance of a room (its lit lamps) — the night tint of its window panes. */
  roomGlowNode = Fn(([room]: [N]) => {
    const glow = vec3(0).toVar()
    If(room.greaterThanEqual(0), () => {
      const h0 = this.texel(room.mul(ROOM_HEADER_STRIDE))
      Loop({ start: int(0), end: int(h0.z), type: 'int', condition: '<' }, ({ i }: N) => {
        glow.addAssign(this.texel(int(h0.y).add(i.mul(2)).add(1)).xyz)
      })
    })
    return glow.div(glow.dot(vec3(0.33)).max(1))
  })
}

// ---- helpers -------------------------------------------------------------------------------

/**
 * The walls' footprints per level: every triangle that has an area seen from above (tops,
 * bottoms, lintels, sills), in world XZ. Read from the vertices as they are now, like `MeshGrid`.
 */
function* wallFootprints(
  walls: RoomSceneInput['walls'],
  cache: Map<number, number[]>,
  previous?: ReadonlyMap<number, number[]>,
): Generator<void, { footprints: MapWalls[]; rebuilt: number }> {
  const footprints: MapWalls[] = []
  let rebuilt = 0
  const a = new Vector3()
  const b = new Vector3()
  const c = new Vector3()
  const meshes: { object: Object3D; levelIndex: number }[] = []
  for (const wall of walls) {
    wall.object.traverse((object) => {
      if ((object as Mesh).isMesh) meshes.push({ object, levelIndex: wall.levelIndex })
    })
    yield
  }
  for (const { object, levelIndex } of meshes) {
    yield
    const mesh = object as Mesh
    const position = mesh.isMesh ? mesh.geometry?.getAttribute('position') : undefined
    if (!position || position.count === 0) continue
    const revision = mesh.userData.roomRevision as number
    const cached = previous?.get(revision)
    if (cached) {
      cache.set(revision, cached)
      footprints.push({ level: levelIndex, triangles: cached })
      continue
    }
    const triangles: number[] = []
    rebuilt++
    cache.set(revision, triangles)
    footprints.push({ level: levelIndex, triangles })
    const index = mesh.geometry.getIndex()
    const start = mesh.geometry.drawRange.start
    const count = Math.min(
      index ? index.count : position.count,
      start + mesh.geometry.drawRange.count,
    )
    for (let k = start; k + 2 < count; k += 3) {
      if (k % 192 === 0) yield
      a.fromBufferAttribute(position, index ? index.getX(k) : k).applyMatrix4(mesh.matrixWorld)
      b.fromBufferAttribute(position, index ? index.getX(k + 1) : k + 1).applyMatrix4(
        mesh.matrixWorld,
      )
      c.fromBufferAttribute(position, index ? index.getX(k + 2) : k + 2).applyMatrix4(
        mesh.matrixWorld,
      )
      // Faces seen edge-on from above (the wall's sides) add nothing to its footprint.
      if (Math.abs((b.x - a.x) * (c.z - a.z) - (c.x - a.x) * (b.z - a.z)) < 1e-6) continue
      triangles.push(a.x, a.z, b.x, b.z, c.x, c.z)
    }
  }
  return { footprints, rebuilt }
}

function intersectSnapshot(mesh: Mesh, ray: Raycaster, hits: Intersection[]) {
  const geometry = mesh.geometry
  // Only the private, immutable ray snapshot is indexed. Keep group and
  // sparse range semantics on Three's own path and bound synchronous work.
  const count = geometry.index?.count ?? geometry.attributes.position!.count
  if (
    count >= 768 &&
    count <= 49152 &&
    geometry.groups.length === 0 &&
    !Array.isArray(mesh.material) &&
    geometry.drawRange.start === 0 &&
    geometry.drawRange.count >= count
  ) {
    geometry.boundsTree ??= new MeshBVH(geometry, { indirect: true })
    geometry.boundsTree.raycastObject3D(mesh, ray, hits)
  } else Mesh.prototype.raycast.call(mesh, ray, hits)
}

/**
 * A vertical enclosure probe needs the closest ceiling and the highest cover.
 * Test the two extreme bounds first, then skip only boxes strictly inside two
 * real hits. A hole in either end still lets the ray reach the next floor.
 */
function* coverExtentSteps(ray: Raycaster, meshes: Mesh[], grid: MeshGrid) {
  let low = 0
  let high = 0
  let bottom = Infinity
  let upper = -Infinity
  for (let i = 0; i < meshes.length; i++) {
    const box = grid.boundsOf(meshes[i]!)
    if (box.min.y < bottom) {
      bottom = box.min.y
      low = i
    }
    if (box.max.y > upper) {
      upper = box.max.y
      high = i
    }
  }
  const hits: Intersection[] = []
  let ceilingY = Infinity
  let top: Intersection | undefined
  let topIndex = -1
  const probe = (index: number) => {
    const mesh = meshes[index]!
    const box = grid.boundsOf(mesh)
    if (top && box.min.y > ceilingY + 1e-6 && box.max.y < top.point.y - 1e-6) return false
    hits.length = 0
    // Bypass live picking overrides, including cutaway and batched originals.
    intersectSnapshot(mesh, ray, hits)
    for (const hit of hits) {
      ceilingY = Math.min(ceilingY, hit.point.y)
      // Preserve the last equal-distance hit in the original stable ray order.
      if (
        !top ||
        hit.distance > top.distance ||
        (hit.distance === top.distance && index >= topIndex)
      ) {
        top = hit
        topIndex = index
      }
    }
    return true
  }
  probe(low)
  yield
  if (high !== low && probe(high)) yield
  for (let i = 0; i < meshes.length; i++) {
    if (i !== low && i !== high && probe(i)) yield
  }
  return top && { ceilingY, top }
}

/** Occlusion is a yes/no query: stop at the first solid face, without sorting all hits. */
function blocksOpening(ray: Raycaster, objects: Mesh[], doorHoles: Box3[]) {
  const hits: Intersection[] = []
  for (const mesh of objects) {
    hits.length = 0
    intersectSnapshot(mesh, ray, hits)
    if (hits.some((hit) => !doorHoles.some((hole) => hole.containsPoint(hit.point)))) return true
  }
  return false
}

/**
 * Meshes (and the meshes under them) bucketed by their world XZ bounds, so a short doorway ray or
 * a vertical cover ray tests its neighbours, not every wall and slab of the scene.
 */
class MeshGrid {
  private static readonly SIZE = 2
  private readonly cells = new Map<number, Mesh[]>()
  private readonly seen = new Set<Mesh>()
  private readonly bounds = new Map<Mesh, Box3>()
  top = -Infinity;

  *build(
    roots: Object3D[],
    previousBoxes?: ReadonlyMap<number, CachedMeshBox>,
    nextBoxes?: Map<number, CachedMeshBox>,
    kindOf?: (o: Object3D) => string,
  ): Generator<void, Box3[]> {
    const point = new Vector3()
    const bounds = new Map<Mesh['geometry'], Box3>()
    const changedBoxes: Box3[] = []
    const stack = [...roots]
    let work = 0
    while (stack.length) {
      const object = stack.pop()!
      stack.push(...object.children)
      const mesh = object as Mesh
      const position = mesh.geometry?.getAttribute('position')
      if (!mesh.isMesh || !position?.count) {
        if (++work % 256 === 0) yield
        continue
      }
      const rev = mesh.userData.roomRevision as number | undefined
      const cached = rev !== undefined ? previousBoxes?.get(rev) : undefined
      let worldBox: Box3
      if (cached) {
        mesh.geometry.boundingBox = cached.local
        worldBox = cached.world
        const kind = kindOf?.(mesh)
        if (kindOf && cached.kind !== kind) {
          changedBoxes.push(worldBox)
          nextBoxes?.set(rev!, { local: cached.local, world: worldBox, kind })
        } else {
          nextBoxes?.set(rev!, cached)
        }
      } else {
        let local = bounds.get(mesh.geometry)
        if (!local) {
          local = new Box3()
          const index = mesh.geometry.index
          const { start, count } = mesh.geometry.drawRange
          const end = Math.min(start + count, index?.count ?? position.count)
          for (let i = start; i < end; i++) {
            local.expandByPoint(point.fromBufferAttribute(position, index ? index.getX(i) : i))
            if (++work % 256 === 0) yield
          }
          bounds.set(mesh.geometry, local)
        }
        // The draw range can occupy a tiny part of a large batch buffer.
        mesh.geometry.boundingBox = local
        worldBox = local.clone().applyMatrix4(mesh.matrixWorld)
        if (rev !== undefined) {
          nextBoxes?.set(rev, { local, world: worldBox, kind: kindOf?.(mesh) })
        }
        if (previousBoxes && !worldBox.isEmpty()) changedBoxes.push(worldBox)
      }
      this.bounds.set(mesh, worldBox)
      this.top = Math.max(this.top, worldBox.max.y)
      if (worldBox.isEmpty()) continue
      const size = MeshGrid.SIZE
      for (
        let iz = Math.floor(worldBox.min.z / size);
        iz <= Math.floor(worldBox.max.z / size);
        iz++
      )
        for (
          let ix = Math.floor(worldBox.min.x / size);
          ix <= Math.floor(worldBox.max.x / size);
          ix++
        ) {
          const key = cellKey(ix, iz)
          const list = this.cells.get(key)
          if (list) list.push(mesh)
          else this.cells.set(key, [mesh])
          if (++work % 256 === 0) yield
        }
      if (!cached && ++work % 64 === 0) yield
    }
    if (previousBoxes && nextBoxes) {
      for (const [rev, prev] of previousBoxes) {
        if (!nextBoxes.has(rev) && !prev.world.isEmpty()) changedBoxes.push(prev.world)
      }
    }
    return changedBoxes
  }

  boundsOf(mesh: Mesh) {
    return this.bounds.get(mesh)!
  }

  /** Meshes whose bounds may reach the XZ rect. */
  near(
    minX: number,
    minZ: number,
    maxX: number,
    maxZ: number,
    minY = -Infinity,
    maxY = Infinity,
  ): Mesh[] {
    const s = MeshGrid.SIZE
    const out: Mesh[] = []
    this.seen.clear()
    for (let iz = Math.floor(minZ / s); iz <= Math.floor(maxZ / s); iz++)
      for (let ix = Math.floor(minX / s); ix <= Math.floor(maxX / s); ix++)
        for (const mesh of this.cells.get(cellKey(ix, iz)) ?? [])
          if (!this.seen.has(mesh)) {
            this.seen.add(mesh)
            const box = this.bounds.get(mesh)!
            if (
              box.max.x >= minX &&
              box.min.x <= maxX &&
              box.max.z >= minZ &&
              box.min.z <= maxZ &&
              box.max.y >= minY &&
              box.min.y <= maxY
            )
              out.push(mesh)
          }
    return out
  }
}

const cellKey = (ix: number, iz: number) => (ix + 1_000_000) * 2_000_003 + (iz + 1_000_000)

function emptyTexture(): DataTexture {
  const tex = new DataTexture(new Float32Array(4), 1, 1, RGBAFormat, FloatType)
  tex.magFilter = tex.minFilter = NearestFilter
  tex.needsUpdate = true
  return tex
}

const luminance = (c: Color) => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b

export function pointInPolygon(x: number, z: number, poly: [number, number][]) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i]!
    const [xj, zj] = poly[j]!
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside
  }
  return inside
}

export function polygonPerimeter(poly: [number, number][]) {
  let p = 0
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++)
    p += Math.hypot(poly[i]![0] - poly[j]![0], poly[i]![1] - poly[j]![1])
  return p
}

export function polygonArea(poly: [number, number][]) {
  let a = 0
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++)
    a += (poly[j]![0] + poly[i]![0]) * (poly[j]![1] - poly[i]![1])
  return a / 2
}

export function polygonCentroid(poly: [number, number][]) {
  let cx = 0
  let cz = 0
  let a = 0
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const f = poly[j]![0] * poly[i]![1] - poly[i]![0] * poly[j]![1]
    cx += (poly[j]![0] + poly[i]![0]) * f
    cz += (poly[j]![1] + poly[i]![1]) * f
    a += f
  }
  if (Math.abs(a) < 1e-9) return new Vector2(poly[0]?.[0] ?? 0, poly[0]?.[1] ?? 0)
  return new Vector2(cx / (3 * a), cz / (3 * a))
}

/** Tanner Helland blackbody fit → linear RGB. */
/** A point inside the polygon and outside its holes: the centroid when it is, else a scan. */
export function interiorPoint(poly: [number, number][], holes: [number, number][][] = []) {
  const inside = (x: number, z: number) =>
    pointInPolygon(x, z, poly) && !holes.some((hole) => pointInPolygon(x, z, hole))
  const c = polygonCentroid(poly)
  if (inside(c.x, c.y)) return c
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of poly) {
    minX = Math.min(minX, x)
    maxX = Math.max(maxX, x)
    minZ = Math.min(minZ, z)
    maxZ = Math.max(maxZ, z)
  }
  for (let n = 4; n <= 32; n *= 2)
    for (let j = 1; j < n; j++)
      for (let i = 1; i < n; i++) {
        const x = minX + ((maxX - minX) * i) / n
        const z = minZ + ((maxZ - minZ) * j) / n
        if (inside(x, z)) return new Vector2(x, z)
      }
  return c
}

export function kelvin(k: number) {
  const t = k / 100
  let r: number
  let g: number
  let b: number
  if (t <= 66) {
    r = 255
    g = 99.4708025861 * Math.log(t) - 161.1195681661
    b = t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307
  } else {
    r = 329.698727446 * (t - 60) ** -0.1332047592
    g = 288.1221695283 * (t - 60) ** -0.0755148492
    b = 255
  }
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v))
  return new Color().setRGB(clamp01(r / 255), clamp01(g / 255), clamp01(b / 255), SRGBColorSpace)
}

/** The daylight look's room system (one viewer canvas at a time). */
export const daylightRooms = new RoomLighting()
