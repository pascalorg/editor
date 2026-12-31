import { foldRoomName } from '../building/room-use'
import {
  area,
  intersection,
  type MultiPolygon,
  type Polygon,
  type Ring,
} from '../lib/polygon-boolean'
import { boxCorners, type Frame, transformPoint } from '../procedural-items/spatial'
import { capabilityOf } from '../registry/registry'
import type { FloorPlacedFootprint } from '../registry/types'
import {
  type AnyNode,
  type AnyNodeId,
  getScaledDimensions,
  type ItemNode,
  type ZoneNode,
} from '../schema'
import { isNativeBeam, isNativeColumn, isNativeStair } from '../schema/element-base-kinds'
import { itemPlanCornersInLevel, proceduralPlanCornersInLevel } from '../services/item-space'
import { convexHull } from '../services/plan-geometry'
import { isCeilingGeometry, isRoofGeometry } from '../services/roof-level'
import { getLevelElevations } from '../services/storey'
import type { RoomCheckIssue } from './room-checks'
import type { RoomReading } from './room-readings'
import { queryNodes } from './scene-queries'
import {
  bandPlan,
  ringBounds,
  type SitePlaces,
  type SitePoint,
  sitePlaces,
  siteRing,
  type ToSite,
  upright,
} from './site-places'
import type { SceneNodes } from './types'

/**
 * The floored rooms a scene leaves with nothing in them while it furnishes others: an attic with no
 * framing, a belfry with no bell frame, a cellar, a gallery. What fills a room is read wider than
 * the pieces filed under it (`readRooms`, by their centre): a roof truss hosted by the building, a
 * stair, a run that reaches in from the next room.
 */

/** A closet or a sliver under this owes nothing. */
const ROOM_MIN_M2 = 4
/** Less of a thing than this inside a room is a neighbour's, reaching through the wall. */
const REACH_MIN_M2 = 0.1
/** A thing of another host has to rise this far into a storey, or by half of itself, to stand in it. */
const RISE_MIN_M = 0.5
const NAMES_SHOWN = 6

const VOID_NAME =
  /\b(?:vides?|voids?|(?:double|triple)[ -](?:height|hauteur)|open(?:ing)? to (?:below|above)|open wells?|shafts?|tremies?|stair ?wells?|(?:lift|elevator) ?wells?|cage (?:d')?escaliers?|gaines?|chases?(?!')|plenums?|crawl ?spaces?)\b/

/** author_scene files every item of a roof as roof geometry, its trusses with its shells. */
const ROOF_FRAMING = /\b(?:truss(?:es)?|framing|rafters?|purlins?|charpentes?|fermes?)\b/

const isVoidName = (name: string) => VOID_NAME.test(foldRoomName(name).replace(/[-_]/g, ' '))

/** What stands somewhere: its plan and heights in the site frame, and the levels it is laid out on. */
type Mass = { plan: MultiPolygon; y0: number; y1: number; levelIds: ReadonlySet<string> }

/** The scene and where its storeys stand, with the frames resolved so far. */
type Scene = {
  nodes: SceneNodes
  places: SitePlaces
  byId: Map<string, AnyNode>
  frameCache: Map<string, Frame>
}

const rectangle = (x0: number, z0: number, x1: number, z1: number): Ring => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

function boxMass(min: SitePoint, max: SitePoint, toSite: ToSite, levelIds: Mass['levelIds']): Mass {
  const corners = boxCorners(min, max).map(toSite)
  const heights = corners.map(([, y]) => y)
  return {
    plan: [{ outer: convexHull(corners.map(([x, , z]) => [x, z])), holes: [] }],
    y0: Math.min(...heights),
    y1: Math.max(...heights),
    levelIds,
  }
}

/** What is drawn in a level's plan, for its rooms alone: one showing of a linked storey tells all. */
function levelMasses(scene: Scene, levelId: string, rings: Ring[], levelIds = new Set([levelId])) {
  const toSite = scene.places.storeys.get(levelId)?.[0]
  if (!toSite) return []
  return rings.map((ring): Mass => {
    return { plan: [{ outer: siteRing(ring, toSite), holes: [] }], y0: 0, y1: 0, levelIds }
  })
}

/**
 * An item standing on a storey, a building or the site, by the height bands of its build where it
 * has them. A façade shell and a roof's own geometry wrap rooms and fill none; what hangs on a wall
 * or a ceiling is `readRooms`' to file.
 */
