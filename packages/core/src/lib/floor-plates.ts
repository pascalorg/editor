import { queryNodes } from '../runtime/node-queries'
import type { AnyNode } from '../schema'
import { isNativeStair } from '../schema/element-base-kinds'
import { DEFAULT_SLAB_ELEVATION, SlabNode } from '../schema/nodes/slab'
import type { SurfaceHoleMetadata } from '../schema/nodes/surface-hole-metadata'
import type { ZoneNode } from '../schema/nodes/zone'
import { floorOpeningCuts, openingRings } from '../systems/shaft-openings'
import { stairArrivalOpening } from '../systems/stair/stair-footprint'
import { omitUndefined } from '../utils/omit-undefined'
import { deckBoardSettings, deckBoardThickness } from './deck-boards'
import {
  automaticFloorHeight,
  floorPlateHoldsUnderside,
  footprintLift,
} from './floor-foundation-datum'
import { floorOpeningFootprints } from './floor-opening-footprints'
import { type FloorOpeningIndex, isRoomCut, openingsForSurface } from './floor-opening-intent'
import { comparePlateComponents, keyedFloorPlateId } from './floor-plate-id'
import { cutRing, cutsOnHost } from './host-cuts'
import {
  compareRoomPlaces,
  exposedIntervals,
  plateFootprint,
  roomClearPolygon,
  roomRailingFootprints,
  roomWallFootprints,
} from './level-footprints'
import { isOutdoorRoomType, OUTDOOR_ROOM_DEFAULTS } from './outdoor-room'
import { area, difference, intersection, type Polygon, union } from './polygon-boolean'
import type { TopologyRoom } from './room-topology-index'
import { autoRoomVerticalPlacements } from './room-vertical-placement'
import {
  getRenderableSlabPolygon,
  prepareSlabPolygonContext,
  scopeSlabPolygonContext,
  slabPolygonContextChanges,
} from './slab-polygon'
import { resolveSiteTerrainVersion } from './terrain-version'

export type PlateRoom = TopologyRoom & { zone: ZoneNode }

/** Gesture-local manual slab projections; shared plate assembly still sees every room. */
export type FloorPlatePreviewCache = {
  context?: ReturnType<typeof prepareSlabPolygonContext>
  polygons: Map<SlabNode, SlabNode['polygon']>
}

// An existing plate can point at a storey whose key predates spatial prefixes.
// The graph owns that relationship. Rebuilding its polygon keeps it intact.
export function parseLinkedPlate(source: SlabNode): SlabNode {
  if (
    source.containedIn != null &&
    source.containedIn === source.parentId &&
    !/^(level|building|site)_/.test(source.containedIn)
  ) {
    return { ...SlabNode.parse({ ...source, containedIn: null }), containedIn: source.containedIn }
  }
  return SlabNode.parse(source)
}

// Migration validates construction without interpreting historical material payloads.
export function parseSlabConstruction(source: SlabNode): SlabNode {
  const { material, slots, ...construction } = source
  return omitUndefined({
    ...parseLinkedPlate(construction),
    ...(material === undefined ? {} : { material }),
    ...(slots === undefined ? {} : { slots }),
  })
}

export function slabFootprint(
  node: Pick<SlabNode, 'polygon'> & { holes?: SlabNode['holes'] },
): Polygon {
  return { outer: node.polygon, holes: node.holes ?? [] }
}

type PreparedFootprint = {
  signature: string
  polygon: Polygon
  bounds: readonly [number, number, number, number]
  normalized?: Polygon[]
  area?: number
}

const footprintCache = new Map<string, Map<string, PreparedFootprint>>()
const footprintObjects = new WeakMap<object, WeakMap<object, PreparedFootprint>>()
const intersectionAreas = new WeakMap<PreparedFootprint, WeakMap<PreparedFootprint, number>>()
const overlapCache = new WeakMap<PreparedFootprint, WeakMap<PreparedFootprint, number>>()

function prepareFootprint(polygon: Polygon, levelId = ''): PreparedFootprint {
  const objectCache = footprintObjects.get(polygon.outer)
  const byObject = objectCache?.get(polygon.holes)
  if (byObject) return byObject
  const signature = JSON.stringify([polygon.outer, polygon.holes])
  let level = footprintCache.get(levelId)
  if (!level) {
    if (footprintCache.size >= 32) footprintCache.delete(footprintCache.keys().next().value!)
    level = new Map()
    footprintCache.set(levelId, level)
  }
  const cached = level.get(signature)
  if (cached) {
    const cache = objectCache ?? new WeakMap<object, PreparedFootprint>()
    cache.set(polygon.holes, cached)
    if (!objectCache) footprintObjects.set(polygon.outer, cache)
    return cached
  }
  let minX = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxZ = -Infinity
  for (const [x, z] of polygon.outer) {
    minX = Math.min(minX, x)
    minZ = Math.min(minZ, z)
    maxX = Math.max(maxX, x)
    maxZ = Math.max(maxZ, z)
  }
  const prepared = { signature, polygon, bounds: [minX, minZ, maxX, maxZ] } as PreparedFootprint
  if (level.size >= 512) level.delete(level.keys().next().value!)
  level.set(signature, prepared)
  const cache = objectCache ?? new WeakMap<object, PreparedFootprint>()
  cache.set(polygon.holes, prepared)
  if (!objectCache) footprintObjects.set(polygon.outer, cache)
  return prepared
}

function boundsOverlap(a: PreparedFootprint, b: PreparedFootprint) {
  const left = a.bounds,
    right = b.bounds
  return left[2] > right[0] && right[2] > left[0] && left[3] > right[1] && right[3] > left[1]
}

function normalizedFootprint(footprint: PreparedFootprint) {
  if (!footprint.normalized) {
    footprint.normalized = union([footprint.polygon])
    footprint.area = area(footprint.normalized)
  }
  return footprint.normalized
}

