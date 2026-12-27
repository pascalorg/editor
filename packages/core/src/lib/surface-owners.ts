import { evaluateSurface, surfaceCoordinates } from '../intent/surface-charts'
import { elementDependents, queryNodes } from '../runtime/node-queries'
import { editRecord, recordBase, recordEdits } from '../runtime/record-edits'
import type {
  AnyNode,
  AnyNodeId,
  CeilingNode,
  FloorOpeningNode,
  SlabNode,
  ZoneNode,
} from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { ceilingReaches, lowestCeiling } from '../services/level-height'
import { isAuthoredSurface, outlineOf, partOf } from './authored-surface'
import { floorSupport, isFloorPlacedIntent, type PositionedIntent } from './floor-placed-intent'
import { comparePlaces } from './level-footprints'
import { replacementPlateFor } from './plate-reference'
import {
  area,
  containsPoint,
  difference,
  intersection,
  type Polygon,
  parted,
} from './polygon-boolean'
import { porchPartOf } from './porch-framing-sync'
import { type ExistingRoom, existingRoomFace, type IdentityFace } from './room-zone-adoption'

/**
 * Who owns what once the walls of a storey changed: which room each place is, which room has which
 * ceiling, and on which floor or under which ceiling every object is. Asked over all rooms, surfaces
 * and objects at once, from where they lie: no answer hangs on an id or on what was asked before.
 */

type Nodes = Readonly<Record<string, AnyNode>>
type Surface = SlabNode | CeilingNode

/** Two places that overlap by less than this (m²) only touch. */
const TOUCHES = 1e-3
const footprint = ({
  polygon,
  holes,
}: {
  polygon: Polygon['outer']
  holes?: Polygon['holes']
}) => ({
  outer: polygon,
  holes: holes ?? [],
})
const isSurface = (node: AnyNode | undefined): node is Surface =>
  node?.type === 'ceiling' || isNativeSlab(node)

/**
 * The face each room has now. A closed room keeps its own (`existingRoomFace`). One that stands open
 * is closed again by the walls round most of it: by fewer it stays open beside the new room, and it
 * goes only once closed rooms have all of its place.
 */
export function facesOfRooms(
  rooms: readonly ExistingRoom[],
  faces: readonly IdentityFace[],
  {
    known = new Map(),
    overlapsOf,
  }: {
    /** Rooms already known to have kept their face. */
    known?: ReadonlyMap<string, number>
    overlapsOf?: (room: ExistingRoom) => readonly number[]
  } = {},
): Map<string, number> {
  const faceOf = new Map(known)
  const open: ExistingRoom[] = []
  for (const room of rooms) {
    if (faceOf.has(room.id)) continue
    if (room.enclosureStatus === 'open') {
      open.push(room)
      continue
    }
    const face = existingRoomFace(room, faces, overlapsOf?.(room))
    if (face !== undefined) faceOf.set(room.id, face)
  }
  const closed = new Set(faceOf.values())
  const places = open.map((room) => {
    const own = footprint(room)
    let left = area([own])
    const over = faces
      .flatMap((face, index) => {
        const share = area(intersection(own, face.polygon))
        left -= share
        return share > TOUCHES ? [{ index, share, place: face.polygon.outer }] : []
      })
      .sort((a, b) => b.share - a.share || comparePlaces(a.place, b.place))
    return { room, own, left, over }
  })
  // Of two that stood open where one room is now, it is the one that lies over more of it.
  places.sort(
    (a, b) =>
      (b.over[0]?.share ?? 0) - (a.over[0]?.share ?? 0) || comparePlaces(a.own.outer, b.own.outer),
  )
  for (const { room, own, left, over } of places) {
    const free = over.find(({ index }) => !closed.has(index))
    if (free && free.share > left + TOUCHES) {
      faceOf.set(room.id, free.index)
      closed.add(free.index)
    } else if (over[0] && !free && left < 0.01 * area([own])) faceOf.set(room.id, over[0].index)
  }
  return faceOf
}

/** Whether a person did something to one of these floors and ceilings of a room in a place of it. */
export const isWorkedOn = (
  place: Polygon,
  room: ZoneNode,
  surfaces: readonly Surface[],
  standing: Standing,
) =>
  surfaces.some((surface) =>
    intersection([footprint({ ...surface, holes: [] })], [place]).some((over) => {
      if (area([over]) <= TOUCHES) return false
      const piece = partOf(surface, over)
      return isAuthoredSurface(piece, [room], standsWithin(standing, piece))
    }),
  )

