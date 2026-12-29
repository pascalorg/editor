import {
  type AnyNode,
  estimatePlanting,
  type GroundRead,
  HEDGE_EMBED,
  type HedgeFootRun,
  type HedgeNode,
  hedgeLateral,
  hedgeLine,
  hedgeNormal,
  isImmutableNodeRecord,
  PLANTING_MAX_TRIANGLES,
  PlantingNode,
  planHedge,
  plantingAreaOutline,
  plantingGroundGeometry,
  plantingOrganicOutline,
  queryNodes,
  resolvePlantingAccept,
  resolveSiteGround,
  resolveTreeParameters,
  scatterPlanting,
  TREE_HABITS,
  type TreeNode,
} from '@pascal-app/core'
import { Box3, BufferAttribute, BufferGeometry, Vector3 } from 'three'

/**
 * What stands on the Site and stops a walker: tree trunks, hedges and planting beds.
 *
 * Their nodes are category `site` and their drawn meshes are leaves, drawn in shared batches for
 * trees, so the generic sweep neither sees them nor should copy them. The solids here are read
 * from the nodes and the shared ground, a few faces each, whatever the renderer has mounted.
 * Everything is in the Site's frame; the caller applies the Site's matrix.
 */

type Nodes = Readonly<Record<string, AnyNode>>
type Point = [x: number, y: number, z: number]

export type SiteObstacle = {
  node: AnyNode
  bounds: Box3
  /** An open sheet to walk on (a bed's soil), not a solid to be kept out of. */
  surface: boolean
  extract: () => Generator<true, BufferGeometry | null>
}

/** Trunks collide up to here: over a jumping walker's head, under the crown of a grown tree. */
const TRUNK_HEIGHT = 3
const MIN_TRUNK_RADIUS = 0.12
/**
 * The walker's capsule floats 0.5 m over the ground on a 0.25 m radius, so it steps onto anything
 * lower than their sum. A knee-high shrub gets a solid of this height: it stops the walker
 * instead of lifting them over the bed.
 */
const BLOCKING_HEIGHT = 0.75
/** Below this a plant or a hedge is stepped over, like the lawn. */
const STEP_OVER_HEIGHT = 0.3
/** Shares of the crown radius that stop the walker; the leaf tips past them give way. */
const CROWN_CORE = 0.8
const EMBED = 0.1

const blockingHeight = (height: number) =>
  height < STEP_OVER_HEIGHT ? height : Math.max(height, BLOCKING_HEIGHT)

class SolidWriter {
  private readonly positions: number[] = []
  private readonly normals: number[] = []

  triangle(a: Point, b: Point, c: Point): void {
    const [ux, uy, uz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const [vx, vy, vz] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    const n: Point = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]
    const length = Math.hypot(...n)
    if (length === 0) return
    this.positions.push(...a, ...b, ...c)
    for (let i = 0; i < 3; i++) this.normals.push(n[0] / length, n[1] / length, n[2] / length)
  }

  quad(a: Point, b: Point, c: Point, d: Point): void {
    this.triangle(a, b, c)
    this.triangle(a, c, d)
  }

  /** An upright closed prism around `x, z`. */
  prism(x: number, z: number, radius: number, bottom: number, top: number, sides: number): void {
    const ring = Array.from({ length: sides }, (_, i) => {
      const angle = (i / sides) * Math.PI * 2
      return [x + Math.cos(angle) * radius, z + Math.sin(angle) * radius] as const
    })
    for (let i = 0; i < sides; i++) {
      const [ax, az] = ring[i]!
      const [bx, bz] = ring[(i + 1) % sides]!
      this.quad([ax, bottom, az], [ax, top, az], [bx, top, bz], [bx, bottom, bz])
      if (i === 0 || i === sides - 1) continue
      const [ox, oz] = ring[0]!
      this.triangle([ox, top, oz], [bx, top, bz], [ax, top, az])
      this.triangle([ox, bottom, oz], [ax, bottom, az], [bx, bottom, bz])
    }
  }

  build(): BufferGeometry | null {
    if (this.positions.length === 0) return null
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(this.positions), 3))
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array(this.normals), 3))
    return geometry
  }
}