function preparedIntersectionArea(a: PreparedFootprint, b: PreparedFootprint): number {
  if (!boundsOverlap(a, b)) return 0
  const cached = intersectionAreas.get(a)?.get(b)
  if (cached !== undefined) return cached
  const overlap = area(intersection(a.polygon, b.polygon))
  for (const [left, right] of [
    [a, b],
    [b, a],
  ] as const) {
    let neighbors = intersectionAreas.get(left)
    if (!neighbors) {
      neighbors = new WeakMap()
      intersectionAreas.set(left, neighbors)
    }
    neighbors.set(right, overlap)
  }
  return overlap
}

function preparedIoU(a: PreparedFootprint, b: PreparedFootprint) {
  if (!boundsOverlap(a, b)) return 0
  if (a.signature === b.signature) return area([a.polygon]) > 0 ? 1 : 0
  const cached = overlapCache.get(a)?.get(b)
  if (cached !== undefined) return cached
  const left = normalizedFootprint(a),
    right = normalizedFootprint(b)
  const overlap = area(intersection(left, right))
  const combined = a.area! + b.area! - overlap
  const iou = combined > 0 ? overlap / combined : 0
  let neighbors = overlapCache.get(a)
  if (!neighbors) {
    neighbors = new WeakMap()
    overlapCache.set(a, neighbors)
  }
  neighbors.set(b, iou)
  return iou
}

export function footprintIoU(a: Polygon, b: Polygon) {
  const bounds = (polygon: Polygon) => {
    const xs = polygon.outer.map((p) => p[0]),
      zs = polygon.outer.map((p) => p[1])
    return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)] as const
  }
  const ab = bounds(a),
    bb = bounds(b)
  if (ab[2] <= bb[0] || bb[2] <= ab[0] || ab[3] <= bb[1] || bb[3] <= ab[1]) return 0
  const left = union([a]),
    right = union([b])
  const overlap = area(intersection(left, right))
  const combined = area(left) + area(right) - overlap
  return combined > 0 ? overlap / combined : 0
}

function construction(slab?: SlabNode) {
  return {
    thickness: slab?.thickness ?? 0.05,
    recessed: slab?.recessed ?? false,
    fillToTerrain: slab?.fillToTerrain ?? false,
  }
}