/**
 * What closed rooms left of one that stood open: the parts where a person did something to its floor
 * or ceiling, the largest first, and all there is where nothing was done to any.
 */
export function placeLeftOpen(
  room: ZoneNode,
  faces: readonly IdentityFace[],
  surfaces: readonly Surface[],
  standing: Standing,
): { parts: Polygon[]; authored: Polygon[] } {
  const parts = parted(
    footprint(room),
    faces.map(({ polygon }) => polygon),
  )
    .outside.filter((part) => area([part]) > TOUCHES)
    .sort((a, b) => area([b]) - area([a]) || comparePlaces(a.outer, b.outer))
  const authored = parts.filter((part) => isWorkedOn(part, room, surfaces, standing))
  return { parts, authored }
}

/** A room that needs a ceiling. */
type CeilingPlace = { index: number; room: ZoneNode; source?: ZoneNode; clear: Polygon }

/**
 * The ceiling each room has: its own, that of a room it took in, or one nobody has that lies over it.
 * A room without one gets a piece of the one that lay over most of it, with all its settings.
 */
export function ceilingsOfRooms(
  places: readonly CeilingPlace[],
  ceilings: readonly CeilingNode[],
  {
    rooms,
    joined,
    cover,
  }: {
    /** Every room there was or is. */
    rooms: ReadonlySet<string>
    /** Rooms that went into another. */
    joined: ReadonlyMap<string, string>
    /** The part of a place a ceiling lies over, from 0 to 1. */
    cover: (ceiling: CeilingNode, place: CeilingPlace) => number
  },
): Map<number, { own?: CeilingNode; pieceOf?: CeilingNode }> {
  const bySize = [...ceilings].sort(
    (a, b) =>
      area([footprint(b)]) - area([footprint(a)]) ||
      comparePlaces(a.polygon, b.polygon) ||
      (a.id < b.id ? -1 : 1),
  )
  const own = new Map<string, CeilingNode>()
  for (const ceiling of bySize)
    if (ceiling.zoneId && !own.has(ceiling.zoneId)) own.set(ceiling.zoneId, ceiling)
  for (const ceiling of bySize) {
    const into = joined.get(ceiling.zoneId ?? '')
    if (into && !own.has(into)) own.set(into, ceiling)
  }
  const loose = bySize.filter(({ zoneId }) => !(zoneId && rooms.has(zoneId)))
  const result = new Map<number, { own?: CeilingNode; pieceOf?: CeilingNode }>()
  const without: CeilingPlace[] = []
  for (const place of places) {
    const ceiling = own.get(place.room.id)
    if (ceiling) result.set(place.index, { own: ceiling })
    else without.push(place)
  }
  const most = (among: readonly CeilingNode[], place: CeilingPlace) => {
    let best: { ceiling: CeilingNode; share: number } | undefined
    for (const ceiling of among) {
      const share = cover(ceiling, place)
      if (share > (best?.share ?? 0) + 1e-9) best = { ceiling, share }
    }
    return best
  }
  const taken = new Map<CeilingNode, { index: number; share: number }>()
  for (const place of without) {
    const best = most(loose, place)
    if (best && best.share >= COVERS && best.share > (taken.get(best.ceiling)?.share ?? 0))
      taken.set(best.ceiling, { index: place.index, share: best.share })
  }
  for (const [ceiling, { index }] of taken) result.set(index, { own: ceiling })
  for (const place of without) {
    if (result.has(place.index)) continue
    const best = most(bySize, place)
    result.set(place.index, best && best.share >= COVERS / 2 ? { pieceOf: best.ceiling } : {})
  }
  return result
}
/** The part of a room a ceiling nobody has must lie over to be its own. */
const COVERS = 0.6

/** Of each surface, the objects on it: whether each is on a given part of it. */
export type Standing = ReadonlyMap<string, readonly ((part: Surface) => boolean)[]>

/**
 * What a person put on each floor and under each ceiling of a storey: tied to it, hung from it, or
 * standing there by the support the editor finds for it.
 */
