import {
  kelvinToLinear,
  LAMP_OPTICS,
  type LampOptic,
  lampIntensityAt,
  lampOpticOf,
} from '../lib/lamp-optics'
import { recipeLights } from '../lib/light-sources'
import type { Ring } from '../lib/polygon-boolean'
import { direction, transformPoint } from '../procedural-items/spatial'
import type {
  AnyNode,
  GeometryArtifactManifest,
  ItemNode,
  ProceduralItemNode,
  WallNode,
  ZoneNode,
} from '../schema'
import { isNativeWall } from '../schema/element-base-kinds'
import {
  distanceToSegment,
  pointInPolygon,
  polygonArea,
  type Vec2,
} from '../services/plan-geometry'
import { getWallCenterlineSegments } from '../systems/wall/wall-curve'
import { readOverhead } from './overhead'
import { type RoomReading, readRooms } from './room-readings'
import { levelIdOf, queryNodes } from './scene-queries'
import { ringBounds, type SitePlaces, type SitePoint, sitePlaces, siteRing } from './site-places'
import type { SceneNodes } from './types'

type Spot = NonNullable<GeometryArtifactManifest['lights'][number]['spot']>

/** One light of a fixture as it is drawn, in the site frame. */
export type Lamp = {
  nodeId: string
  name: string
  at: SitePoint
  /** Unit vector the beam points along. */
  axis: SitePoint
  intensity: number
  /** Metres it reaches, 0 for no limit. */
  distance: number
  color: string
  spot?: Spot
  /** The distribution its words give it, in place of its authored beam and colour. */
  optic?: LampOptic
  /** Whose words give it that. */
  opticFrom?: 'model' | 'name'
  /** What its model's own name or tags give it, this or another: renaming the lamp leaves that. */
  modelOptic?: LampOptic
  recolored: boolean
  /** Most of its light stays within a quarter turn. */
  narrow: boolean
  /** Storeys that show it: its own and each linked one. */
  storeys: number
}

export type LitRoom = {
  room: RoomReading
  storeys: number
  areaM2: number
  /** Share of the room's outline that a wall stands on. */
  walled: number
  /** Floor to what is over the middle of the room; null under the open. */
  heightM: number | null
  lamps: Lamp[]
  /** Share of each surface some lamp of the room sends light to; null with no such surface. */
  reached: { floor: number; walls: number | null; ceiling: number | null }
}

const NARROW_SPOT_DEG = 90
/** A lamp reaches a point it sends at least this share of its peak to. */
const REACHED = 0.1
/** Linear channels this far apart are two colours to the eye, not one white. */
const RECOLORED = 0.2
const SAMPLES = 64
const WALL_STEP_M = 1
const FLOOR_SLACK_M = 0.3
const MIN_ROOM_HEIGHT_M = 1.5
/** Past this share of its floor in smaller rooms, a room is only the outline round them. */
const OUTLINE_ONLY = 0.5

const toLinear = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4

function normalized(rgb: readonly number[]): number[] {
  const peak = Math.max(...rgb, 1e-6)
  return rgb.map((channel) => channel / peak)
}

/** Whether a colour temperature shows another colour than the one authored. */
export function recolors(hex: string, kelvin: number): boolean {
  const digits = /^#?([\da-f]{6})$/i.exec(hex)?.[1]
  if (!digits) return false
  const authored = normalized(
    [0, 2, 4].map((at) => toLinear(Number.parseInt(digits.slice(at, at + 2), 16) / 255)),
  )
  const drawn = normalized(kelvinToLinear(kelvin))
  return authored.some((channel, at) => Math.abs(channel - drawn[at]!) > RECOLORED)
}

function shown(nodes: SceneNodes, node: AnyNode): boolean {
  for (let at: AnyNode | undefined = node, hops = 0; at && hops < 32; hops++) {
    if (at.visible === false && at.type !== 'site') return false
    at = at.parentId ? nodes[at.parentId] : undefined
  }
  return true
}

