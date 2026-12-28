import { isNamedRoom } from './authored-surface'
import { comparePlaces } from './level-footprints'
import { area, containsPoint, intersection, type Polygon, type Ring } from './polygon-boolean'

/**
 * Which existing zone becomes the room of an enclosed face. Shared by the M3 load
 * migration and the structure kernel so both load paths and live edits agree.
 *
 * Hand-drawn zones are loose: drawn to wall centre lines, inner or outer faces,
 * tens of centimetres off, sometimes spanning a closet or a second space behind a
 * wall. A zone is its face's room when the face holds most of the zone and the zone
 * covers most of the face's clear floor, or when the two simply match (IoU).
 */
export const ROOM_MATCH_IOU = 0.9
/** Part of the face's clear floor the zone must cover. */
export const ROOM_ADOPT_COVER = 0.5
/** Part of the zone that must lie in the face (its dominant face). */
export const ROOM_ADOPT_SHARE = 0.5

/** `key` is the face's canonical id (its room id), so ties never depend on face order. */
export type AdoptionFace = { key: string; polygon: Polygon; clear: Polygon }
export type IdentityFace = Omit<AdoptionFace, 'clear'> & {
  boundaryWallIds: readonly string[]
  boundarySeparatorIds: readonly string[]
}
export type ExistingRoom = {
  id: string
  name?: string
  polygon: Ring
  holes?: Ring[]
  seed?: [number, number]
  boundaryWallIds?: readonly string[]
  boundarySeparatorIds?: readonly string[]
  enclosureStatus?: string
}
export type AdoptionZone = { id: string; polygon: Ring; holes?: Ring[] }
export type ZoneFaceFit = {
  face: number
  key: string
  /** Zone area inside the face reference polygon / zone area. */
  share: number
  /** Zone area inside the face clear polygon / clear area. */
  cover: number
  /** Best IoU against the reference or the clear polygon. */
  iou: number
}

const EPSILON = 1e-9

function bounds(rings: Ring[]) {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const ring of rings)
    for (const [x, y] of ring) {
      minX = Math.min(minX, x)
      minY = Math.min(minY, y)
      maxX = Math.max(maxX, x)
      maxY = Math.max(maxY, y)
    }
  return { minX, minY, maxX, maxY }
}

function overlaps(a: ReturnType<typeof bounds>, b: ReturnType<typeof bounds>) {
  return a.minX < b.maxX && b.minX < a.maxX && a.minY < b.maxY && b.minY < a.maxY
}

type AdoptionFaceMeta = {
  box: ReturnType<typeof bounds>
  faceArea: number
  clearArea: number
  exactSig?: string
}

const frozenZoneFaceFitCache = new WeakMap<AdoptionZone, Map<string, ZoneFaceFit | null>>()

function isFrozenRing(ring: Ring): boolean {
  if (!Object.isFrozen(ring)) return false
  for (let i = 0; i < ring.length; i += 1) {
    if (!Object.isFrozen(ring[i])) return false
  }
  return true
}

function isDeeplyFrozenZone(zone: AdoptionZone): boolean {
  if (!Object.isFrozen(zone) || !isFrozenRing(zone.polygon)) return false
  const holes = zone.holes
  if (!holes) return true
  // An empty but mutable holes list can still gain a hole, so it must be frozen too.
  if (!Object.isFrozen(holes)) return false
  for (let i = 0; i < holes.length; i += 1) {
    if (!isFrozenRing(holes[i]!)) return false
  }
  return true
}

function exactRingKey(ring: Ring): string {
  let out = ''
  for (let i = 0; i < ring.length; i += 1) {
    const pt = ring[i]!
    out += `${pt[0]},${pt[1]};`
  }
  return out
}

function exactPolygonKey(polygon: Polygon): string {
  if (!polygon.holes.length) return exactRingKey(polygon.outer)
  let out = exactRingKey(polygon.outer)
  for (let i = 0; i < polygon.holes.length; i += 1) {
    out += `|${exactRingKey(polygon.holes[i]!)}`
  }
  return out
}

