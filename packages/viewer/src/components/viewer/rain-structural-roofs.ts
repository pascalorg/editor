import {
  type AnyNode,
  type AnyNodeId,
  buildRoofSegmentCoveringTriangles,
  getLevelElevations,
  type RoofNode,
  type RoofSegmentNode,
  roofSegmentFrame,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Box3, Matrix4, Vector3 } from 'three'
import {
  CELLS_PER_METRE,
  drawRainShelter,
  ItemRoofs,
  NO_ROOF,
  type RoofPatch,
  trianglesPatch,
} from '../../lib/daylight/rain-shelter'
import { daylightRooms } from '../../lib/daylight/rooms'

type Point2 = readonly [number, number]
type NodesMap = Record<string, AnyNode | undefined>

/** What has an outline. The segments of a roof have a shape instead: `collectSegmentRainRoofs`. */
const STRUCTURAL_SHELTER_TYPES = new Set(['slab', 'ceiling', 'procedural:roof-plane'])

const SCANLINE_SLICES = 8
const INSET_M = 0.15
const MIN_BOX_SPAN_M = 1.2
const cache = new WeakMap<object, Box3[]>()

function toPoint2(raw: unknown): Point2 | null {
  if (Array.isArray(raw) && raw.length >= 2) {
    const x = Number(raw[0])
    const z = Number(raw[1])
    if (Number.isFinite(x) && Number.isFinite(z)) return [x, z]
    return null
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { x?: unknown; y?: unknown; z?: unknown }
    const x = Number(obj.x)
    const z = Number(obj.z ?? obj.y)
    if (Number.isFinite(x) && Number.isFinite(z)) return [x, z]
  }
  return null
}

function readRing(raw: unknown): Point2[] {
  if (!Array.isArray(raw)) return []
  const ring: Point2[] = []
  for (const pt of raw) {
    const parsed = toPoint2(pt)
    if (parsed) ring.push(parsed)
  }
  return ring.length >= 3 ? ring : []
}

function ringArea(ring: readonly Point2[]): number {
  let area = 0
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += ring[j]![0] * ring[i]![1] - ring[i]![0] * ring[j]![1]
  }
  return Math.abs(area) * 0.5
}

function ringXIntervalsAtZ(ring: readonly Point2[], z: number): [number, number][] {
  const xs: number[] = []
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x0, z0] = ring[j]!
    const [x1, z1] = ring[i]!
    if ((z0 <= z && z1 > z) || (z1 <= z && z0 > z)) {
      const t = (z - z0) / (z1 - z0)
      xs.push(x0 + t * (x1 - x0))
    }
  }
  xs.sort((a, b) => a - b)
  const intervals: [number, number][] = []
  for (let i = 0; i + 1 < xs.length; i += 2) {
    if (xs[i + 1]! > xs[i]!) intervals.push([xs[i]!, xs[i + 1]!])
  }
  return intervals
}

function subtractIntervals(
  base: readonly [number, number][],
  cuts: readonly [number, number][],
): [number, number][] {
  let current = base.map(([a, b]): [number, number] => [a, b])
  for (const [c0, c1] of cuts) {
    const next: [number, number][] = []
    for (const [a, b] of current) {
      if (c1 <= a || c0 >= b) next.push([a, b])
      else {
        if (c0 > a) next.push([a, c0])
        if (c1 < b) next.push([c1, b])
      }
    }
    current = next
  }
  return current
}

function intersectIntervals(
  aList: readonly [number, number][],
  bList: readonly [number, number][],
): [number, number][] {
  const out: [number, number][] = []
  for (const [a0, a1] of aList) {
    for (const [b0, b1] of bList) {
      const lo = Math.max(a0, b0)
      const hi = Math.min(a1, b1)
      if (hi > lo) out.push([lo, hi])
    }
  }
  return out
}

function transformRingToWorld(
  ring: readonly Point2[],
  building: { posX: number; posZ: number; cos: number; sin: number },
): Point2[] {
  return ring.map(([lx, lz]) => [
    building.posX + lx * building.cos + lz * building.sin,
    building.posZ - lx * building.sin + lz * building.cos,
  ])
}