export function objectsOnSurfaces(
  objects: Iterable<AnyNode>,
  nodes: Nodes,
  levelId: string,
): Standing {
  const standing = new Map<string, ((part: Surface) => boolean)[]>()
  const support = floorSupport(nodes, levelId)
  const add = (id: string | undefined, on: (part: Surface) => boolean) => {
    const found = nodes[id ?? '']
    if (!isSurface(found)) return
    const surface = uncut(found)
    // One that is not over what it is tied to is on the whole of it still, and on no part of it.
    const whole = area([footprint(surface)]) * 0.9
    const own = on(surface) ? on : (part: Surface) => area([footprint(part)]) > whole
    const list = standing.get(surface.id)
    if (list) list.push(own)
    else standing.set(surface.id, [own])
  }
  for (const node of objects) {
    // The structure itself puts up a porch's posts, and a wall elects its floor.
    if (isNativeWall(node) || isNativeSlab(node) || porchPartOf(node)) continue
    if (node.type === 'floor-opening') {
      // One a stair or a lift has goes and comes with that.
      if (node.source !== 'manual' || node.ownerId) continue
      for (const surface of drawnSurfaces(node, nodes, levelId))
        add(surface.id, (part) => shareOf(node, part) > TOUCHES)
      continue
    }
    const on = (part: Surface) => isOn(node, part, nodes, support.holds)
    const { surfaceBinding, supportSlabId, deckSlabId } = node as Ties
    const hung = nodes[node.parentId ?? '']?.type === 'ceiling' ? node.parentId! : undefined
    const own = surfaceBinding?.target ?? hung ?? supportSlabId
    const at = placeOf(node, nodes)
    // Where two floors meet it is on both.
    const floors =
      at && !hung && node.parentId === levelId && isFloorPlacedIntent(node)
        ? support.under({ ...standingAt(node, at), supportSlabId: own })
        : []
    for (const id of new Set([...floors.map(({ id }) => id as string), own])) add(id, on)
    add(deckSlabId, () => true)
  }
  return standing
}

/** The floors or ceilings of a storey an opening is drawn on. */
const drawnSurfaces = (opening: FloorOpeningNode, nodes: Nodes, levelId: string): Surface[] => {
  const level = nodes[levelId]
  const type = opening.drawnOn === 'ceiling' ? 'ceiling' : 'slab'
  return (level?.type === 'level' ? level.children : []).flatMap((id) => {
    const node = nodes[id]
    if (!isSurface(node) || node.type !== type) return []
    return node.id === opening.surfaceId || shareOf(opening, node) > TOUCHES ? [node] : []
  })
}
/** How much of an opening lies in a surface, whose hole it is. */
const shareOf = (opening: FloorOpeningNode, { polygon }: Surface) =>
  area(intersection(opening.polygon, polygon))

/** Whether an object is on this floor, by its footprint, or under this ceiling, by the point it hangs from. */
function isOn(
  node: AnyNode,
  surface: Surface,
  nodes: Nodes,
  holds: (slab: SlabNode, node: PositionedIntent) => boolean,
) {
  const at = placeOf(node, nodes)
  if (!at) return true
  if (surface.type === 'ceiling') return ceilingReaches(surface, ...at)
  return isFloorPlacedIntent(node)
    ? holds(surface, standingAt(node, at))
    : containsPoint([footprint(surface)], at)
}
const standingAt = (node: PositionedIntent, [x, z]: [number, number]): PositionedIntent =>
  Object.assign({}, node, { position: [x, node.position[1], z] })

type Tie = NonNullable<Extract<AnyNode, { type: 'item' }>['surfaceBinding']>
type Ties = {
  surfaceBinding?: Tie
  supportSlabId?: string
  supportedBy?: { nodeId: string }
  deckSlabId?: string
}

function placeOf(node: AnyNode, nodes: Nodes): [number, number] | undefined {
  const point = boundPoint(node, nodes)
  if (point) return [point[0], point[2]]
  return 'position' in node && Array.isArray(node.position)
    ? [node.position[0], node.position[2]]
    : undefined
}
function boundPoint(node: AnyNode, nodes: Nodes) {
  const binding = (node as Ties).surfaceBinding
  const host = binding && nodes[binding.target]
  return isSurface(host)
    ? evaluateSurface(host, binding!.feature, binding!.u, binding!.v).position
    : undefined
}

