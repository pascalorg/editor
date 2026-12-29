import {
  type AnyNode,
  boxCrossesTerrainBreak,
  estimatePlanting,
  isImmutableNodeRecord,
  PLANTING_MAX_TRIANGLES,
  PlantingNode,
  plantingAreaOutline,
  plantingGroundGeometry,
  plantingOrganicOutline,
  resolvePlantingAccept,
  scatterPlanting,
  terrainFieldOf,
} from '@pascal-app/core'
import type { WalkObstacle, WalkObstacleContext } from '@pascal-app/viewer'
import type { BufferGeometry } from 'three'
import {
  blockingHeight,
  columnBounds,
  EMBED,
  SolidWriter,
  STEP_OVER_HEIGHT,
  solid,
} from '../shared/walk-solid'

type Nodes = Readonly<Record<string, AnyNode>>

/** Shares of the crown radius that stop the walker; the leaf tips past them give way. */
const CROWN_CORE = 0.8

/** What keeps plants off paving and buildings: a scene pass, the same for every bed of a Site. */
const accepts = new WeakMap<WalkObstacleContext, ReturnType<typeof resolvePlantingAccept>>()

const bedShapes = new WeakMap<Nodes, Map<string, BufferGeometry | null>>()

/**
 * Streams are rebuilt while a scene mounts, but a bed only changes with the scene record. Each
 * stream gets a copy it may transform and dispose.
 */
function rememberBed(id: string, nodes: Nodes, obstacle: WalkObstacle): WalkObstacle {
  if (!isImmutableNodeRecord(nodes)) return obstacle
  const { extract, ...bed } = obstacle
  const key = `${id} ${bed.surface}`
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
export function plantingWalkObstacles(
  stored: PlantingNode,
  context: WalkObstacleContext,
): WalkObstacle[] {
  const { nodes, ground } = context
  const node = PlantingNode.parse(stored)
  const outline = plantingOrganicOutline(
    node.outline ?? plantingAreaOutline(node.area as number, node.center),
    node.seed,
  )
  const heightAt = memoize(ground.heightAt)
  const bounds = columnBounds(outline, Math.max(...node.plants.map((plant) => plant.spread)))
  const stops = node.plants.map(
    (plant) => plant.height >= STEP_OVER_HEIGHT && plant.habit !== 'carpet',
  )
  const obstacles: WalkObstacle[] = []
  if (stops.includes(true))
    obstacles.push({
      bounds,
      surface: false,
      *extract() {
        let accept = accepts.get(context)
        if (accept === undefined) {
          accept = resolvePlantingAccept(node, nodes, ground)
          accepts.set(context, accept)
        }
        yield true
        const regionAt = ground.regionAt && memoize(ground.regionAt)
        const placements = scatterPlanting(node, outline, { heightAt, regionAt }, accept)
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
      bounds,
      surface: true,
      *extract() {
        const out = new SolidWriter()
        const site = node.parentId ? nodes[node.parentId] : undefined
        const breaks = (site?.type === 'site' && terrainFieldOf(site, nodes)?.terrainBreaks) || []
        plantingGroundGeometry(node, outline, { heightAt }, (a, b, c) => {
          // Soil does not hang over a retaining edge.
          const [x0, x1] = [Math.min(a[0], b[0], c[0]), Math.max(a[0], b[0], c[0])]
          const [z0, z1] = [Math.min(a[2], b[2], c[2]), Math.max(a[2], b[2], c[2])]
          if (breaks.some((edge) => boxCrossesTerrainBreak(edge, x0, z0, x1, z1))) return
          out.triangle([...a], [...b], [...c])
        })
        return out.build()
      },
    })
  return obstacles.map((bed) => rememberBed(node.id, nodes, bed))
}