/** Every light the scene's items emit, as it is drawn. */
export function readLamps(nodes: SceneNodes, places: SitePlaces): Lamp[] {
  const lamps: Lamp[] = []
  const add = (
    node: ItemNode | ProceduralItemNode,
    light: Pick<Lamp, 'at' | 'axis' | 'intensity' | 'distance' | 'color' | 'spot'>,
  ) => {
    const asset = node.type === 'item' ? node.asset : undefined
    const spot = Boolean(light.spot)
    const optic = lampOpticOf({ name: node.name, asset, spot })
    const modelOptic = lampOpticOf({ asset, spot })
    lamps.push({
      ...light,
      nodeId: node.id,
      name: node.name ?? asset?.name ?? node.id,
      optic,
      opticFrom: optic && (optic === modelOptic ? 'model' : 'name'),
      modelOptic,
      recolored: Boolean(optic) && recolors(light.color, LAMP_OPTICS[optic!].kelvin),
      narrow: Boolean(optic) || (light.spot?.angle ?? 180) <= NARROW_SPOT_DEG,
      storeys: Math.max(1, places.storeys.get(levelIdOf(nodes, node.id) ?? '')?.length ?? 1),
    })
  }
  for (const item of queryNodes<ItemNode>(nodes, { type: 'item' })) {
    const effects = item.asset.interactive?.effects ?? []
    if (!effects.some((effect) => effect.kind === 'light') || !shown(nodes, item)) continue
    const pose = places.pose(item.id)
    if (!pose) continue
    for (const effect of effects) {
      if (effect.kind !== 'light') continue
      // A model's lamp keeps its offset upright; a script's turns and scales with its build.
      const at = item.source
        ? transformPoint(
            pose,
            effect.offset.map((value, axis) => value * item.scale[axis]!) as SitePoint,
          )
        : (pose.position.map((value, axis) => value + effect.offset[axis]!) as SitePoint)
      const axis = direction(pose, effect.spot?.direction ?? [0, -1, 0])
      const length = Math.hypot(...axis) || 1
      add(item, {
        at,
        axis: axis.map((value) => value / length) as SitePoint,
        intensity: effect.intensityRange[1],
        distance: effect.distance ?? 0,
        color: effect.color,
        ...(effect.spot ? { spot: effect.spot } : {}),
      })
    }
  }
  for (const item of queryNodes<ProceduralItemNode>(nodes, { type: 'procedural-item' })) {
    const pose = shown(nodes, item) ? places.pose(item.id) : null
    if (!pose) continue
    for (const light of recipeLights(item))
      add(item, {
        at: transformPoint(pose, light.position),
        axis: direction(pose, [0, -1, 0]),
        intensity: light.intensity,
        distance: light.distance,
        color: light.color,
      })
  }
  return lamps
}

/** Whether a lamp sends light to a point. Nothing in between is read: no furniture, no bounce. */
export function reaches(lamp: Lamp, point: SitePoint): boolean {
  const ray = point.map((value, axis) => value - lamp.at[axis]!)
  const length = Math.hypot(...ray)
  if (length < 1e-6) return true
  if (lamp.distance > 0 && length > lamp.distance) return false
  const along = ray.reduce((sum, value, axis) => sum + value * lamp.axis[axis]!, 0) / length
  const degrees = (Math.acos(Math.min(1, Math.max(-1, along))) * 180) / Math.PI
  if (lamp.optic) return lampIntensityAt(lamp.optic, degrees) >= REACHED
  return !lamp.spot || degrees <= lamp.spot.angle / 2
}

/** Points spread over a room's floor, a step apart that keeps their number down. */
function floorPoints(polygon: readonly Vec2[], areaM2: number): Vec2[] {
  const { x0, z0, x1, z1 } = ringBounds(polygon as Ring)
  const step = Math.max(0.5, Math.sqrt(areaM2 / SAMPLES))
  const points: Vec2[] = []
  for (let x = x0 + step / 2; x < x1; x += step)
    for (let z = z0 + step / 2; z < z1; z += step)
      if (pointInPolygon([x, z], polygon as Vec2[])) points.push([x, z])
  return points
}

/** Points along a room's outline, each with whether a wall stands there. */
function outlinePoints(polygon: readonly Vec2[], walls: readonly WallNode[]) {
  const lines = walls.flatMap((wall) =>
    getWallCenterlineSegments(wall).map(([a, b]) => ({
      a: [a.x, a.y] as Vec2,
      b: [b.x, b.y] as Vec2,
      near: (wall.thickness ?? 0.1) + 0.1,
    })),
  )
  return polygon.flatMap((from, index) => {
    const to = polygon[(index + 1) % polygon.length]!
    const count = Math.max(
      1,
      Math.round(Math.hypot(to[0] - from[0], to[1] - from[1]) / WALL_STEP_M),
    )
    return Array.from({ length: count }, (_, at) => {
      const t = (at + 0.5) / count
      const point: Vec2 = [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]
      return {
        point,
        wall: lines.some(({ a, b, near }) => distanceToSegment(point, a, b) <= near),
      }
    })
  })
}