/** Decompose a world-space XZ polygon (minus holes) into conservative inscribed shelter boxes. */
export function decomposePolygonToShelterBoxes(
  outer: readonly Point2[],
  holes: readonly (readonly Point2[])[],
  yMin: number,
  yMax: number,
): Box3[] {
  if (outer.length < 3 || !Number.isFinite(yMin) || !Number.isFinite(yMax)) return []
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const [x, z] of outer) {
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  const spanX = maxX - minX
  const spanZ = maxZ - minZ
  if (spanX < MIN_BOX_SPAN_M || spanZ < MIN_BOX_SPAN_M) return []

  // Fast path: nearly axis-aligned rectangle with no holes.
  if (holes.length === 0) {
    const fill = ringArea(outer) / (spanX * spanZ)
    if (fill >= 0.88) {
      return [new Box3(new Vector3(minX, yMin, minZ), new Vector3(maxX, yMax, maxZ))]
    }
  }

  // Conservative horizontal strip decomposition strictly inside `outer \ holes`.
  const boxes: Box3[] = []
  const stepZ = spanZ / SCANLINE_SLICES
  for (let s = 0; s < SCANLINE_SLICES; s++) {
    const z0 = minZ + s * stepZ
    const z1 = minZ + (s + 1) * stepZ
    const zLo = z0 + stepZ * 0.15
    const zMid = (z0 + z1) * 0.5
    const zHi = z1 - stepZ * 0.15
    const sample = (z: number) => {
      let spans = ringXIntervalsAtZ(outer, z)
      for (const hole of holes) {
        if (!spans.length) break
        spans = subtractIntervals(spans, ringXIntervalsAtZ(hole, z))
      }
      return spans
    }
    const safe = intersectIntervals(intersectIntervals(sample(zLo), sample(zMid)), sample(zHi))
    for (const [x0, x1] of safe) {
      const ix0 = x0 + INSET_M
      const ix1 = x1 - INSET_M
      if (ix1 - ix0 < MIN_BOX_SPAN_M) continue
      boxes.push(new Box3(new Vector3(ix0, yMin, z0), new Vector3(ix1, yMax, z1)))
    }
  }
  return boxes
}

function findAncestorLevelId(node: AnyNode, nodes: NodesMap): AnyNodeId | null {
  let cursor: AnyNode | undefined = node
  let guard = 0
  while (cursor && guard++ < 8) {
    if (cursor.type === 'level') return cursor.id
    cursor = cursor.parentId ? nodes[cursor.parentId] : undefined
  }
  return null
}

/** Where a level stands in the world: its building's place and turn, and the height of its floor. */
function levelPlace(buildingId: string, baseY: number, nodes: NodesMap) {
  const building = nodes[buildingId] as
    | { position?: [number, number, number]; rotation?: [number, number, number] | number }
    | undefined
  const [posX = 0, posY = 0, posZ = 0] = building?.position ?? []
  const turn = building?.rotation
  const rotation = (Array.isArray(turn) ? turn[1] : turn) ?? 0
  return {
    posX,
    posZ,
    rotation,
    cos: Math.cos(rotation),
    sin: Math.sin(rotation),
    baseY: posY + baseY,
  }
}

const segmentCache = new WeakMap<object, RoofPatch[]>()

/**
 * The roof segments of the document as they are built, slopes, overhangs, trims and all: their
 * models come frames later, and are not there to be looked at in the first of them.
 */