function exactAdoptionFaceSignature(face: AdoptionFace): string {
  return `${face.key}\0${exactPolygonKey(face.polygon)}\0${exactPolygonKey(face.clear)}`
}

function buildAdoptionFaceMeta(faces: readonly AdoptionFace[]): AdoptionFaceMeta[] {
  return faces.map((face) => ({
    box: bounds([face.polygon.outer]),
    faceArea: area([face.polygon]),
    clearArea: face.clear.outer.length >= 3 ? area([face.clear]) : 0,
  }))
}

function zoneFaceFitsWithMeta(
  zone: AdoptionZone,
  faces: readonly AdoptionFace[],
  knownOverlaps?: readonly number[],
  precomputedMeta?: AdoptionFaceMeta[],
): ZoneFaceFit[] {
  const polygon: Polygon = { outer: zone.polygon, holes: zone.holes ?? [] }
  const zoneArea = area([polygon])
  if (!(zoneArea > EPSILON)) return []
  const box = bounds([zone.polygon])
  const frozenZone = isDeeplyFrozenZone(zone)
  const fits: ZoneFaceFit[] = []
  for (let index = 0; index < faces.length; index++) {
    if (knownOverlaps && !(knownOverlaps[index]! > 0)) continue
    const face = faces[index]!
    const info = precomputedMeta?.[index]
    const faceBox = info ? info.box : bounds([face.polygon.outer])
    if (!overlaps(box, faceBox)) continue
    if (frozenZone) {
      let byFace = frozenZoneFaceFitCache.get(zone)
      let faceSig: string
      if (info) {
        if (info.exactSig === undefined) {
          info.exactSig = exactAdoptionFaceSignature(face)
        }
        faceSig = info.exactSig
      } else {
        faceSig = exactAdoptionFaceSignature(face)
      }
      if (byFace?.has(faceSig)) {
        const hit = byFace.get(faceSig)
        if (hit) fits.push(hit.face === index ? hit : { ...hit, face: index })
        continue
      }
      const faceArea = info ? info.faceArea : area([face.polygon])
      const overlap = polygonsEqual(polygon, face.polygon)
        ? faceArea
        : area(intersection(polygon, face.polygon))
      let fit: ZoneFaceFit | null = null
      if (overlap > EPSILON) {
        const clearArea = info
          ? info.clearArea
          : face.clear.outer.length >= 3
            ? area([face.clear])
            : 0
        const clearOverlap =
          clearArea > EPSILON
            ? polygonsEqual(polygon, face.clear)
              ? clearArea
              : area(intersection(polygon, face.clear))
            : overlap
        fit = {
          face: index,
          key: face.key,
          share: overlap / zoneArea,
          cover: clearOverlap / (clearArea > EPSILON ? clearArea : faceArea),
          iou: Math.max(
            overlap / (zoneArea + faceArea - overlap),
            clearArea > EPSILON ? clearOverlap / (zoneArea + clearArea - clearOverlap) : 0,
          ),
        }
      }
      if (!byFace) {
        byFace = new Map()
        frozenZoneFaceFitCache.set(zone, byFace)
      }
      if (byFace.size >= 64) byFace.clear()
      byFace.set(faceSig, fit)
      if (fit) fits.push(fit)
      continue
    }
    const faceArea = info ? info.faceArea : area([face.polygon])
    const overlap = polygonsEqual(polygon, face.polygon)
      ? faceArea
      : area(intersection(polygon, face.polygon))
    if (!(overlap > EPSILON)) continue
    const clearArea = info ? info.clearArea : face.clear.outer.length >= 3 ? area([face.clear]) : 0
    const clearOverlap =
      clearArea > EPSILON
        ? polygonsEqual(polygon, face.clear)
          ? clearArea
          : area(intersection(polygon, face.clear))
        : overlap
    fits.push({
      face: index,
      key: face.key,
      share: overlap / zoneArea,
      cover: clearOverlap / (clearArea > EPSILON ? clearArea : faceArea),
      iou: Math.max(
        overlap / (zoneArea + faceArea - overlap),
        clearArea > EPSILON ? clearOverlap / (zoneArea + clearArea - clearOverlap) : 0,
      ),
    })
  }
  return fits
}

