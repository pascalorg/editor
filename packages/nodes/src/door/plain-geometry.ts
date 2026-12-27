import type { AnyNode, DoorNode } from '@pascal-app/core'
import { isNativeWall, isRailingWall, type WallNode } from '@pascal-app/core'
import type { PlainGeometryBuilder } from '@pascal-app/core/geometry'
import {
  buildPlainDoorGeometry as buildViewerPlainDoorGeometry,
  type DoorGeometryDeps,
  doorMaterialSlots,
  resolveDoorGeometryDependencies,
} from '@pascal-app/viewer/geometry'

export { type DoorGeometryDeps, doorMaterialSlots, resolveDoorGeometryDependencies }

export function resolveDoorGeometryDependenciesForNodes(
  node: DoorNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): DoorGeometryDeps {
  return resolveDoorGeometryDependencies(node, nodes, {
    renderOpeningContent: (parent) =>
      isNativeWall(parent) ? !isRailingWall(parent as WallNode) : undefined,
  })
}

export const buildPlainDoorGeometry: PlainGeometryBuilder<DoorNode> = (input) =>
  buildViewerPlainDoorGeometry(input)