export function buildFloorPlates({
  rooms,
  slabs,
  levelId,
  mintId,
  retiredZones = new Map(),
  nodes,
  additionalHoles = [],
  openingIndex,
  renderedManualCuts = true,
  previewCache,
  held = new Set(),
}: {
  rooms: PlateRoom[]
  slabs: SlabNode[]
  levelId: string
  mintId: (zoneIds: string[], component?: number, role?: string) => string
  retiredZones?: ReadonlyMap<string, string>
  nodes?: Readonly<Record<string, AnyNode>>
  additionalHoles?: SlabNode[]
  openingIndex?: FloorOpeningIndex
  renderedManualCuts?: boolean
  previewCache?: FloorPlatePreviewCache
  /** Floors that stay as they are: a room may take after one, but never takes it. */
  held?: ReadonlySet<string>
}) {
  const existing = slabs
    .filter((slab) => slab.boundary === 'auto' || slab.autoFromWalls)
    .sort((a, b) => a.id.localeCompare(b.id))
  const footprints = new Map(
    existing.map((slab) => [slab.id, prepareFootprint(slabFootprint(slab), levelId)]),
  )
  const footprintOf = (slab: SlabNode) =>
    footprints.get(slab.id) ?? prepareFootprint(slabFootprint(slab), levelId)
  const matchingFootprints = new Map(
    existing.map((slab) => [
      slab.id,
      prepareFootprint(
        {
          outer: slab.polygon,
          holes: slab.holes.filter((_, i) => slab.holeMetadata[i]?.source === 'room'),
        },
        levelId,
      ),
    ]),
  )
  const zoneIdCache = new WeakMap<SlabNode, string[]>()
  const sourceIds = (slab: SlabNode) => {
    let ids = zoneIdCache.get(slab)
    if (!ids) {
      ids = (slab.zoneIds ?? []).map((id) => retiredZones.get(id) ?? id)
      zoneIdCache.set(slab, ids)
    }
    return ids
  }
  const slabsById = new Map(slabs.map((slab) => [slab.id, slab]))
  const eligible = rooms
    .filter((room) => {
      if (
        room.zone.spaceRole !== 'room' ||
        room.zone.enclosureStatus === 'open' ||
        room.zone.hasFloor === false
      )
        return false
      if (room.zone.floor?.support === 'open') return true
      const sourceSlabId = room.zone.floor?.sourceSlabId
      if (!sourceSlabId) return true
      const slab = slabsById.get(sourceSlabId)
      if (!slab) return true
      const roomFoot = prepareFootprint(slabFootprint(room), levelId)
      const slabFoot = footprintOf(slab)
      if (!boundsOverlap(roomFoot, slabFoot)) return true
      return !(area(intersection(roomFoot.polygon, slabFoot.polygon)) > 1e-4)
    })
    // Joined where they stand, not by name: a new room only has a passing name while it is planned,
    // and rooms joined in another order give an outline that differs in its last digit.
    .sort(compareRoomPlaces)
  const sources = new Map(
    eligible.map((room) => {
      const face = slabFootprint(room)
      const roomFootprint = prepareFootprint(face, levelId)
      const candidates = existing
        .filter(
          (slab) =>
            slab.support === room.zone.floor?.support &&
            (slab.plateRole !== 'base' ||
              !existing.some(
                (other) =>
                  other.plateRole &&
                  other.plateRole !== 'base' &&
                  sourceIds(other).includes(room.zone.id),
              )) &&
            (slab.support !== 'open' || sourceIds(slab).includes(room.zone.id)),
        )
        .map((slab) => ({
          slab,
          linked: sourceIds(slab).includes(room.zone.id),
          iou: preparedIoU(footprintOf(slab), roomFootprint),
        }))
        .filter(({ linked, iou }) => linked || iou > 0)
        .sort(
          (a, b) =>
            Number(b.linked) - Number(a.linked) ||
            b.iou - a.iou ||
            a.slab.id.localeCompare(b.slab.id),
        )
      return [room.zone.id, candidates[0]?.slab]
    }),
  )
  const derived = nodes ? autoRoomVerticalPlacements(eligible, nodes) : new Map<string, number>()
  const intent = new Map(eligible.map((room) => [room.zone.id, room.zone.floor?.elevation]))
  const grounded = eligible.filter((room) => room.zone.floor?.support !== 'open')
  const ownRooms = grounded.filter((room) => !!room.zone.floor?.footprint)
  const sharedRooms = grounded.filter((room) => !room.zone.floor?.footprint)
  const keyedSources = new Map<string, SlabNode[]>()
  const keyedPlateIds = new Set<string>()
  for (const key of new Set(ownRooms.map((room) => room.zone.floor!.footprint!))) {
    const ids = new Set(
      Array.from({ length: existing.length + 1 }, (_, i) => keyedFloorPlateId(levelId, key, i)),
    )
    const sources = existing.filter((plate) => plate.plateRole === 'base' && ids.has(plate.id))
    keyedSources.set(key, sources)
    for (const source of sources) keyedPlateIds.add(source.id)
  }
  const ownSource = (room: PlateRoom) => keyedSources.get(room.zone.floor!.footprint!)?.[0]
  const inheritedSource = (room: PlateRoom) =>
    existing
      .filter((slab) => slab.plateRole === 'base')
      .map((slab) => ({
        slab,
        overlap: area(intersection(slabFootprint(slab), slabFootprint(room))),
      }))
      .filter((entry) => entry.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap || a.slab.id.localeCompare(b.slab.id))[0]?.slab
  const ownHeight = (room: PlateRoom) => {
    const source = ownSource(room)
    return (
      source?.floorHeight ??
      (source && nodes && !floorPlateHoldsUnderside(nodes, source)
        ? automaticFloorHeight(nodes, source)
        : source?.elevation) ??
      room.zone.floor?.elevation ??
      inheritedSource(room)?.elevation ??
      derived.get(room.zone.id) ??
      DEFAULT_SLAB_ELEVATION
    )
  }
  /** The top of a floor that takes after `source`. */
  const heightAfter = (source: SlabNode | undefined, members: readonly PlateRoom[]) =>
    source?.floorHeight ??
    (source?.plateRole === 'base' && nodes && floorPlateHoldsUnderside(nodes, source)
      ? source.elevation
      : undefined) ??
    source?.referenceFloorElevation ??
    (members.length
      ? Math.max(...members.map((room) => derived.get(room.zone.id) ?? DEFAULT_SLAB_ELEVATION))
      : DEFAULT_SLAB_ELEVATION)
  const foundationAfter = (source: SlabNode | undefined) =>
    source?.foundation ?? {
      type: source?.fillToTerrain ? ('solid' as const) : ('none' as const),
      ...(source?.fillToTerrain
        ? { material: source.slots?.edge ?? source.slots?.side ?? '#cccccc' }
        : {}),
    }
  const wallOwners = new Map<string, string | undefined>()
  for (const room of [
    ...sharedRooms,
    ...ownRooms
      .slice()
      .sort(
        (a, b) =>
          ownHeight(b) - ownHeight(a) ||
          a.zone.floor!.footprint!.localeCompare(b.zone.floor!.footprint!),
      ),
  ])
    for (const span of room.spans)
      if (span.mode === 'body' && !wallOwners.has(span.boundaryId))
        wallOwners.set(span.boundaryId, room.zone.floor?.footprint)
  const partitions = ownRooms.length
    ? [
        sharedRooms,
        ...[...new Set(ownRooms.map((room) => room.zone.floor!.footprint!))]
          .sort()
          .map((key) => ownRooms.filter((room) => room.zone.floor!.footprint === key)),
      ].filter((group) => group.length)
    : [grounded]
  const components = partitions
    .flatMap((group) => {
      const own = group[0]?.zone.floor?.footprint ? group[0] : undefined
      const excludedWalls = ownRooms.length
        ? [...wallOwners].flatMap(([id, owner]) => {
            const polygon = group[0]?.context.wallFootprints.get(id)
            return owner !== own?.zone.floor?.footprint && polygon ? [polygon] : []
          })
        : []
      const outline = ownRooms.length
        ? union([
            plateFootprint(group),
            ...[...wallOwners].flatMap(([id, owner]) => {
              const polygon = group[0]?.context.wallFootprints.get(id)
              return owner === own?.zone.floor?.footprint && polygon ? [polygon] : []
            }),
          ])
        : plateFootprint(group)
      const result = (excludedWalls.length ? difference(outline, union(excludedWalls)) : outline)
        .slice()
        .sort(comparePlateComponents)
      const coversWholeGroup = !own && excludedWalls.length === 0 && result.length === 1
      return result.map((footprint) => ({ footprint, group, own, coversWholeGroup }))
    })
    .flatMap(
      ({
        footprint,
        group,
        own,
        coversWholeGroup,
      }): Array<{
        footprint: Polygon
        group: PlateRoom[]
        own: PlateRoom | undefined
        coversWholeGroup: boolean
      }> => {
        if (own) return [{ footprint, group, own, coversWholeGroup }]
        const owners = existing.filter(
          (slab) =>
            slab.plateRole === 'base' &&
            !keyedPlateIds.has(slab.id) &&
            (!ownRooms.length ||
              sourceIds(slab).some((id) => sharedRooms.some((room) => room.zone.id === id))) &&
            slab.support !== 'open' &&
            preparedIntersectionArea(footprintOf(slab), prepareFootprint(footprint, levelId)) >
              1e-6,
        )
        if (new Set(owners.map((slab) => String(slab.referenceFloorElevation))).size <= 1)
          return [{ footprint, group, own, coversWholeGroup }]
        let remaining: Polygon[] = [footprint]
        const domains: Polygon[] = []
        for (const owner of owners.sort((a, b) => a.id.localeCompare(b.id))) {
          const claimed = intersection(remaining, slabFootprint(owner))
          domains.push(...claimed)
          remaining = difference(remaining, slabFootprint(owner))
        }
        return [...domains, ...remaining]
          .sort(comparePlateComponents)
          .map((footprint) => ({ footprint, group, own, coversWholeGroup: false }))
      },
    )
    .filter(({ footprint, group, own }) => {
      if (!own) return true
      const compFoot = prepareFootprint(footprint, levelId)
      return group.some((room) => {
        const roomFoot = prepareFootprint(slabFootprint(room), levelId)
        return preparedIntersectionArea(roomFoot, compFoot) > 1e-6
      })
    })
    .map(({ footprint, group, own, coversWholeGroup }) => {
      const compFoot = prepareFootprint(footprint, levelId)
      const members = coversWholeGroup
        ? group
        : group.filter((room) => {
            const roomFoot = prepareFootprint(slabFootprint(room), levelId)
            return preparedIntersectionArea(roomFoot, compFoot) > 0
          })
      let source =
        (own ? ownSource(own) : undefined) ??
        existing
          .filter(
            (slab) =>
              slab.support !== 'open' &&
              (!slab.plateRole || slab.plateRole === 'base') &&
              (own ||
                (!keyedPlateIds.has(slab.id) &&
                  (!ownRooms.length ||
                    sourceIds(slab).some((id) =>
                      sharedRooms.some((room) => room.zone.id === id),
                    )))),
          )
          .map((slab) => ({
            slab,
            overlap: preparedIntersectionArea(footprintOf(slab), compFoot),
          }))
          .filter((entry) => entry.overlap > 0)
          .sort((a, b) => b.overlap - a.overlap || a.slab.id.localeCompare(b.slab.id))[0]?.slab
      if (own && !ownSource(own)) {
        const elevation = ownHeight(own)
        source = source
          ? {
              ...source,
              ...(!ownSource(own) ? { name: 'Floor plate' } : {}),
              floorHeight: elevation,
              thickness:
                nodes &&
                floorPlateHoldsUnderside(nodes, {
                  ...source,
                  polygon: footprint.outer,
                  holes: footprint.holes,
                })
                  ? source.thickness + elevation - source.elevation
                  : source.thickness,
              referenceFloorElevation: elevation - (nodes ? footprintLift(nodes, source) : 0),
            }
          : undefined
      }
      const elevation = (own ? ownHeight(own) : undefined) ?? heightAfter(source, members)
      const holdsUnderside =
        !!nodes &&
        floorPlateHoldsUnderside(nodes, {
          ...source,
          parentId: levelId,
          polygon: footprint.outer,
          holes: footprint.holes,
        } as SlabNode)
      const roomElevationOffset =
        nodes &&
        !own &&
        !holdsUnderside &&
        source?.floorHeight === undefined &&
        source?.referenceFloorElevation === undefined &&
        members.some((room) => room.zone.floor?.elevation !== undefined) &&
        resolveSiteTerrainVersion(nodes) === 2
          ? elevation - DEFAULT_SLAB_ELEVATION
          : 0
      return { footprint, members, source, elevation, own, holdsUnderside, roomElevationOffset }
    })
  const componentOf = (room: PlateRoom) =>
    components.find((component) => component.members.includes(room))
  const baseOf = (room: PlateRoom) => componentOf(room)?.elevation ?? DEFAULT_SLAB_ELEVATION
  // A room stepped down from the floor it shares (a porch, `floor.drop`) follows that floor.
  const elevationOf = (room: PlateRoom) => {
    const stored = intent.get(room.zone.id)
    return stored === undefined
      ? baseOf(room) - (room.zone.floor?.drop ?? 0)
      : stored + (componentOf(room)?.roomElevationOffset ?? 0)
  }
  const thresholdZoneIds = ownRooms.length
    ? undefined
    : new Set(
        grounded
          .filter((room) => Math.abs(elevationOf(room) - baseOf(room)) >= 0.001 - 1e-9)
          .map((room) => room.zone.id),
      )
  const thresholds =
    thresholdZoneIds && thresholdZoneIds.size === 0
      ? new Map()
      : floorOpeningFootprints(grounded, elevationOf, nodes ?? {}, thresholdZoneIds)
  const interiors = new Map(
    grounded.map((room) => {
      const stepped = Math.abs(elevationOf(room) - baseOf(room)) >= 0.001 - 1e-9
      const roomThresholds = thresholds.get(room.zone.id)
      if (!stepped && !roomThresholds?.length) return [room.zone.id, [] as Polygon[]] as const
      return [
        room.zone.id,
        union([
          stepped
            ? // A porch or deck a step down takes its railings: they stand on its own floor, and
              // the house's floor stops at the house wall rather than ringing it under them.
              isOutdoorRoomType(room.zone.roomType)
              ? union([...roomClearPolygon(room), ...roomRailingFootprints(room)])
              : roomClearPolygon(room)
            : [],
          ...(roomThresholds ?? []),
        ]),
      ] as const
    }),
  )
  const baseSource =
    existing
      .filter((slab) => slab.plateRole === 'base')
      .sort(
        (a, b) => area([slabFootprint(b)]) - area([slabFootprint(a)]) || a.id.localeCompare(b.id),
      )[0] ??
    existing.find(
      (slab) =>
        slab.support !== 'open' && Math.abs(slab.elevation - DEFAULT_SLAB_ELEVATION) < 0.001,
    ) ??
    (grounded[0] ? sources.get(grounded[0].zone.id) : undefined)
  const _baseConstruction = construction(
    baseSource?.plateRole === 'platform' ? undefined : baseSource,
  )
  const supported = (room: PlateRoom) => {
    const component = componentOf(room)
    return (
      !!nodes &&
      !!component &&
      floorPlateHoldsUnderside(
        nodes,
        (component.source ?? {
          id: `slab_support_probe_${levelId}`,
          parentId: levelId,
          polygon: component.footprint.outer,
        }) as SlabNode,
      )
    )
  }
  const definitions = [
    ...components.map((component) => {
      const baseFootprints = component.own
        ? union([
            component.footprint,
            ...component.members.flatMap((room) => thresholds.get(room.zone.id) ?? []),
          ])
        : [component.footprint]
      const subtracted = [
        ...(ownRooms.length
          ? grounded
              .filter(
                (room) =>
                  !component.members.includes(room) &&
                  elevationOf(room) >= component.elevation - 1e-9,
              )
              .flatMap((room) => thresholds.get(room.zone.id) ?? [])
          : []),
        ...component.members
          .filter((room) => elevationOf(room) <= component.elevation - 0.001 + 1e-9)
          .flatMap((room) => interiors.get(room.zone.id)!),
      ]
      return {
        members: component.members,
        template: component.source,
        footprints: subtracted.length
          ? difference(baseFootprints, union(subtracted))
          : baseFootprints,
        elevation: component.elevation,
        floorHeight: component.own
          ? component.holdsUnderside
            ? undefined
            : component.elevation
          : component.source?.floorHeight,
        referenceFloorElevation: component.source?.referenceFloorElevation,
        foundation:
          component.own &&
          (component.holdsUnderside ||
            component.elevation <=
              Math.max(
                ...component.members.map(
                  (room) => derived.get(room.zone.id) ?? DEFAULT_SLAB_ELEVATION,
                ),
              ) -
                DEFAULT_SLAB_ELEVATION +
                0.001)
            ? {
                ...(component.holdsUnderside ? {} : component.source?.foundation),
                type: 'none' as const,
              }
            : foundationAfter(component.source),
        construction: {
          ...construction(component.source),
          fillToTerrain: undefined,
        },
        plateRole: 'base' as const,
        support: undefined,
      }
    }),
    ...eligible.flatMap((room) => {
      const open = room.zone.floor?.support === 'open'
      const baseElevation = baseOf(room)
      const elevation = open
        ? (intent.get(room.zone.id) ?? derived.get(room.zone.id) ?? DEFAULT_SLAB_ELEVATION)
        : elevationOf(room)
      if (!open && Math.abs(elevation - baseElevation) < 0.001 - 1e-9) return []
      const baseThickness = construction(componentOf(room)?.source).thickness
      return [
        {
          members: [room],
          template: undefined,
          floorHeight: undefined,
          referenceFloorElevation: undefined,
          foundation: undefined,
          footprints: open ? [slabFootprint(room)] : interiors.get(room.zone.id)!,
          elevation,
          construction: open
            ? {
                thickness: room.zone.floor?.thickness ?? 0.2,
                recessed: false,
                fillToTerrain: false,
              }
            : {
                thickness:
                  elevation > baseElevation
                    ? elevation - baseElevation
                    : supported(room) && baseElevation - elevation <= baseThickness - 0.02 + 1e-9
                      ? baseThickness - (baseElevation - elevation)
                      : baseThickness,
                recessed: false,
                fillToTerrain: false,
              },
          plateRole: open
            ? undefined
            : elevation > baseElevation
              ? ('platform' as const)
              : ('sunken' as const),
          support: open ? ('open' as const) : undefined,
        },
      ]
    }),
  ]
  const openings = nodes ? openingsForSurface(nodes, levelId, 'floor', openingIndex) : []
  const storey = nodes?.[levelId]
  const dynamicOpenings = openings.flatMap((opening) => {
    if (opening.legacyPlateCuts) return []
    const { id, hostZoneId, polygon } = opening
    if (!storey || !nodes) return [{ id, hostZoneId, polygon }]
    return cutsOnHost(storey, opening, nodes, floorOpeningCuts)
      .filter((c) => c.host.surfaceId === 'floor' && c.depth === 'through')
      .map((c) => ({ id, hostZoneId, polygon: cutRing(c.shape) }))
  })
  const openingFootprints = new Map(
    dynamicOpenings.map((opening) => [
      opening,
      prepareFootprint({ outer: opening.polygon, holes: [] }, levelId),
    ]),
  )
  const wallFootprints = dynamicOpenings.length
    ? [...new Set(eligible.flatMap((room) => [...room.context.wallFootprints.values()]))].map(
        (outer) => prepareFootprint({ outer, holes: [] }, levelId),
      )
    : []
  const openingCuts = new Map(
    dynamicOpenings.map((opening) => {
      const footprint = openingFootprints.get(opening)!
      const walls = wallFootprints
        .filter((wall) => boundsOverlap(footprint, wall))
        .map((wall) => wall.polygon)
      return [
        opening,
        walls.length
          ? difference(opening.polygon, union(walls))
          : [{ outer: opening.polygon, holes: [] }],
      ] as const
    }),
  )
  const cutsFor = (members: PlateRoom[], support: 'open' | undefined) =>
    dynamicOpenings.filter((opening) =>
      opening.hostZoneId
        ? support === 'open' && members.some((room) => room.zone.id === opening.hostZoneId)
        : support !== 'open',
    )
  let slabContext: ReturnType<typeof prepareSlabPolygonContext> | undefined
  let changedSlab: ((slab: SlabNode) => boolean) | undefined
  const manualPolygon = (slab: SlabNode) => {
    if (!slabContext) {
      slabContext = prepareSlabPolygonContext(
        {
          walls: [...(rooms[0]?.context.walls.values() ?? [])],
          siblingSlabs: slabs,
        },
        previewCache?.context,
      )
      if (previewCache?.context)
        changedSlab = slabPolygonContextChanges(previewCache.context, slabContext)
      if (previewCache) {
        previewCache.context = slabContext
        for (const cached of previewCache.polygons.keys())
          if (!slabs.includes(cached) || !changedSlab || changedSlab(cached))
            previewCache.polygons.delete(cached)
      }
    }
    const cached = previewCache?.polygons.get(slab)
    if (cached) return cached
    const polygon = getRenderableSlabPolygon(slab, scopeSlabPolygonContext(slab, slabContext))
    previewCache?.polygons.set(slab, polygon)
    return polygon
  }
  const authoredVolumes: Array<{ top: number; bottom: number; footprint: Polygon }> = []
  if (definitions.length > 0) {
    const sourceSlabIds = new Set(
      rooms.flatMap((room) =>
        room.zone.floor?.sourceSlabId ? [room.zone.floor.sourceSlabId] : [],
      ),
    )
    for (const slab of slabs) {
      if (
        slab.boundary === 'auto' ||
        slab.autoFromWalls ||
        slab.support === 'open' ||
        !(slab.associatedZoneIds !== undefined || sourceSlabIds.has(slab.id))
      )
        continue
      authoredVolumes.push({
        top: slab.elevation,
        bottom: slab.elevation - slab.thickness,
        footprint: {
          outer: renderedManualCuts ? manualPolygon(slab) : slab.polygon,
          holes: slab.holes,
        },
      })
    }
  }
  let baseComponent = 0
  const ownComponents = new Map<string, number>()
  const nextBaseComponent = (members: PlateRoom[]) => {
    const own = members.find((room) => !!room.zone.floor?.footprint)
    if (!own) return baseComponent++
    const index = ownComponents.get(own.zone.floor!.footprint!) ?? 0
    ownComponents.set(own.zone.floor!.footprint!, index + 1)
    return index
  }
  const planned = definitions.flatMap(({ footprints, ...definition }) =>
    footprints
      .flatMap((footprint) => {
        const prepared = prepareFootprint(footprint, levelId)
        const cuts = cutsFor(definition.members, definition.support).flatMap((opening) =>
          boundsOverlap(prepared, openingFootprints.get(opening)!)
            ? (openingCuts.get(opening) ?? []).filter((cut) =>
                boundsOverlap(prepared, prepareFootprint(cut, levelId)),
              )
            : [],
        )
        const occupied = authoredVolumes
          .filter(
            (volume) =>
              volume.top >= definition.elevation - 1e-6 &&
              volume.bottom < definition.elevation - 1e-6,
          )
          .map((volume) => volume.footprint)
        return cuts.length || occupied.length
          ? difference(footprint, union([...cuts, ...occupied]))
          : [footprint]
      })
      .sort(comparePlateComponents)
      .map((footprint, component) => ({
        component:
          definition.plateRole === 'base' ? nextBaseComponent(definition.members) : component,
        ...definition,
        footprint,
        zoneIds: definition.members
          .filter(
            (room) =>
              definition.plateRole === 'base' ||
              area(intersection(slabFootprint(room), footprint)) > 0 ||
              area(intersection(roomWallFootprints([room]), footprint)) > 0,
          )
          .map((room) => room.zone.id)
          .sort(),
      })),
  )
  const compatible = (slab: SlabNode, group: (typeof planned)[number]) =>
    !held.has(slab.id) &&
    slab.support === group.support &&
    (group.plateRole !== 'base' ||
      group.members[0]?.zone.floor?.footprint ||
      !keyedPlateIds.has(slab.id)) &&
    (group.plateRole !== 'base' ||
      !group.members.some((room) => !!room.zone.floor?.footprint) ||
      slab.id ===
        keyedFloorPlateId(levelId, group.members[0]!.zone.floor!.footprint!, group.component)) &&
    (!slab.plateRole || (slab.plateRole === 'base') === (group.plateRole === 'base')) &&
    (group.support !== 'open' ||
      sourceIds(slab).some((id) => group.zoneIds.includes(id as ZoneNode['id'])))
  const groupFootprints = planned.map((group) => prepareFootprint(group.footprint, levelId))
  const groupZones = planned.map((group) => new Set<string>(group.zoneIds))
  const score = (slab: SlabNode, group: (typeof planned)[number], index: number) => {
    const zones = sourceIds(slab)
    const overlap = zones.filter((id) => groupZones[index]!.has(id)).length
    const slabFoot = matchingFootprints.get(slab.id) ?? footprintOf(slab),
      groupFoot = groupFootprints[index]!
    return {
      overlap,
      iou:
        overlap === zones.length &&
        zones.length === groupZones[index]!.size &&
        slabFoot.signature === groupFoot.signature
          ? 1
          : preparedIoU(slabFoot, groupFoot),
    }
  }
  const pairs = planned
    .flatMap((group, index) =>
      existing
        .filter((slab) => compatible(slab, group))
        .map((slab) => ({
          slab,
          index,
          ...score(slab, group, index),
          adoptionArea: !slab.plateRole
            ? boundsOverlap(footprintOf(slab), groupFootprints[index]!)
              ? area(
                  intersection(
                    slabFootprint(slab),
                    union(
                      group.members
                        .filter(
                          (room) =>
                            group.plateRole !== 'base' ||
                            Math.abs(elevationOf(room) - baseOf(room)) < 0.005,
                        )
                        .map(slabFootprint),
                    ),
                  ),
                )
              : 0
            : 0,
        }))
        .filter(
          ({ slab, overlap, iou }) =>
            overlap > 0 ||
            iou > 0 ||
            (group.plateRole === 'base' &&
              !!group.members[0]?.zone.floor?.footprint &&
              slab.id ===
                keyedFloorPlateId(levelId, group.members[0].zone.floor.footprint, group.component)),
        ),
    )
    .sort(
      (a, b) =>
        b.adoptionArea - a.adoptionArea ||
        b.overlap - a.overlap ||
        b.iou - a.iou ||
        a.slab.id.localeCompare(b.slab.id) ||
        a.index - b.index,
    )
  const matches = new Map<number, SlabNode>()
  const used = new Set<string>()
  for (const { index, slab } of pairs) {
    if (matches.has(index) || used.has(slab.id)) continue
    matches.set(index, slab)
    used.add(slab.id)
  }
  // A floor in several pieces can keep the id of its second piece while the first is new: two
  // pieces never answer to one id.
  const taken = new Set(used)
  const newPlateId = (group: (typeof planned)[number]) => {
    const idOf = (component: number) => mintId(group.zoneIds, component, group.plateRole ?? 'open')
    let component = group.component
    let id = idOf(component)
    for (let last = ''; taken.has(id) && id !== last; ) {
      last = id
      component += 1
      id = idOf(component)
    }
    taken.add(id)
    return id
  }
  /**
   * The piece of floor whose settings a piece keeps: the one that covers most of it, itself as a
   * rule. Pieces of one floor never take each other's.
   */
  const pieceBefore = (group: (typeof planned)[number], index: number) =>
    group.plateRole === 'base' && !group.members.some((room) => !!room.zone.floor?.footprint)
      ? existing
          .filter((slab) => slab.plateRole === 'base' && !keyedPlateIds.has(slab.id))
          .map((slab) => ({
            slab,
            overlap: preparedIntersectionArea(footprintOf(slab), groupFootprints[index]!),
          }))
          .filter(({ overlap }) => overlap > 1e-6)
          .sort((a, b) => b.overlap - a.overlap || a.slab.id.localeCompare(b.slab.id))[0]?.slab
      : undefined
  const plates = planned.map((group, index) => {
    const matched = matches.get(index)
    const before = pieceBefore(group, index)
    if (before && before !== group.template)
      Object.assign(group, {
        elevation: heightAfter(before, group.members),
        floorHeight: before.floorHeight,
        referenceFloorElevation: before.referenceFloorElevation,
        foundation: foundationAfter(before),
      })
    if (!group.zoneIds.length) group.zoneIds = group.members.map((room) => room.zone.id).sort()
    const template =
      before ??
      matched ??
      (group.plateRole === 'base' ? group.template : sources.get(group.zoneIds[0]!))
    const plate = parseSlabConstruction({
      ...template,
      ...group.construction,
      ...(group.plateRole === 'base' &&
      matched?.plateRole === 'base' &&
      !group.members.some((room) => !!room.zone.floor?.footprint && !ownSource(room))
        ? construction(before ?? matched)
        : {}),
      id:
        group.plateRole === 'base' && group.members[0]?.zone.floor?.footprint
          ? keyedFloorPlateId(levelId, group.members[0].zone.floor.footprint, group.component)
          : (matched?.id ?? newPlateId(group)),
      parentId: levelId,
      name: template?.name ?? 'Floor plate',
      boundary: 'auto',
      autoFromWalls: true,
      zoneIds: group.zoneIds,
      support: group.support,
      plateRole: group.plateRole,
      railing: undefined,
      floorHeight: group.floorHeight,
      referenceFloorElevation: group.referenceFloorElevation,
      foundation: group.foundation,
      ...(group.plateRole === 'base' ? { fillToTerrain: undefined } : {}),
      slots: group.plateRole && group.plateRole !== 'base' ? undefined : template?.slots,
      elevation: group.elevation,
      polygon: group.footprint.outer,
      holes: group.footprint.holes,
      holeMetadata: group.footprint.holes.map((hole) => {
        const holeFootprint = prepareFootprint({ outer: hole, holes: [] }, levelId)
        // One that runs into the opening of a room is that room's.
        const opening = cutsFor(group.members, group.support)
          .sort((a, b) => Number(isRoomCut(b.id)) - Number(isRoomCut(a.id)))
          .find(
            (candidate) =>
              boundsOverlap(holeFootprint, openingFootprints.get(candidate)!) &&
              (openingCuts.get(candidate) ?? []).some(
                (cut) =>
                  boundsOverlap(holeFootprint, prepareFootprint(cut, levelId)) &&
                  area(intersection(hole, cut)) > 1e-6,
              ),
          )
        return opening
          ? { source: 'floor-opening' as const, openingId: opening.id }
          : { source: 'room' as const }
      }),
    } as SlabNode)
    const unchangedMatchedFootprint =
      !!matched?.plateRole &&
      matchingFootprints.get(matched.id)?.signature === groupFootprints[index]?.signature
    if (unchangedMatchedFootprint)
      for (const [i, hole] of matched.holes.entries()) {
        const metadata = matched.holeMetadata[i] ?? { source: 'manual' as const }
        if (metadata.source === 'room' || metadata.source === 'floor-opening') continue
        plate.holes.push(hole)
        plate.holeMetadata.push(metadata)
      }
    const authoredHoles = new Map<string, { metadata: SurfaceHoleMetadata; polygons: Polygon[] }>()
    for (const source of [...existing, ...additionalHoles]) {
      const matchedSibling = !!matched?.plateRole && source.id !== matched.id && used.has(source.id)
      if (source.support !== group.support) continue
      const { overlap, iou } = score(source, group, index)
      if (!(overlap || iou)) continue
      if (unchangedMatchedFootprint && source.id === matched?.id) continue
      for (const [i, hole] of source.holes.entries()) {
        const metadata = source.holeMetadata[i] ?? { source: 'manual' as const }
        if (metadata.source === 'room' || metadata.source === 'floor-opening') continue
        if (matchedSibling && metadata.source === 'manual') continue
        const key = JSON.stringify(Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b)))
        const entry = authoredHoles.get(key) ?? { metadata, polygons: [] }
        // A retained cut-out is authored data; clipping it again changes ensured
        // stair/elevator holes and can duplicate them on every load.
        if (source.id === matched?.id) entry.polygons.push({ outer: hole, holes: [] })
        else {
          // The same cut-out as one it has is not cut twice; the rest of it, across a seam, is.
          const same =
            matched?.plateRole && metadata.source !== 'manual'
              ? matched.holes.filter(
                  (_, i) =>
                    JSON.stringify(
                      Object.entries(matched.holeMetadata[i] ?? {}).sort(([a], [b]) =>
                        a.localeCompare(b),
                      ),
                    ) === key,
                )
              : []
          entry.polygons.push(
            ...intersection(hole, group.footprint)
              .flatMap((part) =>
                same.reduce<Polygon[]>(
                  (rest, own) => (rest.length ? difference(rest, own) : rest),
                  [part],
                ),
              )
              .filter((part) => area([part]) > 0.01),
          )
        }
        authoredHoles.set(key, entry)
      }
    }
    const holeKey = (hole: SlabNode['holes'][number], metadata: SurfaceHoleMetadata) =>
      JSON.stringify([hole, Object.entries(metadata).sort(([a], [b]) => a.localeCompare(b))])
    const retainedHoleKeys = new Set(
      plate.holes.map((hole, i) => holeKey(hole, plate.holeMetadata[i]!)),
    )
    for (const { metadata, polygons } of authoredHoles.values()) {
      for (const { outer } of union(polygons)) {
        // As the next pass reads it: to a tenth of a millimetre, no point twice.
        const rounded = (points: SlabNode['polygon']) =>
          points
            .map(([x, z]): [number, number] => [
              Math.round(x * 1e4) / 1e4,
              Math.round(z * 1e4) / 1e4,
            ])
            .filter(([x, z], i, all) => {
              const [nextX, nextZ] = all[(i + 1) % all.length]!
              return x !== nextX || z !== nextZ
            })
        const size = area([{ outer, holes: [] }])
        // One that comes out as it was, less a point on its edge, keeps that point.
        const was = polygons.find(
          (one) =>
            one.outer.length > outer.length &&
            Math.abs(area([one]) - size) < 1e-4 &&
            area(intersection(one, outer)) > size - 1e-4,
        )
        const ring = rounded(was?.outer ?? outer)
        const key = holeKey(ring, metadata)
        if (retainedHoleKeys.has(key)) continue
        retainedHoleKeys.add(key)
        plate.holes.push(ring)
        plate.holeMetadata.push(metadata)
      }
    }
    if (matched)
      for (const opening of openings) {
        const legacyCuts = opening.legacyPlateCuts?.[matched.id]
        if (!legacyCuts) continue
        const metadata = { source: 'floor-opening' as const, openingId: opening.id }
        for (const hole of openingRings(matched, opening, nodes!)) {
          const key = holeKey(hole, metadata)
          if (retainedHoleKeys.has(key)) continue
          plate.holes.push(hole)
          plate.holeMetadata.push(metadata)
          retainedHoleKeys.add(key)
        }
      }
    if (group.support === 'open') {
      const context = group.members[0]!.context
      const arrivals = (nodes ? queryNodes(nodes, { type: 'stair' }) : [])
        .flatMap((node) =>
          isNativeStair(node) && node.deckSlabId === plate.id && node.visible !== false
            ? [stairArrivalOpening(node, nodes!)]
            : [],
        )
        .filter((ring) => ring.length >= 3)
      const cover = union([...context.wallFootprints.values(), ...arrivals])
      const surface = difference(plate.polygon, union(plate.holes))
      plate.railing = exposedIntervals(surface, context, cover).map(({ start, end }) => ({
        start,
        end,
      }))
    }
    if (plate.plateRole === 'base') delete (plate as Partial<SlabNode>).fillToTerrain
    return omitUndefined(withOutdoorFloorTag(plate, group.members))
  })
  const plateIds = new Set(plates.map((plate) => plate.id))
  const retired = existing.filter((slab) => !used.has(slab.id) && !plateIds.has(slab.id))
  const remap = new Map<string, string | undefined>()
  for (const slab of retired) {
    const best = planned
      .flatMap((group, index) =>
        slab.support === group.support ? [{ index, ...score(slab, group, index) }] : [],
      )
      .filter(({ overlap, iou }) => overlap > 0 || iou > 0)
      .sort((a, b) => b.overlap - a.overlap || b.iou - a.iou || a.index - b.index)[0]
    remap.set(slab.id, best ? plates[best.index]!.id : undefined)
  }
  return { plates, retired, remap }
}

