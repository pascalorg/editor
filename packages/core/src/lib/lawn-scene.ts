import { isAgentRefusal } from '../agent-tools/refusal'
import { queryNodes, queryWalls } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId } from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import type { LawnNode } from '../schema/nodes/lawn'
import type { RampNode } from '../schema/nodes/ramp'
import { terrainOverFloors } from './below-grade-footprints'
import { footprintOutline, levelFootprintLoops } from './building-footprint'
import { earthOverStorey } from './earth-cover'
import { groundLevelOf } from './ground-level'
import { resolveGroundSlab } from './ground-read'
import { plantingAreaOutline, plantingOrganicOutline } from './planting-outline'
import {
  area,
  difference,
  intersection,
  type MultiPolygon,
  type Polygon,
  union,
} from './polygon-boolean'
import { rampOutline } from './ramp'
import { isSiteFlatwork } from './site-flatwork'
import { persistedTerrainFieldOf } from './terrain-source-persisted'
import { levelLocalToWorldXZ } from './terrain-support-query'

export type LawnExclusion = {
  id: string
  category: 'property' | 'building' | 'paving' | 'planting'
  areaM2: number
}
type Obstacle = { id: string; category: LawnExclusion['category']; polygons: MultiPolygon }
type Nodes = Readonly<Record<string, AnyNode>>

/** A house in the hill keeps the lawn off only where it stands out of the ground, or opens it. */
function lawnOverBuilding(siteId: string, groundLevelId: string, nodes: Nodes): MultiPolygon {
  const site = nodes[siteId]
  const field = site?.type === 'site' ? persistedTerrainFieldOf(site, nodes) : null
  const cover = earthOverStorey(nodes, groundLevelId, field)
  if (cover.length === 0) return cover
  return difference(cover, union(terrainOverFloors(nodes as Record<AnyNodeId, AnyNode>)))
}

function buildingObstacles(siteId: string, nodes: Nodes): Obstacle[] {
  const obstacles: Obstacle[] = []
  for (const building of queryNodes(nodes, { type: 'building', parentId: siteId })) {
    if (building.type !== 'building') continue
    const ground = groundLevelOf(nodes as Record<AnyNodeId, AnyNode>, building.id)?.level
    if (!ground) continue
    const turfed = lawnOverBuilding(siteId, ground.id, nodes)
    const standing = (polygons: MultiPolygon) =>
      turfed.length > 0 ? difference(polygons, turfed) : polygons
    const walls = queryWalls(nodes, ground.id)
    const loops = levelFootprintLoops(
      nodes,
      { ...ground, children: walls.map((wall) => wall.id) as typeof ground.children },
      building,
    )
    const slabs = queryNodes(nodes, { type: 'slab', parentId: ground.id }).filter((node) =>
      hasNativeTrait(node, 'polygon'),
    )
    const courtyards = slabs.flatMap((slab) =>
      hasNativeTrait(slab, 'polygon') && !slab.recessed && !isSiteFlatwork(slab)
        ? resolveGroundSlab(slab, nodes).holes.map((hole) =>
            hole.map(([x, z]) => levelLocalToWorldXZ(building, x, z)),
          )
        : [],
    )
    const shells: Polygon[] = footprintOutline(loops).map((ring) => ({
      outer: ring.map(([x, z]) => [x, z]),
      holes: courtyards,
    }))
    const bands: Polygon[] = loops.map((ring) => ({
      outer: ring.map(([x, z]) => [x, z]),
      holes: [],
    }))
    obstacles.push({
      id: building.id,
      category: 'building',
      polygons: standing(union([...shells, ...bands])),
    })
    for (const slab of slabs) {
      if (!hasNativeTrait(slab, 'polygon') || slab.polygon.length < 3) continue
      const paving = ['walk', 'path', 'driveway', 'patio'].includes(String(slab.metadata?.flatwork))
      if (!paving && isSiteFlatwork(slab)) continue
      const surface = resolveGroundSlab(slab, nodes)
      const toSite = ([x, z]: [number, number]) => levelLocalToWorldXZ(building, x, z)
      const plate: MultiPolygon = [
        {
          outer: surface.polygon.map(toSite),
          holes: surface.holes.map((hole) => hole.map(toSite)),
        },
      ]
      obstacles.push({
        id: paving ? slab.id : building.id,
        category: paving ? 'paving' : 'building',
        polygons: paving ? plate : standing(plate),
      })
    }
  }
  return obstacles
}

/** The roadway's plan; none for a stored ramp that draws none. */
function rampPlan(ramp: RampNode): MultiPolygon {
  try {
    return [{ outer: rampOutline(ramp), holes: [] }]
  } catch (error) {
    if (isAgentRefusal(error)) return []
    throw error
  }
}

function siteObstacles(siteId: string, nodes: Nodes): Obstacle[] {
  const obstacles = buildingObstacles(siteId, nodes)
  for (const node of queryNodes(nodes, { parentId: siteId }).sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    if (
      hasNativeTrait(node, 'polygon') &&
      node.polygon.length >= 3 &&
      node.metadata?.flatwork !== 'lawn'
    ) {
      const slab = resolveGroundSlab(node, nodes)
      obstacles.push({
        id: node.id,
        category: 'paving',
        polygons: [{ outer: slab.polygon, holes: slab.holes }],
      })
    }
    if (node.type === 'ramp' && node.visible !== false)
      obstacles.push({ id: node.id, category: 'paving', polygons: rampPlan(node) })
    if (node.type === 'planting') {
      const outline = plantingOrganicOutline(
        node.outline ?? plantingAreaOutline(node.area ?? 0, node.center),
        node.seed,
      )
      obstacles.push({
        id: node.id,
        category: 'planting',
        polygons: [{ outer: outline, holes: [] }],
      })
    }
  }
  return obstacles
}

export function retainedLawn(node: LawnNode, nodes: Nodes) {
  const requested = union([node.outline])
  const site = node.parentId ? nodes[node.parentId] : undefined
  const insideProperty =
    site?.type === 'site' && site.polygon.points.length >= 3
      ? intersection(requested, site.polygon.points)
      : requested
  const obstacles = node.parentId ? siteObstacles(node.parentId, nodes) : []
  const grouped = new Map<string, Obstacle>()
  for (const obstacle of obstacles) {
    const key = `${obstacle.category}:${obstacle.id}`
    const previous = grouped.get(key)
    grouped.set(
      key,
      previous
        ? { ...obstacle, polygons: union([previous.polygons, obstacle.polygons]) }
        : obstacle,
    )
  }
  const exclusions: LawnExclusion[] = []
  const propertyLoss = area(requested) - area(insideProperty)
  if (propertyLoss > 1e-6 && site)
    exclusions.push({ id: site.id, category: 'property', areaM2: propertyLoss })
  for (const obstacle of grouped.values()) {
    const areaM2 = area(intersection(insideProperty, obstacle.polygons))
    if (areaM2 > 1e-6) exclusions.push({ id: obstacle.id, category: obstacle.category, areaM2 })
  }
  const occupied = union([...grouped.values()].map((obstacle) => obstacle.polygons))
  const polygons = difference(insideProperty, occupied, { throwOnError: true })
  return { polygons, exclusions, requestedAreaM2: area(requested), retainedAreaM2: area(polygons) }
}
