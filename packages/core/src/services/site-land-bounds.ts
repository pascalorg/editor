import { heightAt, type TerrainField } from '../lib/terrain-field'
import { terrainFieldOf } from '../lib/terrain-source'
import { capabilityOf } from '../registry/registry'
import { queryNodes } from '../runtime/node-queries'
import { type AnyNode, SiteNode } from '../schema'
import { boxAroundBoxes, type SceneViewBox } from './scene-box'

type Pt = readonly [number, number]
type Nodes = Readonly<Record<string, AnyNode>>

/** How tall an outline of a kind core cannot read is framed, metres. */
const OUTLINE_HEIGHT = 0.5

/** How tall a lot is framed at least, metres: flat ground is seen, not a line. */
const LOT_HEIGHT = 2

/** Samples along each side of a lot's terrain: enough for its summit, few enough for a view. */
const TERRAIN_SAMPLES = 24

let starterLot: string | undefined

/** The levels of the water on a site, metres. */
const waterLevels = (site: SiteNode): number[] =>
  [site.water, ...(site.waters ?? [])].flatMap((body) =>
    body && Number.isFinite(body.levelM) ? [body.levelM] : [],
  )

/** The square lot an empty scene starts with, on flat ground: nothing anyone drew or chose. */
function isStarterLot(site: SiteNode): boolean {
  const { surround = 'auto', surroundDem } = site.environment ?? {}
  if (site.parcel || surroundDem || surround !== 'auto' || waterLevels(site).length) return false
  starterLot ??= JSON.stringify(SiteNode.parse({}).polygon?.points)
  return JSON.stringify(site.polygon?.points) === starterLot
}

/** The lowest and the highest ground under `points`; the site's datum where it has no terrain. */
function groundUnder(points: readonly Pt[], field: TerrainField | null): [number, number] {
  if (!field || !points.length) return [0, 0]
  const heights = points.map(([x, z]) => heightAt(field, x, z))
  return [Math.min(...heights), Math.max(...heights)]
}

function planExtent(points: readonly Pt[], ground: [number, number], height: number): SceneViewBox {
  const xs = points.map((point) => point[0])
  const zs = points.map((point) => point[1])
  return {
    min: [Math.min(...xs), ground[0], Math.min(...zs)],
    max: [Math.max(...xs), Math.max(ground[1] + height, ground[0] + height), Math.max(...zs)],
  }
}

/** The plan points a node stores: where it meets the ground. Its middle when it stores none. */
function plantedAt(node: AnyNode, box: SceneViewBox | null): Pt[] {
  const { polygon, outline, path } = node as { polygon?: Pt[]; outline?: Pt[]; path?: Pt[] }
  const drawn = polygon ?? outline ?? path
  if (Array.isArray(drawn) && drawn.length >= 2) return drawn
  return box ? [[(box.min[0] + box.max[0]) / 2, (box.min[2] + box.max[2]) / 2]] : []
}

/**
 * The box of what stands on a site outside any building (a tree, a bed, a rock, a lawn, paving, a
 * fence), seated on the site's ground.
 */
export function siteElementBox(
  node: AnyNode,
  site: SiteNode,
  nodes: Nodes,
  field = terrainFieldOf(site, nodes),
): SceneViewBox | null {
  const box = capabilityOf(node, 'sceneBounds')?.(node, 0, nodes) ?? null
  const points = plantedAt(node, box)
  const [low, high] = groundUnder(points, field)
  if (box)
    return {
      min: [box.min[0], box.min[1] + low, box.min[2]],
      max: [box.max[0], box.max[1] + high, box.max[2]],
    }
  return points.length >= 3 ? planExtent(points, [low, high], OUTLINE_HEIGHT) : null
}

/** What a site shows of itself with no building on it: its elements, and a lot somebody drew. */
export function siteLandBox(site: SiteNode, nodes: Nodes): SceneViewBox | null {
  const field = terrainFieldOf(site, nodes)
  const boxes = queryNodes(nodes, { parentId: site.id }).flatMap((node) =>
    node.type === 'building' ? [] : (siteElementBox(node, site, nodes, field) ?? []),
  )
  const lot = site.polygon?.points ?? []
  if (lot.length >= 3 && (field || !isStarterLot(site))) {
    const flat = planExtent(lot, [0, 0], 0)
    const inside: Pt[] = [...lot]
    if (field) {
      const rowStep = Math.max(1, Math.floor(field.rows / TERRAIN_SAMPLES))
      const colStep = Math.max(1, Math.floor(field.cols / TERRAIN_SAMPLES))
      for (let row = 0; row < field.rows; row += rowStep)
        for (let col = 0; col < field.cols; col += colStep) {
          const x = field.origin[0] + col * field.spacing
          const z = field.origin[1] + row * field.spacing
          if (x >= flat.min[0] && x <= flat.max[0] && z >= flat.min[2] && z <= flat.max[2])
            inside.push([x, z])
        }
    }
    const ground = groundUnder(inside, field)
    const water = waterLevels(site)
    const [low, high] = [Math.min(ground[0], ...water), Math.max(ground[1], ...water)]
    boxes.push(planExtent(lot, [low, Math.max(high, low + LOT_HEIGHT)], 0))
  }
  return boxes.length ? boxAroundBoxes(boxes) : null
}