function itemMasses(scene: Scene, item: ItemNode): Mass[] {
  const { nodes, places, byId } = scene
  if (item.transversal === 'envelope' || isCeilingGeometry(item)) return []
  if (isRoofGeometry(item) && !ROOF_FRAMING.test(foldRoomName(item.name ?? item.asset.name)))
    return []
  let host = item.parentId ? nodes[item.parentId] : undefined
  for (let hops = 0; host?.type === 'item' && hops < 16; hops++)
    host = host.parentId ? nodes[host.parentId] : undefined
  if (!host || !['level', 'slab', 'building', 'site'].includes(host.type)) return []
  const levelId = host.type === 'slab' ? host.parentId : host.type === 'level' ? host.id : null
  const levelIds = new Set(levelId ? [levelId] : [])

  const manifest = item.source?.manifest
  const built = manifest ? places.item(item) : []
  if (manifest && built.length)
    return built.flatMap((toSite) => {
      const bands = upright(toSite) ? (manifest.shape?.bands ?? []) : []
      return bands.length
        ? bands.map((band) => ({
            plan: bandPlan(band, toSite),
            y0: toSite([0, band.y0, 0])[1],
            y1: toSite([0, band.y1, 0])[1],
            levelIds,
          }))
        : [boxMass(manifest.bounds.min, manifest.bounds.max, toSite, levelIds)]
    })

  if (levelId) {
    const corners = itemPlanCornersInLevel(item, byId, scene)
    return corners ? levelMasses(scene, levelId, [convexHull(corners)]) : []
  }
  const pose = places.pose(item.id)
  if (!pose) return []
  const [width, height, depth] = getScaledDimensions(item)
  const toSite: ToSite = (point) => transformPoint(pose, point)
  return [boxMass([-width / 2, 0, -depth / 2], [width / 2, height, depth / 2], toSite, levelIds)]
}

const FITTINGS = [
  'stair',
  'cabinet',
  'shelf',
  'procedural-item',
  'hvac-equipment',
  'column',
  'beam',
] as const
type Fitting = Extract<AnyNode, { type: (typeof FITTINGS)[number] }>

const footprintRing = ({ position, dimensions, rotation }: Required<FloorPlacedFootprint>): Ring =>
  rectangle(-dimensions[0] / 2, -dimensions[2] / 2, dimensions[0] / 2, dimensions[2] / 2).map(
    ([x, z]) => {
      const [cos, sin] = [Math.cos(rotation[1]), Math.sin(rotation[1])]
      return [position[0] + x * cos + z * sin, position[2] - x * sin + z * cos]
    },
  )

/** A fitting's plan in its level: its footprints, else a step's breadth around where it stands. */
function fittingRings(scene: Scene, node: Fitting): Ring[] {
  if (isNativeBeam(node)) {
    const [dx, dz] = [node.end[0] - node.start[0], node.end[1] - node.start[1]]
    return [
      footprintRing({
        position: [(node.start[0] + node.end[0]) / 2, 0, (node.start[1] + node.end[1]) / 2],
        dimensions: [Math.hypot(dx, dz), node.depth, node.width],
        rotation: [0, -Math.atan2(dz, dx), 0],
      }),
    ]
  }
  if (node.type === 'procedural-item') {
    const corners = proceduralPlanCornersInLevel(node, scene.byId, scene)
    if (corners) return [convexHull(corners)]
  } else {
    const placed = capabilityOf(node, 'floorPlaced')
    const context = { nodes: scene.nodes as Readonly<Record<AnyNodeId, AnyNode>> }
    const footprints =
      placed?.footprints?.(node, context) ??
      (placed?.footprint ? [placed.footprint(node, context)] : [])
    if (footprints.length)
      return footprints.map((footprint) => footprintRing({ position: node.position, ...footprint }))
  }
  const [x, , z] = node.position
  return [rectangle(x - 0.3, z - 0.3, x + 0.3, z + 0.3)]
}

/** The storeys a node on a level stands in: its own, and for a stair every one it climbs through. */
function levelsStoodIn(node: Fitting, elevations: ReturnType<typeof getLevelElevations>) {
  const own = node.parentId ?? ''
  const from = elevations.get(own)
  const to = isNativeStair(node) && node.toLevelId ? elevations.get(node.toLevelId) : undefined
  const levelIds = new Set([own])
  if (from && to)
    for (const [id, { buildingId, ordinal }] of elevations)
      if (buildingId === from.buildingId && ordinal > from.ordinal && ordinal < to.ordinal)
        levelIds.add(id)
  return levelIds
}

