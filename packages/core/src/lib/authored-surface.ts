import { type CeilingNode, type FloorOpeningNode, type SlabNode, ZoneNode } from '../schema'
import { DEFAULT_SLAB_ELEVATION } from '../schema/nodes/slab'
import { isOutdoorRoomType, OUTDOOR_ROOM_DEFAULTS } from './outdoor-room'
import { area, intersection, type MultiPolygon, type Polygon, parted } from './polygon-boolean'
import { ZONE_COLOR_PALETTE } from './zone-colors'

/**
 * What a person did to a floor or a ceiling the walls made. One that carries any of it is theirs:
 * an edit of the walls never removes, replaces or resets it.
 */

type Surface = SlabNode | CeilingNode
type Settings = Record<string, unknown>

const DEFAULT_THICKNESS = 0.05
/** Written by the structure itself. */
const DERIVED_METADATA = new Set(['floor', 'decking', 'autoName'])
/** A room's name that tells by itself that no person gave it. */
const GIVEN_ROOM_NAME = /^(Room|Porch|Deck|Patio)( \d+)?$/
/** Whether a person named a room. */
export const isNamedRoom = ({ name }: { name?: string }) => !!name && !GIVEN_ROOM_NAME.test(name)

/** The name of a ceiling the walls make, marked where the name of its room may change unnoticed. */
export function automaticCeilingName(room: string | undefined) {
  const name = `${room || 'Room'} Ceiling`
  return isNamedRoom({ name: room }) ? { name, metadata: { autoName: name } } : { name }
}
function isAutomaticCeilingName({ name, metadata }: CeilingNode, room: string | undefined) {
  if (!name || name === 'Ceiling' || name === metadata?.autoName) return true
  const of = / Ceiling$/.test(name) ? name.slice(0, -' Ceiling'.length) : undefined
  return of !== undefined && (of === room || GIVEN_ROOM_NAME.test(of))
}

const isSet = (value: unknown) =>
  value != null && !(typeof value === 'object' && !Object.keys(value).length) && value !== ''
const onlySet = (settings: Settings): Settings =>
  Object.fromEntries(Object.entries(settings).filter(([, value]) => isSet(value)))

/** The settings of a floor or ceiling that are not the ones it was made with. */
export function surfaceSettings(node: Surface, roomName?: string): Settings {
  const metadata = Object.fromEntries(
    Object.entries(node.metadata ?? {}).filter(([key]) => !DERIVED_METADATA.has(key)),
  )
  const shared = {
    material: node.material,
    materialPreset: node.materialPreset,
    slots: node.slots,
    visible: node.visible === false ? false : undefined,
    metadata,
  }
  if (node.type === 'ceiling')
    return onlySet({
      ...shared,
      height: node.height,
      buildUp: node.buildUp,
      name: isAutomaticCeilingName(node, roomName) ? undefined : node.name,
    })
  const { foundation } = node
  return onlySet({
    ...shared,
    floorHeight: node.floorHeight,
    foundation: foundation?.type === 'solid' || foundation?.material ? foundation : undefined,
    surfaceScript: node.surfaceScript,
    thickness:
      node.plateRole === 'base' && node.thickness !== DEFAULT_THICKNESS
        ? node.thickness
        : undefined,
    name: node.name === 'Floor plate' ? undefined : node.name,
  })
}

/** What the walls and whoever makes a room write; the rest of a room is a person's. */
const WRITTEN = new Set([
  ...['object', 'id', 'type', 'parentId', 'metadata', 'provenance', 'polygon', 'holes', 'seed'],
  ...['autoFromWalls', 'spaceRole', 'enclosureStatus', 'hostZoneId'],
  ...['boundaryWallIds', 'boundarySeparatorIds'],
])
const NEW_ROOM: Settings = ZoneNode.parse({ id: 'zone_new', name: '', polygon: [] })
const NEW_COLORS = new Set([NEW_ROOM.color, ...ZONE_COLOR_PALETTE])