// The framing plugin's slab kinds an outdoor room's plate is tagged with (`OutdoorRoomDefaults`).
const OUTDOOR_FLOOR_TAGS = new Set(['porch-slab', 'deck'])

/**
 * A plate standing alone under one outdoor room (a porch, deck or patio stepped down from the
 * house) is tagged for the framing plugin, as a drawn porch slab or deck is: `metadata.floor`
 * (and, for a deck, its boards' thickness in `metadata.decking`, `lib/deck-boards`). Any other
 * plate loses a tag it was given that way. These are interop fields for framing plugins
 * (including Bones) and the Architect generator; built-in readers use zoneIds and roomType.
 */
function withOutdoorFloorTag(plate: SlabNode, members: readonly PlateRoom[]): SlabNode {
  const type = members.length === 1 ? members[0]!.zone.roomType : undefined
  const {
    floor: tag,
    decking: _decking,
    ...rest
  } = (plate.metadata ?? {}) as Record<string, unknown>
  const outdoor = plate.plateRole !== 'base' && isOutdoorRoomType(type)
  if (!outdoor) {
    if (!(typeof tag === 'string' && OUTDOOR_FLOOR_TAGS.has(tag))) return plate
    return { ...plate, metadata: rest }
  }
  const floorTag = OUTDOOR_ROOM_DEFAULTS[type].floorTag
  return {
    ...plate,
    metadata: {
      ...rest,
      floor: floorTag,
      ...(floorTag === 'deck'
        ? { decking: deckBoardThickness(deckBoardSettings(members[0]!.zone)) }
        : {}),
    },
  }
}

const warnedLevels = new Set<string>()
export function warnPlateFailure(levelId: string, ids: string[], error: unknown) {
  if (warnedLevels.has(levelId)) return
  warnedLevels.add(levelId)
  console.warn('[floor plates] Keeping existing level construction', { levelId, ids, error })
}