/** What changes of an object that is on another surface now. */
export type Moved = {
  parentId?: string
  surfaceId?: string
  position?: [number, number, number]
} & Ties

export function surfaceUsers(nodes: Nodes, local: AnyNode[], targets: Iterable<string>) {
  const ids = new Set(local.map((n) => n.id as string))
  let base = nodes
  while (recordBase(base)) {
    for (const id of recordEdits(base)!.keys()) ids.add(id)
    base = recordBase(base)!
  }
  // A detached graph may not have a document's reverse index.
  if (!elementDependents(base, '')) return queryNodes(nodes, {})
  for (const target of targets) for (const id of elementDependents(base, target)!) ids.add(id)
  return [...ids].flatMap((id) => nodes[id] ?? [])
}

/**
 * The surface every object is on: the one it was on where that still lies there, or else the one that
 * does. One that has nothing at its place stays with its own, and follows what took the place of that.
 */
export function objectsAfter({
  objects,
  nodes,
  surfaces,
  gone,
  levelId,
}: {
  objects: Iterable<AnyNode>
  nodes: Nodes
  /** The floors and ceilings of the storey as they are now. */
  surfaces: readonly Surface[]
  /** Those that went, each with what took most of its place. */
  gone: ReadonlyMap<string, string | undefined>
  levelId: string
}): Map<string, Moved> {
  const now = new Map<string, Surface>(surfaces.map((surface) => [surface.id, surface]))
  const floors = surfaces.filter((surface): surface is SlabNode => isNativeSlab(surface))
  const ceilings = surfaces.filter((surface) => surface.type === 'ceiling')
  const support = floorSupport(nodes, levelId, floors)
  let after: Nodes | undefined
  /** The floor or ceiling an object is on: its own as long as that is there for it. */
  const hostOf = (node: AnyNode, id: string): Surface | undefined => {
    const own = now.get(id)
    if (own && isOn(node, own, nodes, support.holds)) return own
    const at = placeOf(node, nodes)
    let other: Surface | null | undefined
    if (at && nodes[id]?.type === 'ceiling') {
      after ??= Object.assign(editRecord(nodes), Object.fromEntries(now))
      other = lowestCeiling(ceilings, after as Record<AnyNodeId, AnyNode>, ...at)
    } else if (at && isFloorPlacedIntent(node))
      other = support.under({ ...standingAt(node, at), supportSlabId: undefined })[0]
    else if (node.parentId === levelId)
      other = now.get(replacementPlateFor(node, 'supportSlabId', floors, nodes) ?? '')
    return other ?? own ?? now.get(gone.get(id) ?? '')
  }
  const moved = new Map<string, Moved>()
  for (const node of objects) {
    const change: Moved = {}
    if (node.type === 'floor-opening' && node.surfaceId) {
      const own = node.surfaceId
      if (!now.has(own) && !gone.has(own)) continue
      const kept = now.get(own)
      if (kept && shareOf(node, kept) > TOUCHES) continue
      const type = node.drawnOn === 'ceiling' ? 'ceiling' : 'slab'
      const [other] = surfaces
        .filter((surface) => surface.type === type)
        .map((surface) => ({ surface, share: shareOf(node, surface) }))
        .filter(({ share }) => share > TOUCHES)
        .sort((a, b) => b.share - a.share || comparePlaces(a.surface.polygon, b.surface.polygon))
      const id = other?.surface.id ?? kept?.id ?? gone.get(own)
      if (id !== own) moved.set(node.id, { surfaceId: id })
      continue
    }
    const { surfaceBinding: binding, supportSlabId, supportedBy, deckSlabId } = node as Ties
    const parent = nodes[node.parentId ?? '']
    const hung = parent?.type === 'ceiling' && parent.parentId === levelId
    const ours = (id: string | undefined): id is string => !!id && (now.has(id) || gone.has(id))
    const tied = binding && ours(binding.target)
    if (tied || hung) {
      const host = hostOf(node, tied ? binding.target : parent!.id)
      if (tied && host?.id !== binding.target) {
        const point = boundPoint(node, nodes)
        change.surfaceBinding =
          host && point
            ? { ...binding, target: host.id, ...chart(host, binding.feature, point) }
            : undefined
        // On its own it is placed over the floor under it: there is none now, or there is again.
        if (!host && point && isFloorPlacedIntent(node))
          change.position = [node.position[0], node.position[1] - point[1], node.position[2]]
      }
      if (hung && host?.id !== parent.id)
        change.parentId = host?.type === 'ceiling' ? host.id : levelId
    }
    if (ours(supportSlabId) && !isNativeWall(node)) {
      const host = hostOf(node, supportSlabId)?.id
      if (host !== supportSlabId) change.supportSlabId = host
    } else if (supportSlabId && gone.has(supportSlabId))
      change.supportSlabId = replacementPlateFor(node, 'supportSlabId', floors, nodes)
    // The two say one thing: what it stands on.
    if (supportedBy && supportedBy.nodeId === supportSlabId && 'supportSlabId' in change)
      change.supportedBy = change.supportSlabId ? { nodeId: change.supportSlabId } : undefined
    if (deckSlabId && gone.has(deckSlabId))
      change.deckSlabId = replacementPlateFor(node, 'deckSlabId', floors, nodes)
    if (Object.keys(change).length) moved.set(node.id, change)
  }
  return moved
}
const chart = (host: Surface, feature: string, point: [number, number, number]) => {
  const { u, v } = surfaceCoordinates(host, feature, point)
  return { u, v }
}