/** What a person set for a room, by its own fields. */
export function roomSettings(zone: ZoneNode): Settings {
  const given = isOutdoorRoomType(zone.roomType) ? OUTDOOR_ROOM_DEFAULTS[zone.roomType] : undefined
  const { sourceSlabId: _source, ...floor } = zone.floor ?? {}
  const own: Settings = {
    ...zone,
    name: isNamedRoom(zone) ? zone.name : undefined,
    color: NEW_COLORS.has(zone.color) ? undefined : zone.color,
    hasCeiling: given && !given.covered ? undefined : zone.hasCeiling,
    ceiling: onlySet(zone.ceiling ?? {}),
    floor: onlySet({
      ...floor,
      ...((floor.drop ?? 0) === (given?.drop ?? 0) && { drop: undefined }),
      ...(floor.elevation === DEFAULT_SLAB_ELEVATION && { elevation: undefined }),
      ...(floor.thickness === DEFAULT_THICKNESS && { thickness: undefined }),
      ...(floor.finish === given?.finish && { finish: undefined }),
    }),
  }
  return onlySet(
    Object.fromEntries(
      Object.entries(own).filter(([key, value]) => !WRITTEN.has(key) && value !== NEW_ROOM[key]),
    ),
  )
}
/** The settings of a room that are of its floor or of its ceiling. */
const OF_SURFACE = { slab: /^(floor|decking)/, ceiling: /^ceiling/ }

/** Whether a person did something to a room, or to a floor or ceiling of it that is `authored`. */
export const isAuthoredRoom = (room: ZoneNode, authored: readonly Surface[]) =>
  authored.length > 0 || Object.keys(roomSettings(room)).length > 0

/** Whether a floor or ceiling of these rooms carries something a person did. */
export function isAuthoredSurface(
  node: Surface,
  rooms: readonly ZoneNode[],
  /** Whether something stands on it or hangs from it. */
  inUse: boolean,
): boolean {
  if (inUse) return true
  if (node.holes.some((_, i) => (node.holeMetadata[i]?.source ?? 'manual') === 'manual'))
    return true
  const side = node.type === 'slab' ? 'floor' : 'ceiling'
  const painted = (room: ZoneNode) =>
    room[side]?.regions?.filter(
      ({ polygon }) => area(intersection(polygon, node.polygon)) > TOUCHES,
    )
  const said = rooms.some((room) =>
    Object.keys(roomSettings({ ...room, [side]: { ...room[side], regions: painted(room) } })).some(
      (key) => OF_SURFACE[node.type].test(key),
    ),
  )
  if (said) return true
  return Object.keys(surfaceSettings(node, rooms[0]?.name)).length > 0
}

const footprint = ({ polygon, holes }: Pick<Surface, 'polygon' | 'holes'>): Polygon => ({
  outer: polygon,
  holes,
})
/** Two surfaces that overlap by less than this (m²) only touch. */
const TOUCHES = 1e-3

/** The holes the walls leave in a surface; its other holes are its own, wherever its edge comes to lie. */
const isRoomHole = (surface: Surface, index: number) =>
  surface.holeMetadata[index]?.source === 'room'
/** The place a surface takes, its own holes included. */
export const outlineOf = (surface: Surface): Polygon => ({
  outer: surface.polygon,
  holes: surface.holes.filter((_, i) => isRoomHole(surface, i)),
})

