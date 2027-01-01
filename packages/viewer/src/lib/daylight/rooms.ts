import {
  Box3,
  type Camera,
  Color,
  DataTexture,
  FloatType,
  Frustum,
  MathUtils,
  Matrix4,
  type Mesh,
  NearestFilter,
  type Object3D,
  type OrthographicCamera,
  type PerspectiveCamera,
  Raycaster,
  RGBAFormat,
  Vector3,
  Vector4,
} from 'three'
import {
  abs,
  Break,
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
  negateOnBackSide,
  normalize,
  normalWorld,
  normalWorldGeometry,
  positionWorld,
  pow,
  property,
  reflect,
  renderGroup,
  select,
  smoothstep,
  uniform,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node, NodeBuilder } from 'three/webgpu'
import { bumpRenderImmutabilityEpoch } from '../../engine/static-render-immutability'
import {
  type RoomSnapshotOptions,
  reuseRoomInputRevisions,
  snapshotRoomInput,
  snapshotRoomInputSteps,
} from './build-input'
import { daylightTable } from './daylight-lut'
import { roomFillNode } from './dim-room'
import {
  type DocumentFootprints,
  type DocumentRoomWall,
  documentWallBlocks,
  documentWallFootprints,
  documentWallWorldBox,
  RoomBoundsGrid,
} from './document-walls'
import {
  type ExteriorLamp,
  exteriorDiffuse,
  exteriorHighlight,
  readExteriorLamp,
} from './exterior-lamps'
import { type ExteriorLight, ExteriorLightGrid } from './exterior-light-grid'
import {
  addHallLight,
  bounceFacing,
  exteriorCandela,
  hallGain,
  hallGainNode,
  hallShare,
  hallTexels,
  openHalls,
  writeHalls,
} from './hall-light'
import { lampHighlight } from './lamp-anisotropy'
import { balanceLamps, lampBounce, luminance, roomSurfaces, standInLamps } from './lamp-flux'
import {
  LAMP_MIN_D2,
  lampDistribution,
  lampGlint,
  lampGraze,
  lampTablePool,
  softClampGlint,
  softClampGraze,
  softClampLight,
  wallShare,
} from './lamp-near-field'
import { carriedLevel, LampShafts, lampParts } from './lamp-shafts'
import { addNightPane } from './night-pane'
import { interiorPoint, polygonArea } from './polygon'
import { bouncedDaylight, LAMP_BOUNCED, tintBounced } from './room-bounce'
import {
  type CachedDoorEntry,
  type CachedGlassEntry,
  type CachedOpeningPair,
  type CachedOpeningTile,
  type CachedRoomEntry,
  coverChangedOver,
  glassPane,
  intersectsAnyBox,
  MAX_LOCAL_CHANGES,
  sameRefList,
  sameZoneInput,
} from './room-build-cache'
import type { VerticalOpening } from './room-capture-bounds'
import { lampKey, sameCaptureLayout } from './room-changes'
import { type CoverExtent, coverSamples, RoomCovers, roomEnds } from './room-covers'
import { RoomGIGrid, roomGridBounds } from './room-gi-grid'
import { CELL, type MapLevel, RoomMap, TILE, type TileCells } from './room-map'
import {
  blocksOpening,
  type CachedMeshBox,
  coverExtentSteps,
  MeshGrid,
  wallFootprints,
} from './room-ray-grid'
import { portalArea, shareSkyArea } from './room-sky-share'
import { daylightUniforms, lookupTexture } from './runtime'
import { skyFill, skyFillNode, windowOutlook, windowSky } from './sky'
import { StoreyBlends } from './storey-blends'
import { StoreyShading } from './storey-shading'
import {
  COVER_START,
  DAYLIGHT_RHO,
  type DaylightLinks,
  DaylightSpaces,
  daylightLinks,
  type StoreyVoid,
} from './vertical-daylight'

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
/** Texels per room header: h0 [enclosed, lampStart, lampCount, portalStart], h1 [portalCount, dayBounce.rgb], h2 [coverY, roof, level, skyVisibility], h3 [lampBounce.rgb, ceilingY], h4 [grid min, hall gain], h5 [grid size], h6 [storeyLinkStart, storeyLinkCount]. */
export const ROOM_HEADER_STRIDE = 7
/** Texels per portal: [center, halfW] [normal, halfH] [radiance, neighbour] [floorY, mainLamp, gain, kind]. */
export const PSTRIDE = 4
/**
 * Enclosed rooms whose split-flux daylight irradiance falls below this (≈ blind rooms and deep
 * basements with negligible glazing; a standard 4×4 m bedroom with one window sits around 0.12–0.20)
 * turn their default lamps on even by day.
 */
export const DARK_ROOM_DAY_E = 0.06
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
  /** In the list of another storey that sees this lamp: the lamp itself (see `LampShafts`). */
  carried?: { from: RoomLamp; bounce: number; light: number }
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

/** World-to-world placement applied to an immutable ray snapshot, never the live prototype. */
export type RoomInstance = { linkedLevelId: string; transform: Matrix4 }
type RoomRoot = { object: Object3D; instance?: RoomInstance }
export type RoomOpeningRoot = RoomRoot & { kind: 'window' | 'door'; id: string }

/** What the room system needs from a scene (live parametric or baked artifact). */
export type RoomSceneInput = {
  verticalOpenings?: VerticalOpening[]
  bounds: Box3
  /** Every level: assembled (not exploded) world Y of its floor and its building's index. */
  levels: MapLevel[]
  zones: RoomZone[]
  /** Ceilings, roofs and slabs (enclosure rays) with their kind. */
  covers: (RoomRoot & {
    kind: 'ceiling' | 'roof' | 'slab'
    levelIndex?: number
    /** World-space cutouts, including holes not represented by the registered proxy. */
    holes?: [number, number][][]
  })[]
  /**
   * Wall meshes only (openings and their parts excluded), each with its level: walkable-opening
   * rays test them, and their footprints keep rooms from reaching past a wall's far face.
   */
  walls: (RoomRoot & { levelIndex: number })[]
  /** Graph-backed walls; baked artifacts retain the mesh inputs above. */
  documentWalls?: DocumentRoomWall[]
  /** Glass-faced exterior walls remain solid for the room map and walkable openings. */
  glazedWalls?: DocumentRoomWall[]
  openings: RoomOpeningRoot[]
  lamps: RoomLamp[]
  /** Whether rooms without lamps of their own get their virtual ceiling lamp lit. */
  virtualLampsOn: boolean
  /** Layers the enclosure/opening rays test (batched originals live off layer 0). */
  configureRaycaster?: (raycaster: Raycaster) => void
}

