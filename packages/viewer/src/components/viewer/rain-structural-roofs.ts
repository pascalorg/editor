import {
  type AnyNode,
  type AnyNodeId,
  buildRoofSegmentCoveringTriangles,
  getLevelElevations,
  getRegistryVersion,
  isNativeRoof,
  isNativeRoofSegment,
  roofFaceOf,
  roofSegmentFrame,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import { Box3, Matrix4, ShapeUtils, Vector2, Vector3 } from 'three'
import {
  CELLS_PER_METRE,
  drawRainShelter,
  ItemRoofs,
  NO_ROOF,
  type RoofPatch,
  trianglesPatch,
} from '../../lib/daylight/rain-shelter'
import { daylightRooms } from '../../lib/daylight/rooms'
import { viewerContribution } from '../../lib/viewer-contribution'

type Point2 = readonly [number, number]
type NodesMap = Record<string, AnyNode | undefined>

const SCANLINE_SLICES = 8
const INSET_M = 0.15
const MIN_BOX_SPAN_M = 1.2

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

/** The surface of a face of a roof (`capabilities.roofs`), in the frame of its roof. */
function faceTriangles(face: AnyNode): Vector3[] {
  const roofs = roofFaceOf(face)
  const corners = roofs
    ?.outline(face)
    .map(([x, z]) => new Vector3(x, roofs.heightAt(face, x, z), z))
  if (!corners || corners.length < 3 || corners.some((at) => !Number.isFinite(at.lengthSq())))
    return []
  const plan = corners.map(({ x, z }) => new Vector2(x, z))
  return ShapeUtils.triangulateShape(plan, []).flatMap((ids) => ids.map((i) => corners[i]!))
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

/**
 * The roof segments of the document as they are built, slopes, overhangs, trims and all, and the
 * faces that other kinds give a roof: their models come frames later, and are not there to be looked
 * at in the first of them.
 */
export function collectSegmentRainRoofs(nodes: NodesMap): readonly RoofPatch[] {
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const patches: RoofPatch[] = []
  for (const node of Object.values(nodes)) {
    if (!node || node.visible === false) continue
    const holder = node.parentId ? nodes[node.parentId] : undefined
    const roof = holder && isNativeRoof(holder) ? holder : undefined
    if (roof?.visible === false) continue
    let points: (readonly [number, number, number])[]
    if (roof && isNativeRoofSegment(node)) {
      const { localToLevel } = roofSegmentFrame(roof, node)
      points = buildRoofSegmentCoveringTriangles(
        roof,
        node,
        nodes as Record<string, AnyNode>,
      ).flatMap(({ vertices }) => vertices.map(localToLevel))
    } else {
      const inRoof = new Matrix4().makeRotationY(roof?.rotation ?? 0)
      inRoof.setPosition(...(roof?.position ?? [0, 0, 0]))
      points = faceTriangles(node).map((at) => at.clone().applyMatrix4(inRoof).toArray())
    }
    if (!points.length) continue
    const levelId = findAncestorLevelId(node, nodes)
    const level = levelId ? elevations.get(levelId) : undefined
    if (!level?.buildingId) continue
    const { posX, posZ, rotation, baseY } = levelPlace(level.buildingId, level.baseY, nodes)
    const world = new Matrix4().makeRotationY(rotation).setPosition(posX, baseY, posZ)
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
  return patches
}

/**
 * Collect conservative world-space shelter boxes from what kinds say keeps the rain off (the
 * `rainShelter` of a ceiling or a floor slab) so interiors (including 180 m tall atriums) stay dry from frame 1 even before
 * `daylightRooms` finishes publishing its probe grid.
 */
export function collectStructuralRainRoofs(nodes: NodesMap): readonly Box3[] {
  const elevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)
  const minBaseYByBuilding = new Map<string, number>()
  for (const info of elevations.values()) {
    if (!info.buildingId) continue
    const prev = minBaseYByBuilding.get(info.buildingId)
    if (prev === undefined || info.baseY < prev) minBaseYByBuilding.set(info.buildingId, info.baseY)
  }
  const boxes: Box3[] = []

  for (const node of Object.values(nodes)) {
    if (!node || ('visible' in node && node.visible === false)) continue
    const shelter = viewerContribution(node)?.rainShelter
    const plate = typeof shelter === 'function' ? shelter(node, nodes) : null
    const outer = readRing(plate?.outline)
    if (!plate || !outer.length) continue

    const levelId = findAncestorLevelId(node, nodes)
    const level = levelId ? elevations.get(levelId) : undefined
    if (!level?.buildingId) continue
    // Ground-most floor/road slabs have nothing indoor underneath them and must never block
    // splashes landing on outdoor causeways, terraces, or driveways.
    const lowest = minBaseYByBuilding.get(level.buildingId) ?? 0
    if (plate.floor && level.baseY <= lowest + 1e-3) continue
    const place = levelPlace(level.buildingId, level.baseY, nodes)
    const holes = (plate.holes ?? []).map(readRing).filter((ring) => ring.length)
    boxes.push(
      ...decomposePolygonToShelterBoxes(
        transformRingToWorld(outer, place),
        holes.map((hole) => transformRingToWorld(hole, place)),
        place.baseY + plate.low,
        place.baseY + plate.high,
      ),
    )
  }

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

/** Milliseconds a frame to look at models for. All of them are, over and over: they come late. */
const LOOK_MS = 1.5
/** Models looked at in one frame once each of them has had its turn. */
const LOOK_AGAIN = 4

/** The roofs of the scene that the rain falls on. A mounted rain owns one, and takes it with it. */
export class RainRoofs {
  /** What has no outline in the document, and may be a roof: its triangles tell. */
  private readonly modelled = new Map<string, ItemRoofs>()
  private ids: string[] = []
  private nodes: object | null = null
  private kinds = -1
  private turn = 0
  private source: object | null = null
  private count = 0
  private rooms: RoofPatch[] = []
  private segments: readonly RoofPatch[] = []
  private plates: readonly Box3[] = []

  private *patches() {
    yield* this.rooms
    yield* this.segments
    for (const roofs of this.modelled.values()) yield* roofs.patches
  }

  /** Keeps the roofs around `eye` over the rain. Once per frame. */
  place(eye: Vector3) {
    const { nodes } = useScene.getState()
    // A plugin registers its kinds late, and only they tell what is a roof.
    const kinds = getRegistryVersion()
    let same = nodes === this.nodes && kinds === this.kinds
    if (!same) {
      this.nodes = nodes
      this.kinds = kinds
      this.turn = 0
      this.segments = collectSegmentRainRoofs(nodes)
      this.plates = collectStructuralRainRoofs(nodes)
      this.ids = Object.values(nodes).flatMap((node) =>
        viewerContribution(node)?.rainShelter === 'model' ? [node.id] : [],
      )
      const live = new Set(this.ids)
      for (const id of this.modelled.keys()) if (!live.has(id)) this.modelled.delete(id)
    }
    const source = daylightRooms.rooms
    if (this.source !== source || this.count !== source.length) {
      this.source = source
      this.count = source.length
      this.rooms = source.flatMap((room) => roomRoof(room) ?? [])
      same = false
    }
    const { ids, modelled } = this
    const [start, all] = [performance.now(), this.turn >= ids.length]
    for (let i = 0; i < Math.min(all ? LOOK_AGAIN : Infinity, ids.length); i++) {
      if (i && performance.now() - start > LOOK_MS) break
      const id = ids[this.turn++ % ids.length]!
      if (!modelled.has(id)) modelled.set(id, new ItemRoofs())
      if (modelled.get(id)!.update(sceneRegistry.nodes.get(id as AnyNodeId))) same = false
    }
    drawRainShelter(eye, same, this.plates, () => this.patches())
  }
}