/** A surface that stays without its room, cut by the openings of its storey as they are now. */
export function withOpenings<T extends Surface>(
  surface: T,
  openings: readonly FloorOpeningNode[],
): T {
  const own = outlineOf(surface)
  const cuts = new Map<string, Polygon[]>()
  for (const { id, polygon, hostZoneId, legacyPlateCuts, legacyCeilingCuts } of openings) {
    if (hostZoneId) continue
    // That of a stair or a lift says what it cuts in each surface.
    const said = legacyPlateCuts || legacyCeilingCuts
    const rings = said
      ? ({ ...legacyPlateCuts, ...legacyCeilingCuts }[surface.id] ?? [])
      : [polygon]
    const parts = rings
      .flatMap((outer) => parted({ outer, holes: [] }, own).inside)
      .filter(({ outer }) => area([{ outer, holes: [] }]) > TOUCHES)
      .map(({ outer }) => ({ outer, holes: [] }))
    if (parts.length) cuts.set(id, parts)
  }
  const held = new Map<string, Polygon[]>()
  for (const [i, outer] of surface.holes.entries()) {
    const { source, openingId = '' } = surface.holeMetadata[i] ?? {}
    if (source === 'floor-opening')
      held.set(openingId, [...(held.get(openingId) ?? []), { outer, holes: [] }])
  }
  // The holes of an opening are one shape, in however many rings they are written.
  const isCut = (id: string) => {
    const [now, was] = [cuts.get(id) ?? [], held.get(id) ?? []]
    const size = area(now)
    return Math.abs(size - area(was)) < TOUCHES && area(intersection(now, was)) > size - TOUCHES
  }
  const wrong = new Set([...cuts.keys(), ...held.keys()].filter((id) => !isCut(id)))
  if (!wrong.size) return surface
  const stays = surface.holes.flatMap((ring, i) => {
    const metadata = surface.holeMetadata[i] ?? { source: 'manual' as const }
    return metadata.source === 'floor-opening' && wrong.has(metadata.openingId ?? '')
      ? []
      : [{ ring, metadata }]
  })
  const added = [...wrong].flatMap((id) =>
    (cuts.get(id) ?? []).map(({ outer }) => ({
      ring: outer,
      metadata: { source: 'floor-opening' as const, openingId: id },
    })),
  )
  const holes = [...stays, ...added]
  return {
    ...surface,
    holes: holes.map(({ ring }) => ring),
    holeMetadata: holes.map(({ metadata }) => metadata),
  }
}

/** What is left of a surface that stays where it was once others take their part of its place. */
export function leftOf(surface: Surface, taken: MultiPolygon): Polygon[] {
  const own = outlineOf(surface)
  const { inside, outside } = parted(own, taken)
  if (area(inside) <= TOUCHES) return [own]
  return outside
    .map((part) => ({ ...part, outer: withoutSpikes(part.outer) }))
    .filter((part) => area([part]) > 0.01)
    .sort((a, b) => area([b]) - area([a]))
}

/** Where two outlines run along each other, what is left may keep a point the outline only goes to and back from. */
function withoutSpikes(ring: Polygon['outer']): Polygon['outer'] {
  const at = ring.findIndex((b, i) => {
    const [a, c] = [ring.at(i - 1)!, ring[(i + 1) % ring.length]!]
    const [u, v] = [
      [a[0] - b[0], a[1] - b[1]],
      [c[0] - b[0], c[1] - b[1]],
    ] as const
    const [short, long] = [Math.hypot(...u), Math.hypot(...v)].sort((x, y) => x - y) as [
      number,
      number,
    ]
    if (short < 0.05) return false
    return u[0] * v[0] + u[1] * v[1] > 0 && Math.abs(u[0] * v[1] - u[1] * v[0]) < 3e-4 * long
  })
  return at < 0 || ring.length < 4 ? ring : withoutSpikes(ring.filter((_, i) => i !== at))
}

/** The surface cut down to one part of itself, with what of its own holes lies in it. */
export function partOf<T extends Surface>(surface: T, part: Polygon): T {
  if (part.outer === surface.polygon) return surface
  const holes = [...part.holes]
  const holeMetadata: Surface['holeMetadata'] = holes.map(() => ({ source: 'room' }))
  for (const [i, hole] of surface.holes.entries()) {
    if (isRoomHole(surface, i)) continue
    const { inside } = parted({ outer: hole, holes: [] }, [part])
    const whole = area(inside) > area([{ outer: hole, holes: [] }]) - 1e-6
    // Where the edge only grazes a hole there is none.
    const rest = inside.filter((one) => area([one]) > TOUCHES)
    for (const ring of whole ? [hole] : rest.map(({ outer }) => outer)) {
      holes.push(ring)
      holeMetadata.push(surface.holeMetadata[i] ?? { source: 'manual' })
    }
  }
  return { ...surface, polygon: part.outer, holes, holeMetadata }
}