const share = (lamps: readonly Lamp[], points: readonly SitePoint[]) =>
  points.filter((point) => lamps.some((lamp) => reaches(lamp, point))).length / points.length

/**
 * The indoor rooms with the lamps that stand in each and what those lamps send light to, and the
 * lamps that stand in none. A linked storey repeats its rooms: they are read once and counted.
 */
export function readLighting(nodes: SceneNodes): { rooms: LitRoom[]; outside: Lamp[] } {
  const places = sitePlaces(nodes)
  const overheadAt = readOverhead(nodes, places)
  const lamps = readLamps(nodes, places)
  const wallsOf = new Map<string, WallNode[]>()
  for (const wall of queryNodes(nodes, { type: 'wall' }))
    if (isNativeWall(wall) && wall.visible !== false && wall.parentId)
      wallsOf.set(wall.parentId, [...(wallsOf.get(wall.parentId) ?? []), wall])

  const found = readRooms(nodes).flatMap((room) => {
    const zone = nodes[room.id] as ZoneNode
    const toSite = places.storeys.get(room.levelId)?.[0]
    if (!room.indoor || !toSite || zone.polygon.length < 3) return []
    const areaM2 = polygonArea(zone.polygon)
    const points = floorPoints(zone.polygon, areaM2)
    if (!points.length) return []
    const middle = points[Math.floor(points.length / 2)]!
    const floorY = toSite([0, zone.floor?.elevation ?? 0, 0])[1]
    const at = toSite([middle[0], 0, middle[1]])
    const over = overheadAt([at[0], at[2]], floorY + MIN_ROOM_HEIGHT_M)
    return [
      {
        room,
        zone,
        toSite,
        areaM2,
        points,
        floorY,
        over,
        ring: siteRing(zone.polygon, toSite),
        pieces: new Set(room.pieces.map((piece) => piece.id)),
        lamps: [] as Lamp[],
      },
    ]
  })
  // One loop of walls round an open plan is a room of its own beside the rooms drawn in it.
  const spaces = found.filter((space) => {
    const within = found.filter(
      (other) => other.room.levelId === space.room.levelId && other.areaM2 < space.areaM2,
    )
    const taken = space.points.filter((point) =>
      within.some(({ zone }) => pointInPolygon(point, zone.polygon)),
    )
    return taken.length <= space.points.length * OUTLINE_ONLY
  })
  const outside: Lamp[] = []
  for (const lamp of lamps) {
    // An open hall holds the lamps hung high over it, unless a room above holds them.
    const home =
      spaces.find((space) => space.pieces.has(lamp.nodeId)) ??
      spaces
        .filter(
          (space) =>
            lamp.at[1] >= space.floorY - FLOOR_SLACK_M &&
            lamp.at[1] <= (space.over ?? Number.POSITIVE_INFINITY) + FLOOR_SLACK_M &&
            pointInPolygon([lamp.at[0], lamp.at[2]], space.ring),
        )
        .sort((a, b) => b.floorY - a.floorY || a.areaM2 - b.areaM2)[0]
    if (home) home.lamps.push(lamp)
    else outside.push(lamp)
  }
  return {
    outside,
    rooms: spaces.map((space): LitRoom => {
      const outline = outlinePoints(space.zone.polygon, wallsOf.get(space.room.levelId) ?? [])
      const height = space.over === null ? null : space.over - space.floorY
      const at = ([x, z]: Vec2, y: number): SitePoint => {
        const [sx, , sz] = space.toSite([x, 0, z])
        return [sx, y, sz]
      }
      const wallY = [0.4, 0.8].map((part) => space.floorY + part * (height ?? 3))
      const walls = outline
        .filter(({ wall }) => wall)
        .flatMap(({ point }) => wallY.map((y) => at(point, y)))
      return {
        room: space.room,
        storeys: places.storeys.get(space.room.levelId)!.length,
        areaM2: space.areaM2,
        walled: outline.filter(({ wall }) => wall).length / outline.length,
        heightM: height,
        lamps: space.lamps,
        reached: {
          floor: share(
            space.lamps,
            space.points.map((point) => at(point, space.floorY)),
          ),
          walls: walls.length ? share(space.lamps, walls) : null,
          ceiling:
            space.over === null
              ? null
              : share(
                  space.lamps,
                  space.points.map((point) => at(point, space.over!)),
                ),
        },
      }
    }),
  }
}