/** What took most of the place of a surface that went, one of the same room before others. */
export function heirOf(
  surface: Surface,
  after: readonly Surface[],
  sameRoom: (id: Surface) => boolean,
) {
  const share = (other: Surface) => area(intersection(footprint(surface), footprint(other)))
  return after
    .filter(({ type }) => type === surface.type)
    .map((other) => ({ other, share: share(other), same: Number(sameRoom(other)) }))
    .filter(({ share, same }) => share > TOUCHES || same)
    .sort(
      (a, b) =>
        b.same - a.same || b.share - a.share || comparePlaces(a.other.polygon, b.other.polygon),
    )[0]?.other.id
}

/**
 * Whether any of what is on a surface is, or may be, on this part of it. An opening cut under it
 * takes nothing from what the surface is there for.
 */
export const standsWithin = (standing: Standing, part: Surface) =>
  !!standing.get(part.id)?.some((on) => on(uncut(part)))
const uncut = (surface: Surface) => ({
  ...surface,
  holes: outlineOf(surface).holes,
  holeMetadata: surface.holeMetadata.filter(({ source }) => source === 'room'),
})

/** A strip between two outlines that is narrower than this (m) over its length is not seen. */
const HAIR = 5e-4

type Outline = Pick<Surface, 'polygon' | 'holes' | 'holeMetadata'>

/** Whether a part of a floor or ceiling is too narrow to see. */
export function isHair(part: Polygon): boolean {
  return 2 * area([part]) < HAIR * lengthOf(part)
}
const lengthOf = ({ outer, holes }: Polygon) =>
  [outer, ...holes].reduce(
    (sum, ring) =>
      ring.reduce((part, [x, z], i) => {
        const [nextX, nextZ] = ring[(i + 1) % ring.length]!
        return part + Math.hypot(nextX - x, nextZ - z)
      }, sum),
    0,
  )

/** Whether two outlines take the same place to the eye, cut by the same openings. */
export function isSamePlace(one: Outline, other: Outline): boolean {
  const cuts = ({ holeMetadata }: Outline) =>
    holeMetadata
      .filter(({ source }) => source !== 'room')
      .map((cut) => JSON.stringify(Object.entries(cut).sort()))
      .sort()
      .join()
  if (cuts(one) !== cuts(other)) return false
  const [a, b] = [footprint(one), footprint(other)]
  if (Math.abs(area([a]) - area([b])) > HAIR * (lengthOf(a) + lengthOf(b))) return false
  return [...difference(a, b), ...difference(b, a)].every(isHair)
}

/** A floor or ceiling drawn anew keeps the outline it had where nobody can tell the two apart. */
export function withOutlineBefore(made: AnyNode, before: AnyNode | undefined): AnyNode {
  if (!isSurface(made) || !isSurface(before) || made.boundary !== 'auto') return made
  if (!isSamePlace(made, before)) return made
  const { polygon, holes, holeMetadata } = before
  return { ...made, polygon, holes, holeMetadata } as AnyNode
}
