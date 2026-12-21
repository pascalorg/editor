import type { AnyNode, WindowNode } from '@pascal-app/core'
import {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependencies,
  WINDOW_FRAME_DEFAULT_REF,
  WINDOW_GLASS_DEFAULT_REF,
  WINDOW_SHUTTERS_DEFAULT_REF,
  type WindowGeometryDeps,
  windowMaterialSlots,
} from '@pascal-app/viewer/geometry'

export {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependencies,
  WINDOW_FRAME_DEFAULT_REF,
  WINDOW_GLASS_DEFAULT_REF,
  WINDOW_SHUTTERS_DEFAULT_REF,
  type WindowGeometryDeps,
  windowMaterialSlots,
}

export function resolveWindowGeometryDependenciesForNodes(
  node: WindowNode,
  nodes: Readonly<Record<string, AnyNode>>,
): WindowGeometryDeps {
  return resolveWindowGeometryDependencies(node, nodes)
}
