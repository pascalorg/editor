import {
  type AnyNode,
  area,
  containsPoint,
  difference,
  getCachedLevelMiters,
  getWallPlanFootprint,
  isOpenOrOutdoorZone,
  type LevelNode,
  type MultiPolygon,
  pointInPolygon2D,
  polygonsIntersect,
  polygonsOverlap,
  queryNodes,
  resolveLinkedLevelPrototype,
  transformLinkedLevelPoint,
  type WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import {
  type Aperture,
  EXTERIOR,
  type PortalCell,
  type StructuralRecord,
  type WorldBox,
} from '../../engine/portal-graph'
import useViewer from '../../store/use-viewer'
import type { LevelCullMetadata } from './interior-cull/level-metadata'
import { EDGE_GUARD } from './interior-cull/plate-coverage'
import type { RoomProof } from './interior-structure-build'
import { openingPortal } from './portal-glass-policy'
import {
  levelPlates,
  type Nodes,
  type Plates,
  planBounds,
  platesAbove,
  type Range,
  type Ring,
  type Solid,
  type SolidCache,
  shapeOf,
  type WallSolid,
  wallSolid,
} from './portal-room-solids'

/** Metres. Shorter walls are parapets and counters: the room is open above them. */
const FULL_HEIGHT_M = 2
/** Metres between two surfaces that touch. */
const TOUCHING = 1e-4
/** Metres around a cut, which is measured to the millimetre. */
const CUT_MARGIN = 0.02

type StoreyWall = {
  solid?: WallSolid
  curtain: boolean
  footprint: MultiPolygon
  extent: THREE.Box2
}
type Sealed = Range & {
  hasFloor: boolean
  hasCeiling: boolean
  gaps: {
    from: Ring[number]
    to: Ring[number]
    at: Range & { outline: Ring }
    opening?: AnyNode
  }[]
  evidence: Solid[]
}
/** Something an eye can be inside of. It is drawn from the outside only. */
type Body = Range & { outline: Ring; extent: THREE.Box2 }
type StoreyCache = {
  solids: SolidCache
  above: SolidCache
  walls: Map<string, { ring: string; footprint: MultiPolygon; extent: THREE.Box2 }>
  rooms: Map<string, { inputs: readonly unknown[]; sealed: Sealed | undefined }>
}
/** Verdicts by the storey's mounted root, so they go with the scene. */
const storeys = new WeakMap<THREE.Object3D, StoreyCache>()

/** The outline moved a hair along its normals, to the side of `side`. Corners stay joined. */
function besideOutline(outline: Ring, side: number): Ring {
  const normals = outline.map(([ax, az], i) => {
    const [bx, bz] = outline[(i + 1) % outline.length]!
    const length = Math.hypot(bx - ax, bz - az)
    return [(az - bz) / length, (bx - ax) / length] as const
  })
  return outline.map(([x, z], i) => {
    const [ux, uz] = normals.at(i - 1)!
    const [vx, vz] = normals[i]!
    const reach = (side * EDGE_GUARD) / Math.max(0.01, 1 + ux * vx + uz * vz)
    return [x + (ux + vx) * reach, z + (uz + vz) * reach]
  })
}

/** The stretches of a segment that no shape covers. A segment along a shape's rim is not covered. */
function bareStretches([a, b]: Ring, shapes: MultiPolygon): Ring[] {
  const [ax, az] = a!
  const [bx, bz] = b!
  const dx = bx - ax
  const dz = bz - az
  const stops = [0, 1]
  for (const { outer, holes } of shapes)
    for (const ring of [outer, ...holes])
      for (const [i, [px, pz]] of ring.entries()) {
        const [qx, qz] = ring[(i + 1) % ring.length]!
        const across = dx * (qz - pz) - dz * (qx - px)
        const at = ((px - ax) * (qz - pz) - (pz - az) * (qx - px)) / across
        if (at > 0 && at < 1) stops.push(at)
      }
  stops.sort((a, b) => a - b)
  const length = Math.hypot(dx, dz)
  const bare: Ring[] = []
  for (const [i, end] of stops.entries()) {
    const start = stops[i - 1] ?? 0
    if ((end - start) * length <= TOUCHING) continue
    const middle = (start + end) / 2
    if (containsPoint(shapes, [ax + dx * middle, az + dz * middle])) continue
    bare.push([
      [ax + dx * start, az + dz * start],
      [ax + dx * end, az + dz * end],
    ])
  }
  return bare
}

/** Whether the plates cover the room, but for slivers. An outline that cannot be cut is not covered. */
function covers(shapes: MultiPolygon, room: MultiPolygon) {
  try {
    return !difference(room, shapes, { throwOnError: true }).length
  } catch {
    return false
  }
}

const through =
  (y: number) =>
  ({ bottom, top }: Range) =>
    bottom <= y + 1e-9 && top >= y - 1e-9

/** Plates that close the room at one height, together with the walls standing at that height. */
function coverAt(room: MultiPolygon, y: number, plates: Solid[], walls: WallSolid[]) {
  const at = through(y)
  const cover = plates.filter(at)
  if (!cover.length) return
  const shapes = cover.flatMap(({ shape }) => shape)
  if (covers(shapes, room)) return cover
  for (const wall of walls) {
    if (!at(wall)) continue
    const cuts = wall.cuts.filter(at).flatMap(({ band }) => shapeOf(band))
    shapes.push(...(cuts.length ? difference(wall.shape, cuts) : wall.shape))
  }
  return covers(shapes, room) ? cover : undefined
}

/** The highest closed floor the walls stand on, taken at its underside where it reaches that. */
function closedFloor(room: MultiPolygon, plates: Solid[], walls: WallSolid[], base: number) {
  const tops = plates.map(({ top }) => top).filter((y) => y >= base - TOUCHING && y <= base + 1)
  for (const y of [...new Set(tops)].sort((a, b) => b - a)) {
    const cover = coverAt(room, y, plates, walls)
    if (!cover) continue
    const underside = Math.max(...cover.map(({ bottom }) => bottom))
    return { cover, y: coverAt(room, underside, cover, []) ? underside : y }
  }
}

/** The lowest closed ceiling the walls reach. */
function closedCeiling(room: MultiPolygon, plates: Solid[], walls: WallSolid[], span: Range) {
  const undersides = plates
    .map(({ bottom }) => bottom)
    .filter((y) => y >= span.bottom + FULL_HEIGHT_M && y <= span.top + TOUCHING)
  for (const y of [...new Set(undersides)].sort((a, b) => a - b)) {
    const cover = coverAt(room, y, plates, walls)
    if (cover) return { cover, y }
  }
}

/**
 * One closed loop, on the outline or a hair to either side of it, has to run through proven walls
 * all the way round, or through walls authored as glass, which are openings from end to end. A
 * missing, damaged or unproven wall seals nothing.
 */
function sealRoom(
  polygon: Ring,
  near: StoreyWall[],
  floors: Plates,
  ceilings: Solid[],
): Sealed | undefined {
  const room = shapeOf(polygon)
  if (floors.missing.some(({ outer }) => polygonsOverlap(outer, polygon))) return
  const around = new Set<StoreyWall>()
  const outline = polygon.filter(([x, z], i) => {
    const [px, pz] = polygon.at(i - 1)!
    return Math.hypot(x - px, z - pz) >= EDGE_GUARD
  })
  if (outline.length < 3) return
  const loops = [0, -1, 1].map((side) => besideOutline(outline, side))
  const edges = outline.map((_, i) => {
    const next = (i + 1) % outline.length
    const [, inner, outer] = loops as [Ring, Ring, Ring]
    const strip: Ring = [inner[i]!, inner[next]!, outer[next]!, outer[i]!]
    const extent = planBounds(shapeOf(strip))
    const walls = near.filter(
      (wall) =>
        wall.extent.intersectsBox(extent) &&
        wall.footprint.some(({ outer }) => polygonsOverlap(outer, strip)),
    )
    for (const wall of walls) around.add(wall)
    return { next, strip, walls }
  })
  const tall = [...around].flatMap(({ solid }) =>
    solid && solid.top - solid.bottom >= FULL_HEIGHT_M ? solid : [],
  )
  const span = {
    bottom: Math.max(...tall.map(({ bottom }) => bottom)),
    top: Math.min(...tall.map(({ top }) => top)),
  }
  if (!(span.top - span.bottom >= FULL_HEIGHT_M)) return
  const opaque = tall.filter(({ glazed }) => !glazed)
  const gapsOf = (loop: Ring) => {
    const gaps: Sealed['gaps'] = []
    for (const [i, { next, strip, walls }] of edges.entries()) {
      const from = loop[i]!
      const to = loop[next]!
      const solids = walls.flatMap(({ solid }) => (solid && opaque.includes(solid) ? solid : []))
      const glass = walls.flatMap(({ footprint, solid, curtain }) =>
        curtain || solid?.glazed ? footprint : [],
      )
      const body = solids.flatMap(({ shape }) => shape)
      for (const bare of bareStretches([from, to], body)) {
        if (bareStretches(bare, glass).length) return
        gaps.push({ from, to, at: { ...span, outline: bare } })
      }
      for (const { cuts } of solids)
        for (const { band, opening, bottom, top } of cuts)
          if (polygonsOverlap(band, strip))
            gaps.push({ from, to, opening, at: { outline: band, bottom, top } })
    }
    return gaps
  }
  let gaps: Sealed['gaps'] | undefined
  for (const loop of loops) gaps ??= gapsOf(loop)
  if (!gaps) return
  const floor = closedFloor(room, floors.solid, opaque, span.bottom)
  const ceiling = closedCeiling(room, ceilings, opaque, span)
  return {
    bottom: floor?.y ?? span.bottom,
    top: ceiling?.y ?? span.top,
    hasFloor: !!floor,
    hasCeiling: !!ceiling,
    gaps,
    evidence: [...opaque, ...(floor?.cover ?? []), ...(ceiling?.cover ?? [])],
  }
}

/** The mounted walls and plates of one storey, and the seal of a room among them. */
function readStorey(
  level: LevelNode,
  root: THREE.Object3D,
  nodes: Nodes,
  meta: LevelCullMetadata,
  toLevel: THREE.Matrix4,
) {
  const cache: StoreyCache = storeys.get(root) ?? {
    solids: new Map(),
    above: new Map(),
    walls: new Map(),
    rooms: new Map(),
  }
  storeys.set(root, cache)
  const authored = queryNodes<WallNode>(nodes, { type: 'wall', parentId: level.id }).filter(
    ({ start, end }) => start && end,
  )
  const miters = getCachedLevelMiters(level.id, authored)
  const floors = levelPlates(meta, level.id, cache.solids)
  const ceilings = [...floors.solid, ...platesAbove(level, nodes, meta, toLevel, cache.above)]
  const walls = authored.flatMap((wall): StoreyWall[] => {
    const points = getWallPlanFootprint(wall, miters).map(({ x, y }): Ring[number] => [x, y])
    if (points.length < 3) return []
    const ring = JSON.stringify(points)
    let known = cache.walls.get(wall.id)
    if (known?.ring !== ring) {
      const footprint = shapeOf(points)
      known = { ring, footprint, extent: planBounds(footprint) }
      cache.walls.set(wall.id, known)
    }
    const { footprint, extent } = known
    return [
      {
        footprint,
        extent,
        curtain: wall.wallType === 'curtain' && !wall.curveOffset,
        solid: wallSolid(wall, footprint, nodes, toLevel, cache.solids),
      },
    ]
  })
  const sealOf = ({ id, polygon }: ZoneNode) => {
    const reach = planBounds(shapeOf(polygon as Ring)).expandByScalar(EDGE_GUARD)
    const near = walls.filter(({ extent }) => extent.intersectsBox(reach))
    const inputs = [
      polygon,
      JSON.stringify(floors.missing),
      ...near.flatMap(({ footprint, solid, curtain }) => [footprint, solid, curtain]),
      ...ceilings,
    ]
    const known = cache.rooms.get(id)
    if (
      known?.inputs.length === inputs.length &&
      known.inputs.every((input, i) => input === inputs[i])
    )
      return known.sealed
    const sealed = sealRoom(polygon as Ring, near, floors, ceilings)
    cache.rooms.set(id, { inputs, sealed })
    return sealed
  }
  const bodies = (height: number): Body[] => [
    ...walls.flatMap(({ footprint, extent, solid }) =>
      footprint.map(({ outer }) => ({
        outline: outer as Ring,
        extent,
        bottom: solid?.bottom ?? 0,
        top: solid?.top ?? height,
      })),
    ),
    ...ceilings.flatMap(({ shape, bottom, top }) =>
      shape.map(({ outer }) => ({
        outline: outer as Ring,
        extent: planBounds(shape),
        bottom,
        top,
      })),
    ),
  ]
  return { sealOf, bodies }
}

const corner = new THREE.Vector3()

const toWorldBox = ({ min, max }: THREE.Box3): WorldBox => [
  min.x,
  min.y,
  min.z,
  max.x,
  max.y,
  max.z,
]

/**
 * The cells of one storey. A room whose perimeter is certified is reached through its openings
 * only; every other room is open. A face without a cover, such as an unroofed top or a hidden
 * ceiling cap, is an opening too: it lets in the rays that come from beyond it, so it shows an open
 * court to an eye above while an eye inside the storey needs no cap to be drawn.
 */
export function addStoreyCells(
  records: StructuralRecord[],
  proofs: Map<string, RoomProof[]>,
  level: LevelNode,
  root: THREE.Object3D,
  nodes: Nodes,
  meta: LevelCullMetadata,
) {
  const link = level.instanceOf ? resolveLinkedLevelPrototype(nodes, level) : null
  const source = link?.prototype.id ?? level.id
  const zones = meta.zones.get(source)
  if (!zones?.length || !root.visible) return
  const height = meta.heights.get(level.id)
  if (!height) return
  root.updateWorldMatrix(true, false)
  const frame = root.matrixWorld.clone()
  const toLevel = frame.clone().invert()
  const e = frame.elements
  const upright =
    [e[1], e[4], e[6], e[9]].every((n) => Math.abs(n) < 1e-9) &&
    [e[5], Math.hypot(e[0], e[2]), Math.hypot(e[8], e[10])].every((n) => Math.abs(n - 1) < 1e-6)
  const place = (shape: MultiPolygon, bottom: number, top: number, margin: number) => {
    const { min, max } = planBounds(shape)
    return new THREE.Box3(
      new THREE.Vector3(min.x, bottom, min.y),
      new THREE.Vector3(max.x, top, max.y),
    )
      .expandByScalar(margin)
      .applyMatrix4(frame)
  }
  // A linked storey is drawn by copies this level does not own, so nothing certifies it, and its
  // furniture is not a candidate here. Its physical bounds still seed the eye.
  const certifiable = !link && upright && useViewer.getState().wallMode === 'up'
  let storey: ReturnType<typeof readStorey> | undefined
  const evidence = new Set<() => boolean>()
  const list: RoomProof[] = []
  for (const zoneId of zones) {
    const zone = nodes[zoneId] as ZoneNode
    const id = link ? `${level.id}/${zoneId}` : zoneId
    const polygon = link
      ? zone.polygon.map(([x, z]) =>
          transformLinkedLevelPoint(x, z, link.rotationDeg, link.mirrorAxis),
        )
      : zone.polygon
    const room = shapeOf(polygon as Ring)
    const box = place(room, 0, height, 0)
    if (box.isEmpty()) continue
    const cell: PortalCell = {
      kind: 'cell',
      id,
      complete: true,
      open: true,
      bounds: toWorldBox(box),
    }
    records.push(cell)
    if (
      !certifiable ||
      zone.enclosureStatus !== 'enclosed' ||
      isOpenOrOutdoorZone(zone) ||
      zone.holes?.length ||
      zone.boundarySeparatorIds?.length ||
      zone.floor?.support === 'open'
    )
      continue
    storey ??= readStorey(level, root, nodes, meta, toLevel)
    const sealed = storey.sealOf(zone)
    if (!sealed) continue
    const { bottom, top } = sealed
    box.copy(place(room, bottom, top, 0))
    cell.bounds = toWorldBox(box)
    cell.open = false
    const size = box.getSize(new THREE.Vector3())
    const loose = size.x * size.z - area(room) > 1e-3
    if (loose) cell.loose = true
    const connect = (
      portal: Pick<Aperture, 'kind' | 'openings'>,
      bounds: THREE.Box3,
      outward: Aperture['outward'],
    ) => {
      const shared = { ...portal, bounds: toWorldBox(bounds), directed: true }
      records.push(
        { ...shared, from: EXTERIOR, to: id, outward },
        { ...shared, from: id, to: EXTERIOR },
      )
    }
    const [ox, oz] = polygon[0]!
    const turn = Math.sign(
      polygon.reduce((sum, [ax, az], i) => {
        const [bx, bz] = polygon[(i + 1) % polygon.length]!
        return sum + (ax - ox) * (bz - oz) - (bx - ox) * (az - oz)
      }, 0) * frame.determinant(),
    )
    const a = new THREE.Vector3()
    const b = new THREE.Vector3()
    for (const { from, to, at, opening } of sealed.gaps) {
      a.set(from[0], 0, from[1]).applyMatrix4(frame)
      b.set(to[0], 0, to[1]).applyMatrix4(frame)
      const length = turn * Math.hypot(b.x - a.x, b.z - a.z)
      const x = (b.z - a.z) / length
      const z = (a.x - b.x) / length
      connect(
        opening ? openingPortal(opening) : { kind: 'opening' },
        place(shapeOf(at.outline), at.bottom, at.top, CUT_MARGIN),
        [x, 0, z, x * a.x + z * a.z],
      )
    }
    if (!sealed.hasCeiling)
      connect({ kind: 'opening' }, place(room, top, top, CUT_MARGIN), [0, 1, 0, e[13] + top])
    if (!sealed.hasFloor)
      connect({ kind: 'opening' }, place(room, bottom, bottom, CUT_MARGIN), [
        0,
        -1,
        0,
        -e[13] - bottom,
      ])
    for (const { valid } of sealed.evidence) evidence.add(valid)
    list.push({
      id,
      box,
      valid: () => true,
      ...(loose && { holds: (bounds: THREE.Box3) => roomHolds(polygon as Ring, toLevel, bounds) }),
    })
  }
  if (!list.length) return
  // Rooms share their walls and slabs, so one check a frame answers for the storey.
  list[0]!.valid = () => {
    root.updateWorldMatrix(true, false)
    if (!root.visible || !frame.equals(root.matrixWorld)) return false
    if (useViewer.getState().wallMode !== 'up') return false
    for (const valid of evidence) if (!valid()) return false
    return true
  }
  const bodies = storey!.bodies(height)
  list[0]!.reaches = (points) => {
    const at = new THREE.Box3()
    for (const point of points) at.expandByPoint(corner.copy(point).applyMatrix4(toLevel))
    at.expandByScalar(EDGE_GUARD)
    const { min, max } = at
    const plan = new THREE.Box2(new THREE.Vector2(min.x, min.z), new THREE.Vector2(max.x, max.z))
    const ring: Ring = [
      [min.x, min.z],
      [max.x, min.z],
      [max.x, max.z],
      [min.x, max.z],
    ]
    return bodies.some(
      ({ outline, extent, bottom, top }) =>
        bottom <= max.y &&
        top >= min.y &&
        extent.intersectsBox(plan) &&
        polygonsOverlap(outline, ring),
    )
  }
  proofs.set(level.id, list)
}

/**
 * The rooms of every storey whose walls or plates the near plane reaches into. From in there the
 * eye looks out through back faces, which are not drawn, along the whole of the body it is in.
 */
export function roomsBehindNearPlane(
  storeys: Iterable<readonly RoomProof[]>,
  camera: THREE.Camera,
): string[] {
  const { near, isPerspectiveCamera } = camera as THREE.PerspectiveCamera
  if (!isPerspectiveCamera) return []
  const m = camera.projectionMatrix.elements
  const points = [new THREE.Vector3()]
  for (const u of [-1, 1])
    for (const v of [-1, 1])
      points.push(
        new THREE.Vector3((near * (u + m[8]!)) / m[0]!, (near * (v + m[9]!)) / m[5]!, -near),
      )
  for (const point of points) point.applyMatrix4(camera.matrixWorld)
  return [...storeys].flatMap((rooms) =>
    rooms[0]?.reaches?.(points) ? rooms.map(({ id }) => id) : [],
  )
}

/** Whether a world box lies in the room itself, and not only in the box around it. */
export function roomHolds(polygon: Ring, toLevel: THREE.Matrix4, { min, max }: THREE.Box3) {
  const ring = [
    [min.x - EDGE_GUARD, min.z - EDGE_GUARD],
    [min.x - EDGE_GUARD, max.z + EDGE_GUARD],
    [max.x + EDGE_GUARD, max.z + EDGE_GUARD],
    [max.x + EDGE_GUARD, min.z - EDGE_GUARD],
  ].map(([x, z]): Ring[number] => {
    corner.set(x!, 0, z!).applyMatrix4(toLevel)
    return [corner.x, corner.z]
  })
  return (
    ring.every((point) => pointInPolygon2D(point, polygon)) && !polygonsIntersect(ring, polygon)
  )
}
