import {
  Box3,
  type Intersection,
  MathUtils,
  type Mesh,
  type Object3D,
  type Raycaster,
  Vector2,
  Vector3,
} from 'three'
import { pointInPolygon } from './polygon'
import type { MapLevel } from './room-map'
import { type CachedMeshBox, intersectSnapshot, MeshGrid } from './room-ray-grid'
import type { Room, RoomSceneInput, RoomZone } from './rooms'
import { LEVEL_BIAS } from './storey-blends'
import { COVER_START } from './vertical-daylight'

type Cover = RoomSceneInput['covers'][number] & { signature: string }
/** What a column of a room met on its way up: the first underside, whose it is, and the last top. */
export type CoverExtent = { ceilingY: number; ceiling: Mesh; top: Intersection }

/** The ceilings, slabs and roofs of one build, and what lies over a point of a room. */
export class RoomCovers {
  readonly grid = new MeshGrid()
  private readonly surfaces = new Map<Object3D, Cover>()

  constructor(private readonly levels: readonly MapLevel[]) {}

  /** Returns the boxes of the covers that are not as the previous build saw them. */
  *build(
    covers: RoomSceneInput['covers'],
    previous: ReadonlyMap<number, CachedMeshBox> | undefined,
    next: Map<number, CachedMeshBox>,
  ): Generator<void, Box3[]> {
    for (const cover of covers) {
      const { kind, levelIndex, holes } = cover
      const building = levelIndex === undefined ? undefined : this.levels[levelIndex]?.building
      const signature = `${kind}|${levelIndex}|${building}|${JSON.stringify(holes)}`
      const surface = { ...cover, signature }
      cover.object.traverse((o) => this.surfaces.set(o, surface))
      yield
    }
    return yield* this.grid.build(
      covers.map((c) => c.object),
      previous,
      next,
      (o) => this.surfaces.get(o)?.signature ?? '',
    )
  }

  /** The cover a mesh of it belongs to. */
  of(mesh: Object3D) {
    return this.surfaces.get(mesh)!
  }

  /** Whether a cover over x, z belongs to this level's building and is not cut away there. */
  private lies(mesh: Mesh, level: number, x: number, z: number) {
    const { levelIndex, holes } = this.of(mesh)
    return (
      (levelIndex === undefined ||
        this.levels[levelIndex]?.building === this.levels[level]!.building) &&
      !holes?.some((ring) => pointInPolygon(x, z, ring))
    )
  }

  /** The covers a column at x, z may meet above `from`. */
  over(level: number, x: number, z: number, from: number) {
    return this.grid.near(x, z, x, z, from).filter((mesh) => this.lies(mesh, level, x, z))
  }

  /**
   * How high a room is under what covers it. Under a vault or a cove the samples differ: the room
   * reaches the crown, not their median.
   */
  ceilingY(covered: readonly CoverExtent[], median: CoverExtent): number {
    const cover = this.of(median.ceiling)
    if (cover.kind !== 'ceiling') return median.ceilingY
    const under = covered.filter(({ ceiling }) => this.of(ceiling) === cover)
    if (!under.some((hit) => Math.abs(hit.ceilingY - median.ceilingY) > 0.02))
      return median.ceilingY
    return Math.max(...under.map(({ ceiling }) => this.grid.boundsOf(ceiling).max.y))
  }

  /**
   * Where a room ends at its highest: what stands over its plan above that is outside. `covered`
   * goes from low to high. A column that goes on past a gap in the ceiling, to a roof or the next
   * storey, tells nothing of that, unless a quarter of the room is so. A slope goes on past the
   * outermost samples, half as far again as from the median to them at most.
   */
  crownY(covered: readonly CoverExtent[], median: CoverExtent, ceilingY: number): number {
    const { kind, levelIndex } = this.of(median.ceiling)
    const alike = covered.filter(({ ceiling }) => {
      const cover = this.of(ceiling)
      return cover.kind === kind && cover.levelIndex === levelIndex
    })
    const highest = (alike.length > covered.length * 0.75 ? alike : covered).at(-1)!
    const rise = highest.ceilingY - median.ceilingY
    if (rise <= 0.02) return ceilingY
    const end = Math.min(highest.ceilingY + rise / 2, this.grid.boundsOf(highest.ceiling).max.y)
    return Math.max(ceilingY, end)
  }

  /** The covers over a room up to a height, column by column (see `daylightLinks`). */
  overRoom(
    room: { bounds: Box3; centroid: Vector3; levelIndex: number },
    to: number,
    raycaster: Raycaster,
  ) {
    const { min, max } = room.bounds
    const hits: Intersection[] = []
    const meshes = this.grid.near(min.x, min.z, max.x, max.z, room.centroid.y + COVER_START, to)
    return meshes.map((mesh) => {
      const { holes } = this.of(mesh)
      const box = this.grid.boundsOf(mesh)
      return {
        revision: [mesh.userData.roomRevision ?? mesh.uuid, holes],
        pierced: !!holes?.length,
        crosses: (x: number, z: number, from: number, to: number) => {
          if (x < box.min.x || x > box.max.x || z < box.min.z || z > box.max.z) return false
          if (box.max.y < from || box.min.y > to || !this.lies(mesh, room.levelIndex, x, z))
            return false
          raycaster.ray.origin.set(x, from, z)
          raycaster.ray.direction.set(0, 1, 0)
          raycaster.far = Math.min(to, box.max.y + 0.01) - from
          hits.length = 0
          intersectSnapshot(mesh, raycaster, hits)
          return hits.length > 0
        },
      }
    })
  }
}

/**
 * Up to where a surface over the plan of a room is one of the room, and up to where one that faces
 * up is. Through a void (`passed`: the floor of the storey above), the edge of the slab still is.
 * Where the room goes on past the floor above it (`next`), nothing that close under its ceiling
 * faces up but the roof over its low side.
 */
export function roomEnds({ enclosed, crownY }: Room, next = Infinity, passed = -Infinity) {
  if (!enclosed) return [1e9, 1e9] as const
  const end = Math.max(crownY, passed + LEVEL_BIAS) + 0.02
  return [end, crownY > next + LEVEL_BIAS ? Math.max(next, crownY - 0.6) : end] as const
}

/** A bounded, stratified vote in plan. Refine only thin or heavily cut polygons. */
export function coverSamples(zone: RoomZone, interior: Vector2) {
  const box = new Box3()
  const p = new Vector3()
  for (const [x, z] of zone.polygon) box.expandByPoint(p.set(x, 0, z))
  const inside = (x: number, z: number) =>
    pointInPolygon(x, z, zone.polygon) && !zone.holes?.some((hole) => pointInPolygon(x, z, hole))
  const points: Vector2[] = []
  for (const n of [3, 6, 12]) {
    points.length = 0
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) {
        const x = MathUtils.lerp(box.min.x, box.max.x, (i + 0.5) / n)
        const z = MathUtils.lerp(box.min.z, box.max.z, (j + 0.5) / n)
        if (inside(x, z)) points.push(new Vector2(x, z))
      }
    if (points.length >= 4) break
  }
  if (points.length === 0 && inside(interior.x, interior.y)) points.push(interior)
  return points
}