/** Everything that can fill a room, in the site frame. Framing counts: a timber-framed attic is fitted. */
function readMasses(nodes: SceneNodes, places: SitePlaces): Mass[] {
  const elevations = getLevelElevations(nodes)
  // biome-ignore lint/plugin: a piece is posed through whatever hosts it
  const byId = new Map(Object.entries(nodes))
  const scene: Scene = { nodes, places, byId, frameCache: new Map() }
  const items = queryNodes<ItemNode>(nodes, { type: 'item' })
    .filter((item) => item.visible !== false)
    .flatMap((item) => itemMasses(scene, item))
  const fittings = queryNodes<Fitting>(nodes, { type: FITTINGS })
    .filter((node) => node.visible !== false && (!isNativeColumn(node) || node.role === 'post'))
    .flatMap((node) =>
      levelMasses(
        scene,
        node.parentId ?? '',
        fittingRings(scene, node),
        levelsStoodIn(node, elevations),
      ),
    )
  return [...items, ...fittings]
}

type PlanBox = ReturnType<typeof ringBounds>
const apart = (a: PlanBox, b: PlanBox) => a.x0 > b.x1 || b.x0 > a.x1 || a.z0 > b.z1 || b.z0 > a.z1

/** A room where its storey shows it: its plan in the site frame and the heights of the storey. */
type Place = { plan: Polygon; box: PlanBox; y0: number; y1: number }

function fills(mass: Mass & { box: PlanBox }, levelId: string, place: Place) {
  if (apart(mass.box, place.box)) return false
  if (!mass.levelIds.has(levelId)) {
    const rise = Math.min(mass.y1, place.y1) - Math.max(mass.y0, place.y0)
    if (rise <= 0 || rise < Math.min(RISE_MIN_M, (mass.y1 - mass.y0) / 2)) return false
  }
  const inside = area(intersection(mass.plan, place.plan))
  return inside > 1e-6 && inside >= Math.min(REACH_MIN_M2, area(mass.plan) / 2)
}

/**
 * The indoor, floored rooms with nothing in them, as one finding that names the largest first. It
 * says nothing until the scene is being furnished (one room holds a piece and there are two rooms at
 * least): a bare structure is not an unfinished one. Voids, shafts and closets are left out, and so
 * is a room on a hidden level, whose surroundings are not read.
 */
export function unpopulatedRoomIssue(
  rooms: readonly RoomReading[],
  nodes: SceneNodes,
): RoomCheckIssue | null {
  const floored = rooms.filter((room) => room.indoor && room.floor.held && !isVoidName(room.name))
  if (floored.length < 2 || !floored.some((room) => room.pieces.length)) return null

  const candidates = floored
    .filter((room) => !room.pieces.length)
    .map((room) => {
      const { polygon, holes = [] } = nodes[room.id] as ZoneNode
      const plan: Polygon = { outer: polygon, holes }
      return { room, plan, size: area([plan]) }
    })
    .filter(({ size }) => size >= ROOM_MIN_M2)
  if (!candidates.length) return null

  const places = sitePlaces(nodes)
  const masses = readMasses(nodes, places).map((mass) => ({
    ...mass,
    box: ringBounds(mass.plan.flatMap(({ outer }) => outer)),
  }))
  const elevations = getLevelElevations(nodes)
  const empty = candidates
    .filter(({ room, plan }) => {
      const storeys = places.storeys.get(room.levelId)
      const height = elevations.get(room.levelId)?.height
      if (!storeys || height === undefined) return false
      return !storeys.some((toSite) => {
        const outer = siteRing(plan.outer, toSite)
        const place = {
          plan: { outer, holes: plan.holes.map((hole) => siteRing(hole, toSite)) },
          box: ringBounds(outer),
          y0: toSite([0, 0, 0])[1],
          y1: toSite([0, height, 0])[1],
        }
        return masses.some((mass) => fills(mass, room.levelId, place))
      })
    })
    .sort((a, b) => b.size - a.size)
    .map(({ room }) => room)
  if (!empty.length) return null

  const names = empty.slice(0, NAMES_SHOWN).map((room) => `${room.name} (${room.levelName})`)
  const more = empty.length - names.length
  return {
    type: 'rooms_unpopulated',
    message: `Nothing stands in ${names.join(', ')}${more ? ` and ${more} more` : ''}: ${empty.length} of the ${floored.length} floored indoor rooms are empty while others are furnished. Fit out every floored room for what it is, the secondary, utility and heritage ones included: roof framing or trusses in an attic, a bell frame in a belfry, benches in a gallery or a chapel, racks in a cellar, a bench and tools in a workshop. Keep a room bare only if that is intended.`,
    severity: 'warning',
    nodeIds: empty.map((room) => room.id),
  }
}