export function collectSegmentRainRoofs(nodes: NodesMap): readonly RoofPatch[] {
  const hit = segmentCache.get(nodes)
  if (hit) return hit
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const patches: RoofPatch[] = []
  for (const node of Object.values(nodes)) {
    if (node?.type !== 'roof-segment' || node.visible === false) continue
    const segment = node as RoofSegmentNode
    const roof = segment.parentId ? (nodes[segment.parentId] as RoofNode | undefined) : undefined
    if (roof?.type !== 'roof' || roof.visible === false) continue
    const levelId = findAncestorLevelId(roof, nodes)
    const level = levelId ? elevations.get(levelId) : undefined
    if (!level?.buildingId) continue
    const { posX, posZ, rotation, baseY } = levelPlace(level.buildingId, level.baseY, nodes)
    const world = new Matrix4().makeRotationY(rotation).setPosition(posX, baseY, posZ)
    const { localToLevel } = roofSegmentFrame(roof, segment)
    const points = buildRoofSegmentCoveringTriangles(
      roof,
      segment,
      nodes as Record<string, AnyNode>,
    ).flatMap(({ vertices }) => vertices.map(localToLevel))
    const patch = trianglesPatch(
      {
        count: points.length,
        getX: (i) => points[i]![0],
        getY: (i) => points[i]![1],
        getZ: (i) => points[i]![2],
      },
      null,
      world,
    )
    if (patch) patches.push(patch)
  }
  segmentCache.set(nodes, patches)
  return patches
}

/**
 * Collect conservative world-space shelter boxes from structural building roofs, ceilings, and
 * floor slabs so interiors (including 180 m tall atriums) stay dry from frame 1 even before
 * `daylightRooms` finishes publishing its probe grid.
 */
export function collectStructuralRainRoofs(nodes: NodesMap): readonly Box3[] {
  const hit = cache.get(nodes)
  if (hit) return hit

  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const minBaseYByBuilding = new Map<string, number>()
  for (const info of elevations.values()) {
    if (!info.buildingId) continue
    const prev = minBaseYByBuilding.get(info.buildingId)
    if (prev === undefined || info.baseY < prev) minBaseYByBuilding.set(info.buildingId, info.baseY)
  }
  const boxes: Box3[] = []

  for (const node of Object.values(nodes)) {
    if (!node || !STRUCTURAL_SHELTER_TYPES.has(node.type)) continue
    if ('visible' in node && node.visible === false) continue

    const raw = node as unknown as {
      polygon?: unknown
      holes?: unknown
      elevation?: number
      thickness?: number
      height?: number
      parentId?: string | null
    }
    const outerLocal = readRing(raw.polygon)
    if (!outerLocal.length) continue

    const levelId = findAncestorLevelId(node, nodes)
    if (!levelId) continue
    const levelInfo = elevations.get(levelId)
    if (!levelInfo?.buildingId) continue
    // Ground-most floor/road slabs have nothing indoor underneath them and must never block
    // splashes landing on outdoor causeways, terraces, or driveways.
    if (
      node.type === 'slab' &&
      levelInfo.baseY <= (minBaseYByBuilding.get(levelInfo.buildingId) ?? 0) + 1e-3
    ) {
      continue
    }
    const transform = levelPlace(levelInfo.buildingId, levelInfo.baseY, nodes)
    const levelNode = nodes[levelId] as { height?: number } | undefined
    const levelBaseY = transform.baseY
    const offsetY =
      node.type === 'ceiling'
        ? (levelNode?.height ?? 3.0) - 0.15
        : typeof raw.elevation === 'number' && Number.isFinite(raw.elevation)
          ? raw.elevation
          : 0
    const thickness =
      typeof raw.thickness === 'number' && Number.isFinite(raw.thickness) && raw.thickness > 0
        ? raw.thickness
        : 0.3
    // Keep a slab's shelter top slightly below its walkable upper face so outdoor roof terraces
    // and balconies still receive rain splashes on top while rooms underneath stay dry.
    const yMin =
      node.type === 'slab' ? levelBaseY + offsetY - thickness : levelBaseY + offsetY - 0.1
    const yMax =
      node.type === 'slab' ? levelBaseY + offsetY - 0.04 : levelBaseY + offsetY + thickness

    const holesLocal = Array.isArray(raw.holes)
      ? raw.holes.map(readRing).filter((r) => r.length >= 3)
      : []
    const outerWorld = transformRingToWorld(outerLocal, transform)
    const holesWorld = holesLocal.map((h) => transformRingToWorld(h, transform))

    boxes.push(...decomposePolygonToShelterBoxes(outerWorld, holesWorld, yMin, yMax))
  }

  cache.set(nodes, boxes)
  return boxes
}