function solid(write: (out: SolidWriter) => void): BufferGeometry | null {
  const out = new SolidWriter()
  write(out)
  const geometry = out.build()
  if (geometry) geometry.userData.walkObstacle = true
  return geometry
}

function trunkOf(node: TreeNode) {
  const { form, heightM, spreadM, trunkThickness } = resolveTreeParameters(node)
  // The drawn trunk flares at the foot. A shade wide of it keeps the camera out of the bark.
  const natural =
    TREE_HABITS[form].stems > 1 ? spreadM * 0.05 : Math.min(spreadM * 0.08, heightM * 0.025)
  const radius = natural * trunkThickness
  return { radius: Math.max(MIN_TRUNK_RADIUS, radius), height: Math.min(TRUNK_HEIGHT, heightM) }
}

function treeObstacle(node: TreeNode, ground: GroundRead): SiteObstacle | null {
  const [x, , z] = node.position
  const y = ground.heightAt(x, z)
  if (!Number.isFinite(y)) return null
  const { radius, height } = trunkOf(node)
  return {
    node,
    surface: false,
    bounds: new Box3(
      new Vector3(x - radius, y - EMBED, z - radius),
      new Vector3(x + radius, y + height, z + radius),
    ),
    *extract() {
      return solid((out) => out.prism(x, z, radius, y - EMBED, y + height, 8))
    },
  }
}

function writeHedgeRun(out: SolidWriter, run: HedgeFootRun, height: number): void {
  const sections = run.stations.map((station) => {
    const [nx, nz] = hedgeNormal(station)
    const corner = (side: 1 | -1, y: number): Point => {
      const offset = hedgeLateral(station, side * station.half)
      return [station.x + nx * offset, y, station.z + nz * offset]
    }
    const top = station.yTop + height
    return [
      corner(1, station.yR - HEDGE_EMBED),
      corner(1, top),
      corner(-1, top),
      corner(-1, station.yL - HEDGE_EMBED),
    ] as const
  })
  const last = sections.length - 1
  if (last < 1) return
  for (let i = 0; i < (run.ring ? sections.length : last); i++) {
    const a = sections[i]!
    const b = sections[(i + 1) % sections.length]!
    for (let j = 0; j < 4; j++) {
      const k = (j + 1) % 4
      out.quad(a[j]!, b[j]!, b[k]!, a[k]!)
    }
  }
  if (run.ring) return
  const [first, end] = [sections[0]!, sections[last]!]
  out.quad(first[0], first[1], first[2], first[3])
  out.quad(end[0], end[3], end[2], end[1])
}

/** The ground's height is only read when the shape is built, so the column stays open. */
function columnBounds(points: Iterable<readonly [number, number]>, reach: number): Box3 {
  const bounds = new Box3()
  const point = new Vector3()
  for (const [x, z] of points) bounds.expandByPoint(point.set(x, 0, z))
  bounds.min.set(bounds.min.x - reach, -Number.MAX_VALUE, bounds.min.z - reach)
  bounds.max.set(bounds.max.x + reach, Number.MAX_VALUE, bounds.max.z + reach)
  return bounds
}

function hedgeObstacle(node: HedgeNode, ground: GroundRead): SiteObstacle | null {
  const stations = hedgeLine(node).runs.flatMap((run) => run.stations)
  if (stations.length === 0) return null
  return {
    node,
    surface: false,
    bounds: columnBounds(
      stations.map(({ x, z }) => [x, z] as const),
      node.width,
    ),
    *extract() {
      const { runs, withinBudget } = planHedge(node, ground)
      if (!withinBudget) return null
      return solid((out) => {
        for (const run of runs) writeHedgeRun(out, run, blockingHeight(node.height))
      })
    },
  }
}

type SitePlanting = {
  ground: GroundRead
  /** What keeps plants off paving and buildings: a scene pass, the same for every bed of a Site. */
  accept?: ReturnType<typeof resolvePlantingAccept>
}

const bedShapes = new WeakMap<Nodes, Map<string, BufferGeometry | null>>()

/**
 * Streams are rebuilt while a scene mounts, but a bed only changes with the scene record. Each
 * stream gets a copy it may transform and dispose.
 */
