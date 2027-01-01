import type {
  AnyNode,
  HedgeNode,
  LawnNode,
  PlantingNode,
  RockNode,
  TreeNode,
} from '@pascal-app/core'
import type {
  GeometryDetail,
  JsonValue,
  PlainGeometryBuilder,
  PlainGeometryRegistry,
} from '@pascal-app/core/geometry'
import {
  buildPlainHedgeGeometry,
  resolveHedgeGeometryDependenciesForNodes,
} from './hedge/plain-geometry'
import {
  buildPlainLawnGeometry,
  resolveLawnGeometryDependenciesForNodes,
} from './lawn/plain-geometry'
import {
  buildPlainPlantingGeometry,
  resolvePlantingGeometryDependenciesForNodes,
} from './planting/plain-geometry'
import { buildPlainRampGeometry } from './ramp/plain-geometry'
import {
  buildPlainRockGeometry,
  resolveRockGeometryDependenciesForNodes,
} from './rock/plain-geometry'
import {
  resolveTerrainGeometryDependenciesForNodes,
  type TerrainGeometryDeps,
} from './site/terrain-plain-geometry'
import { buildPlainTerrainBreakGeometry } from './terrain-break/plain-geometry'
import { buildPlainTerrainTileGeometry } from './terrain-tile/plain-geometry'
import {
  buildPlainTreeGeometry,
  resolveTreeGeometryDependenciesForNodes,
} from './tree/plain-geometry'

type Nodes = Readonly<Record<string, AnyNode>>

/** What stands on the Site, and the ground itself. */
const BUILDERS: Record<string, PlainGeometryBuilder<never, never>> = {
  rock: buildPlainRockGeometry,
  hedge: buildPlainHedgeGeometry,
  lawn: buildPlainLawnGeometry,
  planting: buildPlainPlantingGeometry,
  tree: buildPlainTreeGeometry,
  ramp: buildPlainRampGeometry,
  'terrain-break': buildPlainTerrainBreakGeometry,
  'terrain-tile': buildPlainTerrainTileGeometry,
}

export function registerOutdoorGeometryBuilders(registry: PlainGeometryRegistry): (() => void)[] {
  return Object.entries(BUILDERS).map(([kind, builder]) =>
    registry.register(kind as AnyNode['type'], builder as PlainGeometryBuilder),
  )
}

/** What the builder of an outdoor kind reads of `nodes`; undefined for any other kind. */
export function outdoorGeometryInputs(nodes: Nodes) {
  // All the ground of a Site reads the same nodes, and a large one comes in hundreds of tiles.
  const grounds = new Map<string | null, TerrainGeometryDeps>()
  const groundOf = (node: AnyNode) => {
    const known = grounds.get(node.parentId)
    if (known) return known
    const deps = resolveTerrainGeometryDependenciesForNodes(node, nodes)
    grounds.set(node.parentId, deps)
    return deps
  }
  const resolve = (node: AnyNode): unknown => {
    switch (node.type) {
      case 'rock':
        return resolveRockGeometryDependenciesForNodes(node as RockNode, nodes)
      case 'hedge':
        return resolveHedgeGeometryDependenciesForNodes(node as HedgeNode, nodes)
      case 'lawn':
        return resolveLawnGeometryDependenciesForNodes(node as LawnNode, nodes)
      case 'planting':
        return resolvePlantingGeometryDependenciesForNodes(node as PlantingNode, nodes)
      case 'tree':
        return resolveTreeGeometryDependenciesForNodes(node as TreeNode, nodes)
      case 'ramp':
        return {}
      case 'terrain-break':
      case 'terrain-tile':
        return groundOf(node)
      default:
        return undefined
    }
  }
  return (node: AnyNode): { deps: JsonValue; detail: GeometryDetail } | undefined => {
    const deps = resolve(node)
    if (deps === undefined) return undefined
    // Plants are thinned out in a file. The ground is a survey: what was shaped goes out whole.
    const detail = node.type === 'terrain-tile' ? 'high' : 'low'
    return { deps: deps as JsonValue, detail }
  }
}