/** Every face the zone overlaps, with its fit numbers, in face order. */
export function zoneFaceFits(
  zone: AdoptionZone,
  faces: readonly AdoptionFace[],
  knownOverlaps?: readonly number[],
): ZoneFaceFit[] {
  return zoneFaceFitsWithMeta(zone, faces, knownOverlaps)
}

/** The face holding most of the zone, when the zone is that face's room. */
export function adoptableFace(fits: readonly ZoneFaceFit[]): ZoneFaceFit | undefined {
  let best: ZoneFaceFit | undefined
  for (const fit of fits)
    if (
      !best ||
      fit.share > best.share + EPSILON ||
      (Math.abs(fit.share - best.share) <= EPSILON &&
        (fit.cover > best.cover + EPSILON ||
          (Math.abs(fit.cover - best.cover) <= EPSILON && fit.key < best.key)))
    )
      best = fit
  if (!best) return
  return best.iou >= ROOM_MATCH_IOU ||
    (best.cover >= ROOM_ADOPT_COVER && best.share >= ROOM_ADOPT_SHARE)
    ? best
    : undefined
}

/** Orders two candidates for one face: the zone covering more of it wins. */
export function compareAdoptionFits(
  a: { id: string; fit: ZoneFaceFit },
  b: { id: string; fit: ZoneFaceFit },
) {
  return (
    b.fit.cover - a.fit.cover || b.fit.iou - a.fit.iou || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

/** Face index → adopted zone id; at most one zone per face, one face per zone. */
export function electAdoptedZones(
  faces: readonly AdoptionFace[],
  zones: readonly AdoptionZone[],
): Map<number, string> {
  const meta = zones.length > 1 ? buildAdoptionFaceMeta(faces) : undefined
  const candidates = new Map<number, { id: string; fit: ZoneFaceFit }[]>()
  for (const zone of zones) {
    const fit = adoptableFace(zoneFaceFitsWithMeta(zone, faces, undefined, meta))
    if (!fit) continue
    const list = candidates.get(fit.face) ?? []
    list.push({ id: zone.id, fit })
    candidates.set(fit.face, list)
  }
  const elected = new Map<number, string>()
  for (const [face, list] of candidates) elected.set(face, list.sort(compareAdoptionFits)[0]!.id)
  return elected
}

function ringsEqual(a: Ring, b: Ring) {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]![0] !== b[i]![0] || a[i]![1] !== b[i]![1]) return false
  }
  return true
}

function polygonsEqual(a: Polygon, b: Polygon) {
  if (!ringsEqual(a.outer, b.outer)) return false
  if (a.holes.length !== b.holes.length) return false
  for (let i = 0; i < a.holes.length; i += 1) {
    if (!ringsEqual(a.holes[i]!, b.holes[i]!)) return false
  }
  return true
}

function pointInBox(point: readonly [number, number], box: ReturnType<typeof bounds>) {
  return (
    point[0] >= box.minX - EPSILON &&
    point[0] <= box.maxX + EPSILON &&
    point[1] >= box.minY - EPSILON &&
    point[1] <= box.maxY + EPSILON
  )
}

function iou(a: Polygon, b: Polygon) {
  if (!overlaps(bounds([a.outer]), bounds([b.outer]))) return 0
  if (polygonsEqual(a, b)) return area([a]) > 0 ? 1 : 0
  const overlap = area(intersection(a, b))
  const combined = area([a]) + area([b]) - overlap
  return combined > 0 ? overlap / combined : 0
}

const boundaryKey = (walls: readonly string[] = [], separators: readonly string[] = []) => {
  if (walls.length === 0 && separators.length === 0) return ''
  return `${[...walls].sort().join(',')}|${[...separators].sort().join(',')}`
}