export type Portal = {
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

export type Opening = {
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
export type OpeningSamples = {
  a: number
  b: number
  level: number
  pts: Vector3[]
  facing: Vector3[]
}

export type Room = {
  bounds: Box3
  zone: RoomZone
  levelIndex: number
  enclosed: boolean
  enclosure: {
    reason: 'covered' | 'open-air' | 'no-cover' | 'partial-cover'
    samples: number
    covered: number
  }
  area: number
  centroid: Vector3
  ceilingY: number
  /** Its ceiling at its highest, under a slope or where a part of it is taller. */
  crownY: number
  /** Height of the topmost cover above the room, and whether it is opaque from above. */
  coverY: number
  coverIsRoof: boolean
  /** Interior surface area (floor + ceiling + walls) — used by the meters. */
  surfaces: number
  lampSurfaces?: number
  /** 0…1: how much of a hall its open-plan space is, and the gain that gives its lamp bounce. */
  hall: number
  hallGain: number
  /** Average irradiance from lamps at full level (after the soft cap), and from daylight. */
  lampE: number
  dayE: number
  /** `lampE` as a camera anywhere in the room meets it: a tall atrium's lamps thin out. */
  lampMeterE?: number
  /**
   * 0…1 multiplier on `indoorEnv` sky IBL: 0 for completely blind enclosed rooms (zero exterior
   * daylight portals in their open-plan group), proportional to glazing ratio for daylit rooms,
   * and 1 for open-air rooms. Written into header slot `h2.w`.
   */
  skyVisibility: number
  /** Glazing that would light its space as much, in m²: its own, and what openings share of others'. */
  skyArea: number
  lamps: RoomLamp[]
  portals: Portal[]
}

function exteriorLampRange(lamp: RoomLamp): number {
  return Math.max(6, lamp.range)
}

export type SkySampler = (outward: Vector3) => Color

const _viewProj = new Matrix4()
const _frustum = new Frustum()
const _toCamera = new Vector3()
const _roomsLight = new Color()

export class RoomLighting {
  // Keep all 48 samples and both bounces. One face column at a time
  // lets the draw budget yield before submitting six views of a large page.
  private grid?: RoomGIGrid
  get gi() {
    this.grid ??= new RoomGIGrid(8, 'column')
    return this.grid
  }
  rooms: Room[] = []
  /** Lamps outside every room (lanterns, garden lights), lit analytically on outside surfaces. */
  exteriorLamps: RoomLamp[] = []
  portals: Portal[] = []
  openings: Opening[] = []
  levels: MapLevel[] = []
  /** Which room a point is in (tiled per level; see `room-map.ts`). */
  readonly map = new RoomMap()
  private data = new Float32Array(4)
  private tieredLamps = false
  private lampTexel = new Map<RoomLamp, number>()
  private lampRooms = new Map<RoomLamp, number[]>()
  private storeyVoids = new Map<string, StoreyVoid>()
  private skyOpenings: DaylightLinks['sky'] = new Map()
  private spaces = new DaylightSpaces([])
  private lampShafts = new LampShafts<RoomLamp>()
  private storeyBlends = new StoreyBlends()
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
  private docFootprints: DocumentFootprints = new Map()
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
    portalBase: uniform(0, 'int').setGroup(renderGroup),
    extLampStart: uniform(0, 'int').setGroup(renderGroup),
    hallStart: uniform(0, 'int').setGroup(renderGroup),
    hallCount: uniform(0, 'int').setGroup(renderGroup),
    // xyz = active bounds, w = LUT base and direct count or negative tile width.
    spillMin: uniform(new Vector4(1, 1, 1, 0)).setGroup(renderGroup),
    spillMax: uniform(new Vector4(0, 0, 0, 0)).setGroup(renderGroup),
    lampMin: uniform(new Vector4(1, 1, 1, 0)).setGroup(renderGroup),
    lampMax: uniform(new Vector4(0, 0, 0, 0)).setGroup(renderGroup),
    data: this.map.lut.rooms,
    // Glass samples this instead of binding the full room/portal table.
    glow: (lookupTexture(emptyTexture()) as N).setSampler(false) as N,
  }

  // Direct lighting edits invalidate reflections immediately. Probe publications
  // have their own blend and can share a capture until the tile settles.
  lightingRevision = 0

  /** Last lighting state actually consumed by a GPU beauty pass (for deterministic toggle oracles). */
  lastConsumedLighting = {
    renderFrameId: 0,
    lightingRevision: 0,
    uploadedLampCount: 0,
  }

  /** Number of deduplicated lit lamps currently uploaded in the room + exterior GPU lighting table. */
  get uploadedLampCount(): number {
    const lamps = this.lampTexel.size
      ? this.lampTexel.keys()
      : new Set([...this.exteriorLamps, ...this.rooms.flatMap((room) => room.lamps ?? [])])
    let count = 0
    for (const lamp of lamps) if (lamp.on && lamp.intensity > 0 && !lamp.carried) count++
    return count
  }

  recordConsumedLighting(renderFrameId: number): void {
    this.lastConsumedLighting = {
      renderFrameId,
      lightingRevision: this.lightingRevision,
      uploadedLampCount: this.uploadedLampCount,
    }
  }

  /** Room slice revision, including GI publication and resets. */
  get dataVersion(): number {
    return this.u.data.value.version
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
          old.skyArea !== room.skyArea ||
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
    this.docFootprints = next.docFootprints
    this.docWallBoxes = next.docWallBoxes
    this.doorCache = next.doorCache
    this.doorOrder = next.doorOrder
    this.glassCache = next.glassCache
    this.storeyVoids = next.storeyVoids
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
    this.skyOpenings = next.skyOpenings
    this.spaces = next.spaces
    this.lampShafts = next.lampShafts
    this.storeyBlends = next.storeyBlends
    this.openings = next.openings
    this.levels = next.levels
    this.portalBase = next.portalBase
    this.spillGrid = next.spillGrid
    this.lampGrid = next.lampGrid
    this.halls = next.halls
    this.data = next.data
    if (!affected) this.gi.reset()
    this.tieredLamps = next.tieredLamps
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
    bumpRenderImmutabilityEpoch('lut')
    if (next.bounceHues !== this.bounceHues) this.setBounceHues(this.bounceHues)
    else if (this.lastSky) this.updateSky(...this.lastSky, affected ?? undefined)
    else if (affected) this.resetGI(affected)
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
    this.docFootprints.clear()
    this.docWallBoxes.clear()
    this.doorCache.clear()
    this.doorOrder = []
    this.glassCache.clear()
    this.storeyVoids.clear()
    this.map.dispose()
    ;(this.u.glow.value as DataTexture).dispose()
    bumpRenderImmutabilityEpoch('lut')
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
    if (previous) this.bounceHues = previous.bounceHues
    this.roomCache = new Map()
    this.openingTiles = new Map()
    this.openingPairCache = new Map()
    this.coverGridBoxes = new Map()
    this.wallGridBoxes = new Map()
    this.docFootprints = new Map()
    this.docWallBoxes = new Map()
    this.doorCache = new Map()
    this.doorOrder = []
    this.glassCache = new Map()
    this.storeyVoids = new Map()
    this.reusedRooms = this.reusedOpeningTiles = this.testedOpeningTiles = 0
    this.reusedOpeningPairs = this.recomputedOpeningPairs = 0
    this.reusedGlassPortals = this.recomputedGlassPortals = 0
    this.gi.reset()
    this.rooms = []
    this.portals = []
    this.openings = []
    this.levels = input.levels.length ? input.levels : [{ y: 0, building: 0 }]

    // ---- rooms ---------------------------------------------------------------------------
    const raycaster = new Raycaster()
    input.configureRaycaster?.(raycaster)
    const covers = new RoomCovers(this.levels)
    const changedCovers = yield* covers.build(
      input.covers,
      previous?.coverGridBoxes,
      this.coverGridBoxes,
    )
    const reuseRooms = !!previous && changedCovers.length <= MAX_LOCAL_CHANGES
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
      const floorY = this.levels[levelIndex]!.y
      const nextY = above[levelIndex]! >= 0 ? this.levels[above[levelIndex]!]!.y : undefined
      const building = this.levels[levelIndex]!.building
      const cached = previous?.roomCache.get(zone.id)
      // The entry is kept, not copied: `adopt` bakes again the rooms whose entry is another.
      const reuse = (entry: CachedRoomEntry) => {
        this.rooms.push({ ...entry.room, zone, lamps: [], portals: [] })
        this.roomCache.set(zone.id, entry)
        this.reusedRooms++
      }
      if (
        reuseRooms &&
        cached &&
        cached.floorY === floorY &&
        cached.nextY === nextY &&
        cached.building === building &&
        sameZoneInput(cached.zone, zone) &&
        !coverChangedOver(cached, changedCovers)
      ) {
        reuse(cached)
        continue
      }
      const holes = zone.holes ?? []
      const area = Math.max(
        0,
        Math.abs(polygonArea(zone.polygon)) -
          holes.reduce((sum, hole) => sum + Math.abs(polygonArea(hole)), 0),
      )
      const c = interiorPoint(zone.polygon, holes)
      // Include every sampled surface in the cache key. A hole or balcony away from the
      // centroid can change the vote even if the central ray is completely unchanged.
      const startY = floorY + COVER_START
      const samples = coverSamples(zone, c)
      const candidates = new Set<Mesh>()
      const probes = samples.map((point) => {
        const meshes = covers.over(levelIndex, point.x, point.y, startY)
        for (const mesh of meshes) candidates.add(mesh)
        return { point, meshes }
      })
      const key = JSON.stringify([
        zone,
        floorY,
        nextY,
        [...candidates].map((mesh) => [
          mesh.userData.roomRevision ?? mesh.uuid,
          covers.of(mesh).kind,
          covers.of(mesh).holes,
        ]),
      ])
      if (cached?.key === key) {
        reuse(cached)
        continue
      }
      const covered: CoverExtent[] = []
      // Bound the search by actual overhead geometry, even in a multi-storey hall.
      raycaster.far = Math.max(0, covers.grid.top - startY + 0.01)
      raycaster.ray.direction.set(0, 1, 0)
      for (const { point, meshes } of probes) {
        if (!meshes.length) continue
        raycaster.ray.origin.set(point.x, startY, point.y)
        const extent = yield* coverExtentSteps(raycaster, meshes, covers.grid)
        if (extent) covered.push(extent)
      }
      // A skylight may miss the centre. Conversely a small canopy cannot seal a courtyard.
      // Use the median first hit so an isolated mezzanine cannot lower the entire ceiling.
      covered.sort((a, b) => a.ceilingY - b.ceilingY)
      const representative = covered[Math.floor(covered.length / 2)]
      const top = representative?.top
      const topKind = top && covers.of(top.object).kind
      const ceilingY = representative
        ? covers.ceilingY(covered, representative)
        : (nextY ?? floorY + 2.7)
      const reason = zone.open
        ? 'open-air'
        : !covered.length
          ? 'no-cover'
          : covered.length * 2 <= samples.length
            ? 'partial-cover'
            : 'covered'
      const room: Room = {
        bounds: roomGridBounds(zone.polygon, floorY, ceilingY),
        zone,
        levelIndex,
        enclosed: reason === 'covered',
        enclosure: { reason, samples: samples.length, covered: covered.length },
        area,
        centroid: new Vector3(c.x, floorY, c.y),
        ceilingY,
        crownY: representative ? covers.crownY(covered, representative, ceilingY) : ceilingY,
        coverY: top ? top.point.y : ceilingY,
        coverIsRoof: topKind === 'roof' || topKind === 'slab',
        surfaces: roomSurfaces(area, zone.polygon, ceilingY - floorY),
        lampE: 0,
        hall: 0,
        hallGain: 1,
        dayE: 0,
        skyVisibility: 0,
        skyArea: 0,
        lamps: [],
        portals: [],
      }
      this.roomCache.set(zone.id, {
        key,
        zone,
        floorY,
        nextY,
        building,
        samples,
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
        ceilingY: room.enclosed ? room.ceilingY : undefined,
        crownY: room.crownY,
        polygon: room.zone.polygon,
        holes: room.zone.holes,
      })),
      openings.walk,
      [
        ...footprints,
        ...documentWallFootprints(
          input.documentWalls ?? [],
          this.docFootprints,
          previous?.docFootprints,
        ),
      ],
      previous?.map,
    )
    this.openings = yield* openings.finish()
    const links = yield* daylightLinks({
      levels: this.levels,
      rooms: this.rooms,
      openings: this.openings,
      documentWalls: input.documentWalls,
      covers: (room, to) => covers.overRoom(room, to, raycaster),
      previous: previous?.storeyVoids,
      measured: this.storeyVoids,
    })
    this.skyOpenings = links.sky
    this.spaces = new DaylightSpaces(this.rooms, links)
    this.lampShafts = new LampShafts(this.levels, this.rooms, links)
    this.storeyBlends = new StoreyBlends(this.levels, this.rooms, links)
    yield

    this.configureLamps(input, (previous ?? this).lampGain.value > 1)

    // A long facade can border several rooms. Split at room changes and skip the
    // cut spans owned by hosted windows/doors. Sample both sides as for window glass.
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
    for (const wall of input.glazedWalls ?? []) {
      yield
      const [x, z, yaw] = wall.frame
      const world = new Matrix4().makeRotationY(yaw).setPosition(x, 0, z)
      if (wall.toPrototype) world.premultiply(wall.toPrototype.clone().invert())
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

    // ---- window portals (glass of windows and glazed doors) ---------------------------------
    for (const root of input.openings) {
      yield
      const key = root.object.userData.roomSourceId as string
      const revision = root.object.userData.roomRevision as number
      let glass = previous?.glassCache.get(key)
      if (glass?.revision === revision) this.reusedGlassPortals++
      else {
        this.recomputedGlassPortals++
        glass = { revision, portal: glassPane(root.object) }
      }
      this.glassCache.set(key, glass)
      if (!glass.portal) continue
      const { center, normal, width, height } = glass.portal
      // The next build reads the same entry: the portals get vectors of their own.
      addGlass(facingRoom(center, normal), center.clone(), normal.clone(), width, height)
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

    this.computeSkyVisibility()
    yield
    this.allocateData()
    if (this.lastSky) this.updateSky(...this.lastSky)
    else this.skyVersion++
  }

  /**
   * Compute per-room `skyVisibility` (0…1) from exterior daylight portals pooled over each
   * open-plan group, and shared with the spaces it opens to. Completely blind enclosed rooms (no
   * way in for daylight) get exact 0.
   */
  private computeSkyVisibility() {
    shareSkyArea(this.rooms, this.spaces, this.skyOpenings)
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
    _frustum.setFromProjectionMatrix(_viewProj, camera.coordinateSystem, camera.reversedDepth)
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
  }

  bounceHues: ReadonlyMap<string, Color> = new Map()
  /** Colours what the rooms bounce (see `roomBounceHues`). A room without a hue keeps its light. */
  setBounceHues(hues: ReadonlyMap<string, Color>) {
    this.bounceHues = hues
    for (const lamp of this.lampTexel.keys()) this.writeLamp(lamp)
    this.writeLampBounce()
    if (this.lastSky) this.updateSky(...this.lastSky)
    else this.markData()
  }

  private configureLamps(input: RoomSceneInput, tiered: boolean) {
    this.tieredLamps = tiered
    this.exteriorLamps = []
    this.lampTexel.clear()
    this.lampRooms.clear()
    const groups = new Map<string, number[]>()
    for (const [index, room] of this.rooms.entries()) {
      room.lamps = []
      room.lampE = 0
      room.lampMeterE = undefined
      const key = room.zone.group ?? room.zone.id
      const group = groups.get(key)
      if (group) group.push(index)
      else groups.set(key, [index])
    }
    const homes = new Map<RoomLamp, number>()
    const hung: { lamp: RoomLamp; room: number }[] = []
    for (const lamp of input.lamps) {
      const index = this.roomAt(lamp.position.clone().add(new Vector3(0, -0.3, 0)))
      const room = this.rooms[index]
      if (room?.enclosed) {
        room.lamps.push(lamp)
        homes.set(lamp, index)
      } else this.exteriorLamps.push(lamp)
    }
    // Open-plan members share the same sources and split-flux cap across the threshold.
    for (const indices of groups.values()) {
      const members = indices.map((i) => this.rooms[i]!)
      for (const room of members) {
        if (room.enclosed && !room.lamps.length)
          room.lamps = standInLamps(room, tiered, input.virtualLampsOn)
      }
      const lamps = members.flatMap((room) => room.lamps)
      if (!lamps.length) continue
      const { surfaces, lampE, scale, thinning, meterE } = balanceLamps(members, lamps, tiered)
      const hall = hallShare(members)
      const scaled = lamps.map((l) => ({ ...l, intensity: l.intensity * scale }))
      scaled.forEach((lamp, i) => {
        this.lampRooms.set(lamp, indices)
        const room = homes.get(lamps[i]!)
        if (room !== undefined) hung.push({ lamp, room })
      })
      for (const room of members) {
        room.lamps = scaled
        room.lampE = lampE
        room.lampMeterE = meterE
        room.lampSurfaces = surfaces
        room.hall = hall
        room.hallGain = hallGain(hall * thinning)
      }
    }
    this.lampShafts.carry(this.rooms, groups.values(), hung, tiered, (lamp, rooms) =>
      this.lampRooms.set(lamp, [...rooms]),
    )
    this.halls = openHalls(this.rooms, this.exteriorLamps)
  }

  /** Lamp switches changed: rewrite lamp texels (+ room lamp bounce + the light carried through openings). */
  setLampStates(isOn: (lamp: RoomLamp) => boolean, affected = new Set<number>()): boolean {
    // A quality/time switch can happen without a geometry rebuild, even during a staged build.
    const tiered = this.lampGain.value > 1
    let dirty = false
    if (tiered !== this.tieredLamps && this.builtInput) {
      this.tieredLamps = tiered
      if (this.rooms.some((r) => r.enclosed && r.ceilingY - r.centroid.y > 8)) {
        this.configureLamps(this.builtInput, tiered)
        this.allocateData()
        this.refresh()
        for (const i of this.rooms.keys()) affected.add(i)
        dirty = true
      }
    }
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

  /** What portal `index` shows its room: the live sky, and at night the lamplight on the window. */
  readPortalRadiance(index: number, out: Color): boolean {
    if (index < 0 || index >= this.portals.length) return false
    const offset = (this.portalBase + index * PSTRIDE + 2) * 4
    if (offset + 2 >= this.data.length) return false
    out.setRGB(this.data[offset]!, this.data[offset + 1]!, this.data[offset + 2]!)
    const { kind, room, width, height } = this.portals[index]!
    const gain = this.lampGain.value * this.lampView.value
    if (kind === 0 && this.rooms[room])
      addNightPane(out, width * height, this.rooms[room].lampE * this.lampFraction(room) * gain)
    return true
  }

  /** Door openness (0 closed … 1 open) drives portal irradiance and threshold blending. */
  setDoorOpenness(openness: ((doorId: string) => number) | null) {
    this.doorOpenness = openness
  }

  updateDoors(openness: ((doorId: string) => number) | null, affected = new Set<number>()) {
    this.doorOpenness = openness
    let dirty = false
    let spillChanged = false
    this.portals.forEach((p, k) => {
      if (!p.doorId) return
      const gain = MathUtils.clamp(openness ? openness(p.doorId) : 1, 0, 1)
      // Always seal the last fraction, even when the animation ends below the update threshold.
      if (gain === p.gain || (gain > 0 && gain < 1 && Math.abs(gain - p.gain) < 0.01)) return
      affected.add(p.room)
      if (p.kind !== 1 && p.gain > 0.01 !== gain > 0.01) spillChanged = true
      p.gain = gain
      this.data[(this.portalBase + k * PSTRIDE + 3) * 4 + 2] = gain
      dirty = true
    })
    if (dirty) {
      const before = this.rooms.map((r) => r.skyArea)
      this.computeSkyVisibility()
      this.rooms.forEach((r, i) => {
        if (r.skyArea !== before[i]) affected.add(i)
        this.data[(i * ROOM_HEADER_STRIDE + 2) * 4 + 3] = r.skyVisibility
      })
      if (spillChanged)
        this.spillGrid.write(this.data, this.u.spillMin.value, this.u.spillMax.value)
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
    const rooms = this.lampRooms.get(lamp.carried?.from ?? lamp)
    if (!rooms?.length) return false
    return rooms.every((ri) => this.isRoomDark(ri))
  }

  /** Feed lamp keys belonging to enclosed rooms whose daylight is below `DARK_ROOM_DAY_E`. */
  darkRoomLampKeys(): Set<string> {
    const keys = new Set<string>()
    for (const [lamp, rooms] of this.lampRooms) {
      if (!lamp.itemId || lamp.carried) continue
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
    const part = lampParts(r)
    for (const l of r.lamps) {
      all += part(l)
      lit += l.on ? part(l) : 0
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

  /** The gain the shader gives the daylight of `room`. */
  private skyFill(room: number) {
    const at = room * ROOM_HEADER_STRIDE * 4
    const header = this.data.subarray(at, at + 16)
    return skyFill(header, this.lampGain.value as number, this.bounceGain.value as number)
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
      r.dayE * this.skyFill(room) * (0.5 * portalW + 0.5 * (this.bounceGain.value as number)) +
      (r.lampMeterE ?? r.lampE) * this.lampFraction(room) * (this.lampGain.value as number) +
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
    const lampE =
      (r.lampMeterE ?? r.lampE) * this.lampFraction(room) * (this.lampGain.value as number)
    const dayE = r.dayE * this.skyFill(room) * (this.portalGain.value as number)
    const skyWeight = dayE + (this.indoorEnv.value as number) * this.skyEnclosureScale(r) * skyLum
    const entering = outdoor.clone().multiply(windowSky.light.value)
    const outLum = Math.max(luminance(entering), 1e-5)
    return new Color(0, 0, 0)
      .add(skyWeight > 0 ? entering.multiplyScalar(skyWeight / outLum) : new Color(0, 0, 0))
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
    const glassT = 0.8
    const outlook = windowOutlook(skyRadiance, sunDir, sunColor, sunIrradiance)
    const portalL: Color[] = []
    this.portals.forEach((p, k) => {
      if (p.kind === 1) {
        portalL.push(new Color(0, 0, 0)) // filled below from the neighbour's meter
        return
      }
      // Open doorways have no glass.
      const rad = outlook(p.normal).multiplyScalar(p.kind === 0 ? glassT : 1)
      portalL.push(rad)
      this.set(this.portalBase + k * PSTRIDE + 2, rad.r, rad.g, rad.b, p.neighbor)
    })
    // BRE split-flux internally reflected component: flux entering through the room's
    // windows (sky + direct sun), spread over all interior surfaces with multi-bounce gain:
    //   E_irc = Φ·ρ / (A_surfaces·(1 − ρ))
    const rho = DAYLIGHT_RHO
    // Low skips soft portal shading, but an exposed boundary (including a curtain
    // item outside the wall map) still admits sky for bounce, metering and lamp control.
    // Window flux per room, then pooled across each open-plan group so both sides of an open
    // threshold share one daylight fill (no bounce/dayE seam), the same way the lamps are pooled.
    const zenith = skyRadiance(new Vector3(0, 1, 0))
      .clone()
      .multiply(windowSky.light.value)
    const roomFlux = this.rooms.map((r, i) => {
      const flux = new Color(0, 0, 0)
      const above = this.skyOpenings.get(i) ?? 0
      if (above > 0)
        flux
          .add(zenith.clone().multiplyScalar(Math.PI * above))
          .add(sunColor.clone().multiplyScalar(sunIrradiance * Math.max(0, sunDir.y) * above))
      for (const p of r.portals) {
        if (p.kind === 1) continue
        const A = portalArea(p)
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
    const spaceFlux = (['r', 'g', 'b'] as const).map((c) =>
      this.spaces.share(this.spaces.pool(roomFlux.map((flux) => flux[c]))),
    )
    this.rooms.forEach((r, i) => {
      const key = r.zone.group ?? r.zone.id
      const space = this.spaces.of[i]!
      const flux = new Color(...(spaceFlux.map((c) => c[space]!) as [number, number, number]))
      const surfaces = this.spaces.surfaces[space]!
      // Daylight meter for the space: direct flux spread over its surfaces + the multi-bounce part.
      r.dayE = ((flux.r + flux.g + flux.b) / 3 / surfaces) * (1 + rho / (1 - rho))
      const bounced = flux.clone().multiplyScalar(rho / (surfaces * (1 - rho)))
      const e = bouncedDaylight(bounced, this.bounceHues.get(key))
      this.set(i * ROOM_HEADER_STRIDE + 1, r.portals.length, e.r, e.g, e.b)
    })
    this.writeInteriorPortals()
    this.skyVersion++
    this.markData(affected)
  }

  // ---- data texture --------------------------------------------------------------------------
  // rooms:   [enclosed, lampStart, lampCount, portalStart] [portalCount, dayBounce.rgb]
  //          [coverY, roof, level, skyVisibility] [lampBounce.rgb, ceilingY]
  //          [grid min, hall gain] [grid size, published] [storey links, their count, end, end facing up]
  // lamps:   [pos.xyz, range] [rgb·intensity·on, wallShare] (exterior: cosInner, + [spot dir.xyz, cosOuter])
  // portals: [center.xyz, halfW] [normal.xyz, halfH] [radiance.rgb, neighbour] [floorY, mainLamp, gain, kind]
  // halls:   see `writeHalls`, after the exterior grids
  // storeys: see `StoreyBlends.write`, after the halls
  // exterior grids: [origin.xz, reciprocal cell size] [offset, count, minY, maxY] per cell,
  // then active indices packed four per texel.
  private portalBase = 0
  private spillGrid = new ExteriorLightGrid([], 0, 0, 0)
  private lampGrid = new ExteriorLightGrid([], 0, 0, 0)
  private halls: ReturnType<typeof openHalls> = []

  private allocateData() {
    // Members of an open-plan group share one pooled lamp list: write it once and point every
    // member at that range, so each lamp has a single texel that switches update.
    const lampLists = [...new Set(this.rooms.map((r) => r.lamps))]
    const nRoomLamps = lampLists.reduce((s, lamps) => s + lamps.length, 0)
    const nLamps = nRoomLamps + this.exteriorLamps.length
    const lampBase = this.rooms.length * ROOM_HEADER_STRIDE
    this.portalBase = lampBase + nLamps * 2 + this.exteriorLamps.length
    const base = this.portalBase + this.portals.length * PSTRIDE
    const texels = base + this.portals.length + this.exteriorLamps.length + 4
    const dataWidth = Math.min(DATA_W, this.map.textureLimit)
    const rows = Math.max(1, Math.ceil(texels / dataWidth))
    this.data = new Float32Array(dataWidth * rows * 4)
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
      const level = this.map.gpuLevel(r.levelIndex)
      this.set(h + 2, r.coverY, Number(r.coverIsRoof), level, r.skyVisibility)
      this.set(h + 3, 0, 0, 0, r.ceilingY)
      const { min } = r.bounds
      const size = r.bounds.getSize(new Vector3())
      this.set(h + 4, min.x, min.y, min.z, Math.min(size.x, size.y, size.z) > 0 ? 1 : 0)
      this.set(h + 5, size.x, size.y, size.z, 0)
      const next = this.levels[this.map.levelAbove(r.levelIndex)]?.y
      this.set(h + 6, 0, 0, ...roomEnds(r, next, this.storeyBlends.passed.get(i)))
    })
    const oldGlow = this.u.glow.value as DataTexture
    const width = Math.min(DATA_W, Math.max(1, this.rooms.length))
    this.u.glow.value = emptyTexture(width, Math.max(1, Math.ceil(this.rooms.length / width)))
    oldGlow.dispose()
    this.writeLampBounce()
    // Exterior lamps after the room lamps — evaluated analytically on outside surfaces.
    const extLampStart = lampBase + lamp * 2
    const exterior: ExteriorLight[] = []
    this.exteriorLamps.forEach((l, i) => {
      const texel = extLampStart + i * EXT_STRIDE
      this.lampTexel.set(l, texel)
      this.set(texel, l.position.x, l.position.y, l.position.z, exteriorLampRange(l))
      if (l.intensity > 0) {
        const x = this.data[texel * 4]!
        const y = this.data[texel * 4 + 1]!
        const z = this.data[texel * 4 + 2]!
        const radius = this.data[texel * 4 + 3]!
        exterior.push({ index: i, lamp: l, x, z, radius, low: y - radius, high: y + radius })
      }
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
    const spill: ExteriorLight[] = []
    this.portals.forEach((p, k) => {
      const t = this.portalBase + k * PSTRIDE
      this.set(t, p.center.x, p.center.y, p.center.z, p.width / 2)
      this.set(t + 1, p.normal.x, p.normal.y, p.normal.z, p.height / 2)
      const room = this.rooms[p.room]!
      let main: RoomLamp | undefined
      const stacked = this.tieredLamps && room.ceilingY - room.centroid.y > 9
      for (const lamp of room.lamps) {
        if (!main || lamp.intensity > main.intensity) main = lamp
        else if (stacked && !lamp.itemId && !main.itemId && lamp.intensity === main.intensity) {
          const dy = Math.abs(lamp.position.y - p.center.y)
          if (dy < Math.abs(main.position.y - p.center.y)) main = lamp
        }
      }
      this.set(t + 2, 0, 0, 0, p.neighbor)
      // A curved or closed boundary can fit a chord through the room. Keep its
      // sky access and diffuse bounce, but never light from an interior plane.
      let directionalGain = p.gain
      if (p.kind === 2 && !p.doorId) {
        const { x, y, z } = p.center
        const dx = p.normal.x * 0.45
        const dz = p.normal.z * 0.45
        if (
          this.map.roomAt(x + dx, y, z + dz) === p.room &&
          this.map.roomAt(x - dx, y, z - dz) === p.room
        ) {
          directionalGain = 0
        }
      }
      const source = main ? this.lampTexel.get(main)! : -1
      this.set(t + 3, room.centroid.y, source, directionalGain, p.kind)
      if (main && main.intensity > 0 && p.kind !== 1 && (p.doorId || directionalGain > 0.01)) {
        spill.push({
          index: k,
          lamp: main,
          portal: p,
          x: this.data[t * 4]!,
          z: this.data[t * 4 + 2]!,
          low: Math.fround(this.data[(t + 3) * 4]! - Math.fround(0.18)),
          radius: 0,
          high: 0,
        })
      }
    })
    const limit = this.map.textureLimit
    // Reserve the other LUT slices, three texels per reflection probe and
    // row padding. Cap each grid at 2 MiB even on large devices.
    const otherSlices =
      (this.map.u.index.value.image.data.length + this.map.u.levels.value.image.data.length) / 4 +
      this.rooms.length * 3
    const available = Math.min(limit * limit - otherSlices, dataWidth * limit) - base - dataWidth
    const budget = Math.min(131_072, Math.floor(available / 2))
    this.spillGrid = new ExteriorLightGrid(spill, base, this.portals.length, budget)
    const start = base + this.spillGrid.texels
    this.lampGrid = new ExteriorLightGrid(exterior, start, this.exteriorLamps.length, budget)
    const hallStart = start + this.lampGrid.texels
    const blendStart = hallStart + hallTexels(this.halls)
    const required = Math.ceil((blendStart + this.storeyBlends.texels + 4) / dataWidth)
    if (required > rows) {
      const data = new Float32Array(dataWidth * required * 4)
      data.set(this.data)
      this.data = data
    }
    this.storeyBlends.write(this.data, blendStart, (room, at, count) => {
      const texel = room * ROOM_HEADER_STRIDE + 6
      this.set(texel, at, count, this.data[texel * 4 + 2]!, this.data[texel * 4 + 3]!)
    })
    this.lightingRevision++
    this.u.data.value = daylightTable(this.data, dataWidth)
    this.u.portalBase.value = this.portalBase
    this.u.extLampStart.value = extLampStart
    this.u.hallStart.value = hallStart
    this.u.hallCount.value = this.halls.length
    this.writeActiveLists()
  }

  private writeActiveLists() {
    this.spillGrid.write(this.data, this.u.spillMin.value, this.u.spillMax.value)
    this.lampGrid.write(this.data, this.u.lampMin.value, this.u.lampMax.value)
    writeHalls(this.halls, this.data, this.u.hallStart.value)
  }

  private markData(affected?: Set<number>) {
    this.lightingRevision++
    this.resetGI(affected ?? this.rooms.keys())
    this.u.data.value.version++
  }

  /** Marks one room's GI probe tile as published in the shader header without resetting other rooms. */
  markRoomGIPublished(roomIndex: number) {
    if (roomIndex < 0 || roomIndex >= this.rooms.length) return
    const slot = (roomIndex * ROOM_HEADER_STRIDE + 5) * 4 + 3
    if (this.data[slot] !== 1) {
      this.data[slot] = 1
      this.u.data.value.version++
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
      if (dirty) this.u.data.value.version++
      return
    }
    this.gi.invalidateRooms(roomIndices)
  }

  private writeLamp(l: RoomLamp) {
    const exterior = this.exteriorLamps.includes(l)
    const k = l.on ? (exterior ? exteriorCandela(l) : l.intensity) : 0
    const rooms = (this.lampRooms.get(l.carried?.from ?? l) ?? []).map((i) => this.rooms[i]!)
    const w = exterior ? (l.spot?.cosInner ?? -1) : wallShare(l, rooms)
    const zone = rooms[0]?.zone
    const hue = zone && this.bounceHues.get(zone.group ?? zone.id)
    const { r, g, b } = tintBounced(l.color.clone(), hue, LAMP_BOUNCED)
    this.set(this.lampTexel.get(l)! + 1, r * k, g * k, b * k, w)
  }

  /** 0…1: how much a room's `lamp` is a wall lamp, lighting the wall it hangs on from close by. */
  wallShare(lamp: RoomLamp) {
    const texel = this.lampTexel.get(lamp)
    return texel === undefined ? 0 : this.data[(texel + 1) * 4 + 3]!
  }

  /**
   * Physically normalized split-flux inter-reflection from lit lamps, pooled per open-plan group
   * and stored in header texel `h3.rgb`. Strictly 0 when all lamps are off; soft-capped at
   * `LAMP_BOUNCE_MAX` so multi-fixture halls keep rich twilight contrast instead of flooding.
   */
  private writeLampBounce() {
    const groupBounce = new Map<string, Color>()
    const groupGlow = new Map<string, Color>()
    for (const r of this.rooms) {
      const key = r.zone.group ?? r.zone.id
      if (groupBounce.has(key)) continue
      // Match the old fragment loop's order and f32 accumulation, including open-plan groups.
      const glow = new Color(0, 0, 0)
      groupGlow.set(key, glow)
      for (const l of r.lamps) {
        const offset = (this.lampTexel.get(l)! + 1) * 4
        glow.r = Math.fround(glow.r + this.data[offset]!)
        glow.g = Math.fround(glow.g + this.data[offset + 1]!)
        glow.b = Math.fround(glow.b + this.data[offset + 2]!)
      }
      const bounce = lampBounce(r.lamps, r.lampSurfaces ?? r.surfaces, carriedLevel)
      groupBounce.set(key, tintBounced(bounce, this.bounceHues.get(key)))
    }
    const paneGlow = this.u.glow.value as DataTexture
    const data = paneGlow.image.data as Float32Array
    this.rooms.forEach((r, i) => {
      const b = groupBounce.get(r.zone.group ?? r.zone.id)!
      this.set(i * ROOM_HEADER_STRIDE + 3, b.r, b.g, b.b, r.ceilingY)
      const grid = (i * ROOM_HEADER_STRIDE + 4) * 4 + 3
      // 0 = no probe grid. With its lamps off, whatever else lights a hall keeps its level.
      if (this.data[grid]) this.data[grid] = luminance(b) > 0 ? r.hallGain : 1
      const glow = groupGlow.get(r.zone.group ?? r.zone.id)!
      data[i * 4] = glow.r
      data[i * 4 + 1] = glow.g
      data[i * 4 + 2] = glow.b
    })
    paneGlow.needsUpdate = true
  }

  /** Interior portals emit the neighbour room's average radiance: L = E_avg·ρ/π (lamps + daylight). */
  private writeInteriorPortals() {
    const lampGain = this.lampGain.value as number
    this.portals.forEach((p, k) => {
      if (p.kind !== 1) return
      const nb = this.rooms[p.neighbor]!
      const lampCol = new Color(0, 0, 0)
      let full = 0
      const part = lampParts(nb)
      for (const l of nb.lamps) {
        lampCol.add(l.color.clone().multiplyScalar(l.on ? part(l) : 0))
        full += part(l) * ((l.color.r + l.color.g + l.color.b) / 3)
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
    // A tile near none of these keeps its samples, a run of samples near none keeps its opening.
    const changedHoles: Box3[] = []
    const changedReaches: Box3[] = []
    const changedDoor = ({ hole, reach }: CachedDoorEntry) => {
      changedHoles.push(hole)
      changedReaches.push(reach)
    }
    const doors = new RoomBoundsGrid<CachedDoorEntry>()
    for (const opening of input.openings) {
      yield
      if (opening.kind !== 'door') continue
      // A storey that repeats another has the same nodes in another place: the id is not a key.
      const { roomSourceId: key, roomRevision: revision } = opening.object.userData
      const before = previous?.doorCache.get(key)
      let entry = before
      if (!entry || entry.revision !== revision) {
        const box = new Box3().setFromObject(opening.object)
        entry = {
          id: opening.id,
          revision,
          box,
          hole: box.clone().expandByScalar(0.05),
          reach: box.clone().expandByScalar(0.25),
        }
        changedDoor(entry)
        if (before) changedDoor(before)
      }
      this.doorOrder.push(key)
      this.doorCache.set(key, entry)
      doors.add(entry, entry.reach)
    }
    for (const [key, door] of previous?.doorCache ?? [])
      if (!this.doorCache.has(key)) changedDoor(door)
    const doorOrderChanged = !previous || !sameRefList(previous.doorOrder, this.doorOrder)
    ray.far = 0.9
    const wallGrid = new MeshGrid()
    const changedWalls = yield* wallGrid.build(
      input.walls.map((wall) => wall.object),
      previous?.wallGridBoxes,
      this.wallGridBoxes,
    )
    const documentWallGrid = new RoomBoundsGrid<DocumentRoomWall>()
    for (const wall of input.documentWalls ?? []) {
      const key = `${wall.levelIndex}|${wall.id}`
      const before = previous?.docWallBoxes.get(key)
      let entry = before
      if (!entry || entry.revision !== wall.revision) {
        entry = { revision: wall.revision, box: documentWallWorldBox(wall) }
        changedWalls.push(entry.box)
        if (before) changedWalls.push(before.box)
      }
      this.docWallBoxes.set(key, entry)
      documentWallGrid.add(wall, entry.box)
    }
    for (const [key, { box }] of previous?.docWallBoxes ?? [])
      if (!this.docWallBoxes.has(key)) changedWalls.push(box)
    const reuseTiles =
      !!previous &&
      changedWalls.length <= MAX_LOCAL_CHANGES &&
      changedHoles.length <= MAX_LOCAL_CHANGES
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
    // What else the test of an edge reads from the rooms on its sides.
    const kindsOf = (roomIds: readonly number[]) =>
      roomIds
        .map((id) => {
          const room = this.rooms[id - 1]
          return `${room?.enclosed ? 1 : 0}:${room?.levelIndex}`
        })
        .join()
    const walk = function* (this: RoomLighting, tile: TileCells): Generator<void> {
      const { cells, stride, i0, j0, x0, z0, ci0, cj0, level: l } = tile
      const address = `${l}|${Math.round(x0 / CELL) + i0}|${Math.round(z0 / CELL) + j0}`
      const cached = previous?.openingTiles.get(address)
      // The tile lies in its building's turned frame: points and directions go back to the world.
      const [cos, sin] = tile.turn
      const floorY = this.levels[l]?.y ?? 0
      // A uniform tile owns only its east and south edges. Most tiles in large
      // halls have no boundary at all, so skip wall queries and revision keys.
      if (tile.uniform) {
        const first = cells[j0 * stride + i0]
        let boundary = false
        for (let k = 0; k < TILE; k++) {
          if (
            cells[(j0 + k) * stride + i0 + TILE] !== first ||
            cells[(j0 + TILE) * stride + i0 + k] !== first
          ) {
            boundary = true
            break
          }
        }
        if (!boundary) {
          if (tile.revision && cached?.strip === tile.revision && cached.key === '') {
            this.openingTiles.set(address, cached)
            this.reusedOpeningTiles++
          } else
            this.openingTiles.set(address, {
              strip: tile.revision,
              key: '',
              samples: [],
              floorY,
              cos,
              sin,
              box: new Box3(),
              roomIds: [],
              roomKinds: '',
            })
          return
        }
      }
      if (
        reuseTiles &&
        tile.revision &&
        cached?.strip === tile.revision &&
        cached.floorY === floorY &&
        cached.cos === cos &&
        cached.sin === sin &&
        cached.roomKinds === kindsOf(cached.roomIds) &&
        !intersectsAnyBox(cached.box, changedWalls) &&
        !intersectsAnyBox(cached.box, changedHoles)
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
      const localDoors = doors
        .near(box)
        .map((entry) => entry.hole)
        .filter((hole) => hole.intersectsBox(box))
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
      const roomKinds = kindsOf(roomIds)
      const key = JSON.stringify([
        floorY,
        cos,
        sin,
        roomIds,
        roomKinds,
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
        // A carried volume has no new exterior openings at every intermediate storey.
        if (this.rooms[a]?.levelIndex !== l && this.rooms[b]?.levelIndex !== l) return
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
          if (documentWallBlocks(ray, documentWalls, localDoors)) return
          if (!nearby.length) continue
          // The expanded tile already contains the full 90 cm segment.
          if (blocksOpening(ray, nearby, localDoors)) return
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
            const at = j * stride + i
            const cell = cells[at]
            if (cell === cells[at + 1] && cell === cells[at + stride]) continue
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
        roomKinds,
      })
      yield
    }

    const finish = function* (this: RoomLighting): Generator<void, Opening[]> {
      const openings: Opening[] = []
      // Boundary samples a step apart along an edge belong to one opening. Off the grid axes (a
      // rotated building) the edge is a staircase of cells, so adjacency is by distance.
      const gap = Math.max(0.45, CELL * 3)
      const reusePairs = !doorOrderChanged && changedReaches.length <= MAX_LOCAL_CHANGES
      for (const [pairKey, s] of samples) {
        yield
        const sources = sampleSources.get(pairKey)!
        const floorY = this.levels[s.level]?.y ?? 0
        const aCeilingY = this.rooms[s.a]!.ceilingY
        const bCeilingY = s.b >= 0 ? this.rooms[s.b]!.ceilingY : undefined
        const cached = previous?.openingPairCache.get(pairKey)
        if (
          reusePairs &&
          cached &&
          cached.floorY === floorY &&
          cached.aCeilingY === aCeilingY &&
          cached.bCeilingY === bCeilingY &&
          sameRefList(cached.sources, sources) &&
          !intersectsAnyBox(cached.bounds, changedReaches)
        ) {
          openings.push(...cached.openings)
          this.openingPairCache.set(pairKey, cached)
          this.reusedOpeningPairs++
          continue
        }
        this.recomputedOpeningPairs++
        const found: Opening[] = []
        const bounds = new Box3()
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
          const opening = this.openingFromRun(members, s, doors)
          bounds.expandByPoint(opening.center.clone().setY(floorY + 1))
          found.push(opening)
        }
        openings.push(...found)
        this.openingPairCache.set(pairKey, {
          sources,
          floorY,
          aCeilingY,
          bCeilingY,
          bounds,
          openings: found,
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
    doors: RoomBoundsGrid<CachedDoorEntry>,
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
    const point = c.clone().setY(floorY + 1)
    const door = doors.near(new Box3(point, point))[0]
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
   * The room a surface is seen from (−1 outside). The map grows each room some 20 cm into its walls
   * and up to a cell past them, so a face is of a room only where that room is still there 30 cm in
   * front of it. Asked any closer, the outside of a thin wall reads as the room behind it, in
   * patches as the cells fall. Among rooms the nearer one wins, as 30 cm can lie across a partition,
   * but past the cell that the partition itself is in. Floor tops have to clear the map's 12 cm
   * level bias.
   */
  probeRoomNode(): N {
    const facing = property('vec3')
    const found = Fn((builder: N) => {
      const normal = builder.isFlatShading()
        ? normalWorldGeometry
        : negateOnBackSide(normalWorldGeometry)
      facing.assign(normal)
      const room = int(-1).toVar()
      Loop({ start: int(0), end: int(2), type: 'int', condition: '<' }, ({ i }) => {
        const offset = select(i.equal(0), float(0.3), float(CELL + 0.02))
        // Resolve the offset before the nested map loops reuse the TSL index.
        const point = positionWorld.add(normal.mul(vec3(offset, 0.18, offset))).toVar()
        const at = this.roomAtNode(point).toVar()
        If(at.greaterThanEqual(0), () => {
          room.assign(at)
        })
        If(room.lessThan(0), () => {
          Break()
        })
      })
      return room
    })()
    this.probeFacing.set(found, facing)
    return found
  }

  /** The way the surface each of these probes looked from is facing. */
  private readonly probeFacing = new WeakMap<object, N>()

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
    return this.map.lut.roomTexel(int(i))
  }

  /** Materialize the header in the same flow as the room address. Passing lazy texture
   * expressions into independent TSL branches re-emits the loads in every branch. */
  probeHeader(probeRoom: N, shaded = this.probeFacing.has(probeRoom)) {
    const h0 = property('vec4')
    const h1 = property('vec4')
    const h2 = property('vec4')
    const h3 = property('vec4')
    const h6 = property('vec4')
    const level = property('vec4')
    const facing = this.probeFacing.get(probeRoom)
    const room = Fn(() => {
      const index = int(probeRoom).toVar()
      If(index.greaterThanEqual(0), () => {
        const base = index.mul(ROOM_HEADER_STRIDE)
        h0.assign(this.texel(base))
        h1.assign(this.texel(base.add(1)))
        h2.assign(this.texel(base.add(2)))
        h3.assign(this.texel(base.add(3)))
        h6.assign(this.texel(base.add(6)))
        level.assign(this.map.levelTexel1(h2.z))
        // The map has no top: it goes on over the last floor, and over a room taller than its own.
        const end = facing ? select(facing.y.greaterThan(0.2), h6.w, h6.z) : h6.z
        index.assign(select(positionWorld.y.sub(level.z).greaterThan(end), int(-1), index))
      })
      return index
    })().toVar()
    const probe = { room, header: [h0, h1, h2, h3, level] as const, blend: null as N }
    if (shaded) {
      probe.blend = this.storeys.blend(room, h6, level, facing, probeRoom)
    }
    return probe
  }

  private readonly storeys = new StoreyShading({
    stride: ROOM_HEADER_STRIDE,
    texel: (i) => this.texel(i),
    level: (i) => this.map.levelTexel1(i),
  })

  /** See `StoreyShading.across`. */
  acrossStoreys(room: N, visit: (room: N, share: N, beside: N) => void) {
    this.storeys.across(room, visit)
  }

  /**
   * vec4(irradiance, enclosure):
   *  irradiance — lamp + portal + bounce diffuse irradiance (linear)
   *  enclosure  — multiplier for the sky IBL (1 outdoors, `indoorEnv` in enclosed rooms)
   */
  lightingNode(probeRoom: N, probe = this.probeHeader(probeRoom, true)): N {
    return Fn(() => {
      const light = vec4(0).toVar()
      this.storeys.headersAcross(probe, (header, room, share, beside) => {
        light.addAssign(
          this.diffuseLighting(room, ...(header as [N, N, N, N, N]), beside).mul(share),
        )
      })
      return light
    })()
  }

  private diffuseLighting = Fn(
    ([probeRoom, h0, h1, h2, h3, level, beside]: [N, N, N, N, N, N, N], builder?: N) => {
      const room = int(probeRoom).toVar()
      const irr = vec3(0).toVar()
      const enclosure = float(1).toVar()
      If(room.greaterThanEqual(0), () => {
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
        const graze = vec3(0).toVar()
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
          lampIrr.addAssign(
            c.xyz
              .mul(atten)
              .mul(wrap)
              .mul(lampDistribution(Ldir, c.w, normalWorld, d)),
          )
          graze.addAssign(c.xyz.mul(win).mul(lampGraze(d2, dot(Nw, Ldir), c.w)))
          graze.addAssign(c.xyz.mul(win).mul(lampTablePool(L, c.w)))
        })
        // RoomGIGrid.tick requires a GPUDevice. The WebGL path always uses the
        // analytical bounce, so never bind its empty 3D placeholder in GLSL.
        const gridMin = this.texel(room.mul(ROOM_HEADER_STRIDE).add(4))
        const gridSize = this.texel(room.mul(ROOM_HEADER_STRIDE).add(5))
        const useGrid = builder?.renderer.backend.isWebGLBackend
          ? null
          : this.gi.published
              .greaterThan(0)
              .and(this.gi.presented.greaterThan(0))
              .and(gridSize.w.greaterThan(0.5))
              .and(h0.x.greaterThan(0.5))
              .and(h2.w.greaterThan(0))
              .and(this.openToSky(h2, level).not())
              .and(gridMin.w.greaterThan(0))
              // A storey that lights the next one does so with what it has at its edge.
              .and(P.y.greaterThanEqual(gridMin.y.sub(0.02)).or(beside))
              .and(P.y.lessThanEqual(h3.w.add(0.02)).or(beside))
              .and(this.gi.capturing.lessThan(0.5))
        const probesEnabled = builder?.context?.roomProbesEnabled !== false
        const weight: Node<'float'> =
          useGrid && probesEnabled
            ? select(
                useGrid,
                select(room.equal(this.gi.lastPublished), this.gi.blend, float(1)),
                float(0),
              )
            : float(0)
        const analytical = float(1).sub(weight).mul(this.gi.capturing.oneMinus())
        const fill = roomFillNode(P, Nw, builder?.context?.lowRoomFill).toVar()
        const skyFillOf = (day: N, lamps: N) =>
          skyFillNode(lamps.mul(this.lampGain), day.mul(this.bounceGain), this.gi.capturing)
        const windowFill = skyFillOf(h1.yzw, h3.xyz).toVar()
        const daylightBounceGain = this.bounceGain
          .mul(Nw.y.mul(-0.2).add(1))
          .mul(analytical.mul(fill))
        const bounceDir = bounceFacing(Nw)
        const hall = hallGainNode(gridMin.w).toVar()
        lampIrr.addAssign(h3.xyz.mul(bounceDir).mul(analytical).mul(hall))
        lampIrr.assign(softClampLight(lampIrr, this.lampMaxE))
        irr.addAssign(lampIrr.add(softClampGraze(graze)).mul(this.lampGain).mul(this.lampView))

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
          const gain = m.z
            .mul(select(isWindow, float(1), this.softRooms))
            .mul(select(isInterior, float(1), windowFill))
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
          portalIrr.addAssign(
            c.xyz.mul(A).mul(cosE).mul(cosR).div(d2.mul(Math.PI).add(A)).mul(gain),
          )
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
              nbLamps.addAssign(
                lc.xyz
                  .mul(lwin.div(max(ld2, LAMP_MIN_D2)))
                  .mul(max(dot(Nw, Ldir).mul(0.78).add(0.22), 0))
                  .mul(lampDistribution(Ldir, lc.w, normalWorld, ld)),
              )
            })
            const nbHall = hallGainNode(this.texel(nb.mul(ROOM_HEADER_STRIDE).add(4)).w)
            nbLamps.addAssign(g3.xyz.mul(bounceDir).mul(analytical).mul(nbHall))
            nbLamps.assign(softClampLight(nbLamps, this.lampMaxE))
            const lamps = this.lampGain.mul(this.lampView)
            const mine = lampIrr.mul(lamps).add(h1.yzw.mul(daylightBounceGain).mul(windowFill))
            const theirs = nbLamps
              .mul(lamps)
              .add(g1.yzw.mul(daylightBounceGain).mul(skyFillOf(g1.yzw, g3.xyz)))
            fade.addAssign(theirs.sub(mine).mul(w))
            const nbLevel = this.map.levelTexel1(g2.z)
            const nbSkyScale = select(
              g1.x.greaterThan(0.5),
              mix(float(0.85), float(1.0), g2.w),
              g2.w,
            )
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
        patchIrr.mulAssign(windowFill)
        irr.addAssign(patchIrr.mul(this.skyPatch).mul(this.portalGain).mul(Math.PI))
        irr.addAssign(portalIrr.mul(this.portalGain).mul(Math.PI))
        // Internally reflected component: near-uniform fill; ceilings catch a bit more (light
        // arrives mostly from the sunlit floor), floors a bit less.
        irr.addAssign(h1.yzw.mul(daylightBounceGain).mul(windowFill))
        if (useGrid && probesEnabled) {
          If(useGrid, () => {
            const bentNormal = builder?.context.getBentNormal?.(builder)
            irr.addAssign(
              this.gi
                .irradiance(room, P, Nw, gridMin.xyz, gridSize.xyz, bentNormal ?? Nw)
                .mul(weight.mul(fill).mul(hall)),
            )
          })
        }
      })
      return vec4(irr, enclosure)
    },
  )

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
  roomSpecularNode(probeRoom: N, rough: N, probe = this.probeHeader(probeRoom, true)): N {
    return Fn(() => {
      const light = vec3(0).toVar()
      this.storeys.headersAcross(probe, (header, room, share) => {
        light.addAssign(this.specular(room, rough, ...header).mul(share))
      })
      return light
    })()
  }

  private specular = Fn(([probeRoom, rough, h0, h1, h2, h3, level]: N[], builder?: N) => {
    const room = int(probeRoom).toVar()
    const spec = vec3(0).toVar()
    If(room.greaterThanEqual(0), () => {
      If(h0.x.greaterThan(0.5).and(this.openToSky(h2, level).not()), () => {
        const P = positionWorld.sub(vec3(0, level.z, 0))
        const N = normalWorld
        const V = normalize(cameraPosition.sub(positionWorld))
        const R = reflect(V.negate(), N)
        const r = clamp(rough, 0.04, 1.0)
        const r2 = r.mul(r)

        // 1. Analytic roughness-widened GGX highlights from the room's lit lamps + lamp energy sum.
        const lampSpec = vec3(0).toVar()
        const glint = vec3(0).toVar()
        const lampAmbient = vec3(0).toVar()
        const aSpec = clamp(r2.add(0.06), 0.06, 0.95)
        const lobe = lampHighlight(builder, N, V, aSpec)
        Loop({ start: int(0), end: int(h0.z), type: 'int', condition: '<' }, ({ i }: N) => {
          const a = this.texel(int(h0.y).add(i.mul(2)))
          const c = this.texel(int(h0.y).add(i.mul(2)).add(1))
          const L = a.xyz.sub(P)
          const d2 = dot(L, L)
          const d = max(d2.sqrt(), 1e-4)
          const Ldir = L.div(d)
          const win = clamp(float(1).sub(d.div(a.w).pow(4)), 0, 1).pow(2)
          const light = c.xyz
            .mul(win.div(max(d2, LAMP_MIN_D2)))
            .mul(lampDistribution(Ldir, c.w, normalWorld, d))
          lampAmbient.addAssign(light)
          // `specRoughFade` zeroes `lampSpec` at roughness >= 0.68; skip GGX lobe math for matte surfaces.
          If(r.lessThan(0.68), () => {
            lampSpec.addAssign(light.mul(lobe(Ldir)))
            If(c.w.mul(daylightUniforms.ultraCloseLight).greaterThan(0), () => {
              glint.addAssign(c.xyz.mul(win).mul(lampGlint(N, V, Ldir, d, aSpec, c.w)))
            })
          })
        })

        // Fade analytic GGX on satin/matte wood, plaster & ceilings so lamps only glint on glossy
        // and metallic surfaces (cars, chrome, marble, glass) without ceiling/floor specular blobs.
        const lampsGain = this.lampGain.mul(this.lampView)
        const specRoughFade = smoothstep(0.68, 0.2, r)
        const ceilingSpecMask = float(1).sub(smoothstep(-0.35, -0.75, N.y))
        const specGain = lampsGain.mul(0.45).mul(specRoughFade).mul(ceilingSpecMask)
        spec.addAssign(softClampLight(lampSpec.mul(specGain), 5))
        spec.addAssign(softClampGlint(glint.mul(specGain)))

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
        const lampEnvIrr = softClampLight(lampAmbient.add(h3.xyz), this.lampMaxE).mul(lampsGain)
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

  /** Return (texel offset, count, component stride). A missed box reads no LUT texels. */
  private exteriorCell(P: N, lo: N, hi: N) {
    const cell = vec3(0).toVar()
    If(P.greaterThanEqual(lo.xyz).all().and(P.lessThanEqual(hi.xyz).all()), () => {
      If(hi.w.lessThan(0), () => {
        const n = hi.w.negate()
        const base = int(lo.w)
        const transform = this.texel(base).toVar()
        const xy = P.xz.sub(transform.xy).mul(transform.zw).clamp(0, n.sub(1))
        const index = int(xy.y).mul(int(n)).add(int(xy.x))
        const range = this.texel(base.add(1).add(index)).toVar()
        If(P.y.greaterThanEqual(range.z).and(P.y.lessThanEqual(range.w)), () => {
          cell.assign(vec3(range.xy, 1))
        })
      }).Else(() => {
        cell.assign(vec3(lo.w, hi.w, 4))
      })
    })
    return cell
  }

  private exteriorIndex(cell: N, i: N) {
    const k = i.mul(int(cell.z))
    return int(this.texel(int(cell.x).add(k.div(4))).element(k.mod(4)))
  }

  /** Project the main lamp and pane glow above each storey floor minus 18 cm. */
  exteriorSpillNode = Fn(([P, Nw]: [N, N]) => {
    const total = vec3(0).toVar()
    const cell = this.exteriorCell(P, this.u.spillMin, this.u.spillMax)
    Loop({ start: int(0), end: int(cell.y), type: 'int', condition: '<' }, ({ i }: N) => {
      const portal = this.exteriorIndex(cell, i)
      const base = this.u.portalBase.add(portal.mul(PSTRIDE))
      const m = this.texel(base.add(3)).toVar()
      // Floor-sorted lists let a terrace skip every window higher up the tower.
      If(P.y.lessThanEqual(m.x.sub(0.18)), () => {
        Break()
      })
      const a = this.texel(base)
      const b = this.texel(base.add(1))
      const gain = m.z.mul(select(m.w.lessThan(0.5), float(1), this.softRooms))
      If(gain.greaterThan(0.01), () => {
        const lampPos = this.texel(int(m.y)).xyz
        const lampCol = this.texel(int(m.y).add(1)).xyz
        const out = b.xyz.negate()
        const right = normalize(vec3(b.z.negate(), 0, b.x))
        // gobo: intersect lamp→P with the window plane
        const d = P.sub(lampPos)
        const denom = dot(d, out)
        const t = dot(a.xyz.sub(lampPos), out).div(max(denom, 1e-6))
        const X = lampPos.add(d.mul(t))
        const lx = abs(dot(X.sub(a.xyz), right))
        const ly = abs(X.y.sub(a.y))
        const soft = float(0.06)
        const inRect = smoothstep(a.w.sub(soft), a.w.add(soft), lx)
          .oneMinus()
          .mul(smoothstep(b.w.sub(soft), b.w.add(soft), ly).oneMinus())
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
        // On Ultra night, keep window spill bounded to its own storey overhang & front half-space
        // so lower tower windows never bleed upward through floor slabs onto upper fins/helipads.
        const aboveLintel = P.y.sub(a.y.add(b.w))
        const ceilMask = smoothstep(0, 0.12, aboveLintel).oneMinus()
        const frontMask = smoothstep(float(0.02), float(0.14), dot(P.sub(a.xyz), out))
        const ultraOcclude = mix(float(1), ceilMask.mul(frontMask), daylightUniforms.ultraNightGlow)
        total.addAssign(
          lampCol
            .mul(gobo.mul(1.4).add(glow.mul(0.35)))
            .mul(gain)
            .mul(ultraOcclude),
        )
      })
    })
    return total.mul(this.lampGain).mul(this.lampView).mul(this.spillGain)
  })

  private eachExteriorLamp(P: N, visit: (lamp: ExteriorLamp) => void) {
    const cell = this.exteriorCell(P, this.u.lampMin, this.u.lampMax)
    Loop({ start: int(0), end: int(cell.y), type: 'int', condition: '<' }, ({ i }: N) => {
      const lamp = this.exteriorIndex(cell, i)
      const base = this.u.extLampStart.add(lamp.mul(EXT_STRIDE))
      readExteriorLamp(P, (k) => this.texel(k ? base.add(k) : base), visit)
    })
  }

  /** Exterior lamps as sized sources sharing indoor soft clamp. */
  exteriorLampsNode = Fn(([P, Nw]: [N, N]) => {
    const out = vec3(0).toVar()
    this.eachExteriorLamp(P, (lamp) => out.addAssign(exteriorDiffuse(lamp, Nw)))
    addHallLight(out, (i) => this.texel(i), this.u.hallStart, this.u.hallCount, P, Nw)
    return softClampLight(out, this.lampMaxE).mul(this.lampGain).mul(this.lampView)
  })

  /** Their highlights on the surface being shaded. */
  exteriorHighlightNode(builder: NodeBuilder): N {
    return exteriorHighlight(builder, (P, visit) => this.eachExteriorLamp(P, visit))
      .mul(this.lampGain)
      .mul(this.lampView)
  }

  /** 1 where exterior lights may shine (outside, or rooms open to the sky), 0 inside. */
  exteriorMaskNode(probeRoom: N, probe = this.probeHeader(probeRoom)): N {
    const { room, header } = probe
    return this.exteriorMask(room, header[0], header[2], header[4])
  }

  private exteriorMask = Fn(([probeRoom, h0, h2, level]: [N, N, N, N]) => {
    const room = int(probeRoom).toVar()
    const mask = float(1).toVar()
    If(room.greaterThanEqual(0), () => {
      If(h0.x.greaterThan(0.5).and(this.openToSky(h2, level).not()), () => {
        mask.assign(0)
      })
    })
    return mask
  })

  // A pane can straddle two different rooms. Keep both signed samples and the original
  // max-ID tie break, but emit the directory/level/cluster walk only once.
  openingRoomNode = Fn(([p, normal]: [N, N]) => {
    const room = int(-1).toVar()
    const behind = p.sub(normal.mul(0.35)).toVar()
    const front = p.add(normal.mul(0.35)).toVar()
    Loop(2, ({ i }) => {
      // Capture the outer index before the nested building/level loops introduce their own i.
      const probe = select(i.equal(0), behind, front).toVar()
      const found = this.roomAtNode(probe).toVar()
      room.assign((max as N)(room, found))
    })
    return room
  })

  /** Linear lamp radiance of a room (its lit lamps) — the night tint of its window panes. */
  roomGlowNode = Fn(([room]: [N]) => {
    const glow = vec3(0).toVar()
    If(room.greaterThanEqual(0), () => {
      glow.assign(this.u.glow.load(ivec2(room.mod(DATA_W), room.div(DATA_W))).xyz)
    })
    return glow.div(glow.dot(vec3(0.33)).max(1))
  })
}

// ---- helpers -------------------------------------------------------------------------------

function emptyTexture(width = 1, height = 1): DataTexture {
  const tex = new DataTexture(
    new Float32Array(width * height * 4),
    width,
    height,
    RGBAFormat,
    FloatType,
  )
  tex.magFilter = tex.minFilter = NearestFilter
  tex.needsUpdate = true
  return tex
}

/** The daylight look's room system (one viewer canvas at a time). */
export const daylightRooms = new RoomLighting()