type Room = Pick<(typeof daylightRooms.rooms)[number], 'enclosed' | 'ceilingY'> & {
  zone: { polygon: readonly Point2[]; holes?: readonly (readonly Point2[])[] }
}
/** How far a room reaches into its walls: the map is smooth over half a metre. */
const WALL_M = 0.3

/** An enclosed room as a roof at its ceiling, whatever covers it. Null where the sky is open. */
export function roomRoof({ enclosed, ceilingY, zone }: Room): RoofPatch | null {
  const [xs, zs] = [0, 1].map((i) => zone.polygon.map((corner) => corner[i]!))
  if (!enclosed || !xs?.length || !zs) return null
  const cell = (at: number) => Math.floor(at * CELLS_PER_METRE)
  const [x, z] = [cell(Math.min(...xs) - WALL_M), cell(Math.min(...zs) - WALL_M)]
  const width = cell(Math.max(...xs) + WALL_M) - x + 1
  const depth = cell(Math.max(...zs) + WALL_M) - z + 1
  const heights = new Float32Array(width * depth).fill(NO_ROOF)
  for (let row = 0; row < depth; row++)
    for (const wall of [-WALL_M, 0, WALL_M]) {
      const at = (z + row + 0.5) / CELLS_PER_METRE + wall
      let spans = ringXIntervalsAtZ(zone.polygon, at)
      for (const hole of zone.holes ?? [])
        spans = subtractIntervals(spans, ringXIntervalsAtZ(hole, at))
      for (const [from, to] of spans) {
        const first = Math.ceil((from - WALL_M) * CELLS_PER_METRE - 0.5) - x
        const last = Math.floor((to + WALL_M) * CELLS_PER_METRE - 0.5) - x
        heights.fill(ceilingY, row * width + Math.max(0, first), row * width + last + 1)
      }
    }
  return { x, z, width, depth, heights }
}

/** What has no outline in the document, and may be a roof: its triangles tell. */
const MODELLED = new Set(['item', 'procedural-item', 'block', 'roof', 'roof-segment', 'stair'])
/** Milliseconds a frame to look at items for. All of them are, over and over: models come late. */
const LOOK_MS = 1.5
/** Items looked at in one frame once each of them has had its turn. */
const LOOK_AGAIN = 4
const roofsOf = new Map<string, ItemRoofs>()
let itemsOf: object | null = null
let items: string[] = []
let turn = 0
let roomsOf: { source: object; count: number } | null = null
let rooms: RoofPatch[] = []

let segments: readonly RoofPatch[] = []

function* patches() {
  yield* rooms
  yield* segments
  for (const roofs of roofsOf.values()) yield* roofs.patches
}

/** Keeps the roofs around `eye` over the rain. Once per frame. */
export function placeRainRoofs(eye: Vector3) {
  const { nodes } = useScene.getState()
  let same = nodes === itemsOf
  if (!same) {
    itemsOf = nodes
    turn = 0
    segments = collectSegmentRainRoofs(nodes)
    items = Object.values(nodes).flatMap(({ id, type }) => (MODELLED.has(type) ? [id] : []))
    const live = new Set(items)
    for (const id of roofsOf.keys()) if (!live.has(id)) roofsOf.delete(id)
  }
  const source = daylightRooms.rooms
  if (roomsOf?.source !== source || roomsOf.count !== source.length) {
    roomsOf = { source, count: source.length }
    rooms = source.flatMap((room) => roomRoof(room) ?? [])
    same = false
  }
  const [start, all] = [performance.now(), turn >= items.length]
  for (let i = 0; i < Math.min(all ? LOOK_AGAIN : Infinity, items.length); i++) {
    if (i && performance.now() - start > LOOK_MS) break
    const id = items[turn++ % items.length]!
    if (!roofsOf.has(id)) roofsOf.set(id, new ItemRoofs())
    if (roofsOf.get(id)!.update(sceneRegistry.nodes.get(id as AnyNodeId))) same = false
  }
  drawRainShelter(eye, same, collectStructuralRainRoofs(nodes), patches)
}
