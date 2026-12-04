import type { AnyNode, CeilingNode } from '@pascal-app/core'
import {
  buildPlainCeilingGeometry,
  CEILING_CAP_MESH,
  CEILING_REGION_MESH,
  type CeilingGeometryDeps,
  ceilingMaterialSlots,
  resolveCeilingGeometryDependencies,
} from '@pascal-app/viewer/geometry'

export {
  buildPlainCeilingGeometry,
  CEILING_CAP_MESH,
  CEILING_REGION_MESH,
  type CeilingGeometryDeps,
  ceilingMaterialSlots,
  resolveCeilingGeometryDependencies,
}

export function resolveCeilingGeometryDependenciesForNodes(
  node: CeilingNode,
  nodes: Readonly<Record<string, AnyNode>>,
): CeilingGeometryDeps {
  return resolveCeilingGeometryDependencies(node, nodes)
}