const faceMetaCache = new WeakMap<
  readonly IdentityFace[],
  Array<{ box: ReturnType<typeof bounds>; boundaryKey: string }>
>()

function identityFaceMeta(faces: readonly IdentityFace[]) {
  let meta = faceMetaCache.get(faces)
  if (!meta) {
    meta = faces.map((face) => ({
      box: bounds([face.polygon.outer]),
      boundaryKey: boundaryKey(face.boundaryWallIds, face.boundarySeparatorIds),
    }))
    faceMetaCache.set(faces, meta)
  }
  return meta
}

/**
 * The face an existing room keeps: the face with exactly its boundaries (nothing
 * about it changed, even where degenerate faces overlap), then the outer face when
 * its separators just carved an island, then the face holding its seed, then the
 * largest overlap.
 * Shared by the load migration and the structure kernel, so a reload never trades an
 * existing room for a newly created one.
 */
export function existingRoomFace(
  room: ExistingRoom,
  faces: readonly IdentityFace[],
  overlaps: readonly number[] = faces.map((face) =>
    iou({ outer: room.polygon, holes: room.holes ?? [] }, face.polygon),
  ),
): number | undefined {
  const holes = room.holes ?? []
  const separators = room.boundarySeparatorIds ?? []
  const own = boundaryKey(room.boundaryWallIds, separators)
  const meta = identityFaceMeta(faces)
  const candidates: Array<{
    index: number
    key: string
    exact: boolean
    overlap: number
    seed: boolean
    islandOuter: boolean
  }> = []
  for (let index = 0; index < faces.length; index += 1) {
    const face = faces[index]!
    const faceInfo = meta[index]!
    const overlap = overlaps[index]!
    const seed =
      !!room.seed && pointInBox(room.seed, faceInfo.box) && containsPoint([face.polygon], room.seed)
    if (!seed && !(overlap > 0)) continue
    candidates.push({
      index,
      key: face.key,
      exact: own !== '' && faceInfo.boundaryKey === own,
      overlap,
      seed,
      // A new separator island takes area from the room, never its identity,
      // even when the old seed lies inside the new island.
      islandOuter:
        face.polygon.holes.length > holes.length &&
        face.boundarySeparatorIds.some((id) => !separators.includes(id)) &&
        iou({ outer: room.polygon, holes: [] }, { outer: face.polygon.outer, holes: [] }) >
          1 - 1e-6,
    })
  }
  if (candidates.length === 0) return undefined
  if (candidates.length === 1) return candidates[0]!.index
  candidates.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      Number(b.islandOuter) - Number(a.islandOuter) ||
      Number(b.seed) - Number(a.seed) ||
      b.overlap - a.overlap ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  )
  return candidates[0]?.index
}

let yielding: ReadonlySet<string> = new Set()

/**
 * Runs an undo in which these rooms, which the undone edit made, give way to those it found. That
 * a person named one since does not make it the room that was there.
 */
export function withYieldingRooms<T>(rooms: Iterable<string>, run: () => T): T {
  const outer = yielding
  yielding = new Set(rooms)
  try {
    return run()
  } finally {
    yielding = outer
  }
}

/**
 * Among existing rooms keeping one face, one that an undo gives back survives, then one that a
 * person named, then a closed one, then the one covering most of it.
 */
export function compareExistingRooms(face: IdentityFace) {
  const covered = new Map<string, number>()
  const cover = (room: ExistingRoom) => {
    let value = covered.get(room.id)
    if (value === undefined) {
      value = area(intersection({ outer: room.polygon, holes: room.holes ?? [] }, face.polygon))
      covered.set(room.id, value)
    }
    return value
  }
  return (a: ExistingRoom, b: ExistingRoom) =>
    Number(yielding.has(a.id)) - Number(yielding.has(b.id)) ||
    Number(isNamedRoom(b)) - Number(isNamedRoom(a)) ||
    Number(a.enclosureStatus === 'open') - Number(b.enclosureStatus === 'open') ||
    cover(b) - cover(a) ||
    comparePlaces(a.polygon, b.polygon) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