function rememberBed(nodes: Nodes, obstacle: SiteObstacle): SiteObstacle {
  if (!isImmutableNodeRecord(nodes)) return obstacle
  const { extract, ...bed } = obstacle
  const key = `${bed.node.id} ${bed.surface}`
  return {
    ...bed,
    *extract() {
      let shapes = bedShapes.get(nodes)
      if (!shapes) {
        shapes = new Map()
        bedShapes.set(nodes, shapes)
      }
      let shape = shapes.get(key)
      if (shape === undefined) {
        shape = yield* extract()
        shapes.set(key, shape)
      }
      return shape?.clone() ?? null
    },
  }
}

function memoize<T>(read: (x: number, z: number) => T): (x: number, z: number) => T {
  const values = new Map<string, T>()
  return (x, z) => {
    const key = `${x},${z}`
    let value = values.get(key)
    if (value === undefined) {
      value = read(x, z)
      values.set(key, value)
    }
    return value
  }
}

/**
 * The drawn bed as two shapes: a solid a plant, and the soil with its edging to walk on.
 *
 * `planPlanting` answers for both at once, but most of its time goes to asking which slab lies
 * under every point of the soil. The plants are scattered here with the same inputs and so stand
 * where they are drawn; the soil is read by its heights alone, and may bridge the few centimetres
 * of a paving edge the drawn one stops at.
 */
function plantingObstacles(stored: PlantingNode, nodes: Nodes, site: SitePlanting): SiteObstacle[] {
  const node = PlantingNode.parse(stored)
  const outline = plantingOrganicOutline(
    node.outline ?? plantingAreaOutline(node.area as number, node.center),
    node.seed,
  )
  const { ground } = site
  const heightAt = memoize(ground.heightAt)
  const bounds = columnBounds(outline, Math.max(...node.plants.map((plant) => plant.spread)))
  const stops = node.plants.map(
    (plant) => plant.height >= STEP_OVER_HEIGHT && plant.habit !== 'carpet',
  )
  const obstacles: SiteObstacle[] = []
  if (stops.includes(true))
    obstacles.push({
      node,
      bounds,
      surface: false,
      *extract() {
        site.accept ??= resolvePlantingAccept(node, nodes, ground)
        yield true
        const regionAt = ground.regionAt && memoize(ground.regionAt)
        const placements = scatterPlanting(node, outline, { heightAt, regionAt }, site.accept)
        yield true
        const { triangles } = estimatePlanting(node, { placements, groundTriangles: 0 })
        if (triangles > PLANTING_MAX_TRIANGLES) return null // not drawn either
        return solid((out) => {
          for (const { x, y, z, species, scale } of placements) {
            if (!stops[species]) continue
            const plant = node.plants[species]!
            const radius = (plant.spread / 2) * scale * CROWN_CORE
            out.prism(x, z, radius, y - EMBED, y + blockingHeight(plant.height * scale), 6)
          }
        })
      },
    })
  if (node.ground !== 'none' || node.edging !== 'none')
    obstacles.push({
      node,
      bounds,
      surface: true,
      *extract() {
        const out = new SolidWriter()
        plantingGroundGeometry(node, outline, { heightAt }, (a, b, c) =>
          out.triangle([...a], [...b], [...c]),
        )
        return out.build()
      },
    })
  return obstacles.map((bed) => rememberBed(nodes, bed))
}

/** Every obstacle standing on `siteId`. Shapes are only built once a walk cell reaches them. */
export function* siteObstacles(siteId: string, nodes: Nodes): Generator<SiteObstacle> {
  const ground = resolveSiteGround(siteId, nodes)
  const planting: SitePlanting = { ground }
  for (const node of queryNodes(nodes, {
    type: ['tree', 'hedge', 'planting'],
    parentId: siteId as AnyNode['id'],
  })) {
    if (node.type === 'planting') yield* plantingObstacles(node, nodes, planting)
    else {
      const obstacle =
        node.type === 'tree'
          ? treeObstacle(node, ground)
          : node.type === 'hedge'
            ? hedgeObstacle(node, ground)
            : null
      if (obstacle) yield obstacle
    }
  }
}
