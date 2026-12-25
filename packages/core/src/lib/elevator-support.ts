import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, AnyNodeId, ElevatorNode, LevelNode } from '../schema'
import { hasNativeTrait } from '../schema/element-base-kinds'
import useScene from '../store/use-scene'
import { pointInPolygon } from '../systems/slab/slab-support'

function getBuildingLevels(
  buildingId: string | null | undefined,
  nodes: Readonly<Record<string, AnyNode>>,
): LevelNode[] {
  if (!buildingId) return []
  const building = nodes[buildingId as AnyNodeId]
  if (building?.type !== 'building') return []

  return building.children
    .map((childId) => nodes[childId as AnyNodeId])
    .filter((entry): entry is LevelNode => entry?.type === 'level')
    .sort((left, right) => left.level - right.level)
}

export function resolveElevatorSupportLevelId({
  buildingId,
  preferredLevelId,
  nodes = useScene.getState().nodes,
}: {
  buildingId: string | null | undefined
  preferredLevelId?: string | null
  nodes?: Readonly<Record<string, AnyNode>>
}): LevelNode['id'] | null {
  const preferred = preferredLevelId ? nodes[preferredLevelId as AnyNodeId] : undefined
  const levels = getBuildingLevels(buildingId, nodes)
  const preferredInBuilding = preferredLevelId
    ? levels.find((level) => level.id === preferredLevelId)
    : undefined

  if (preferredInBuilding) return preferredInBuilding.id
  if (levels.length === 0) return preferred?.type === 'level' ? preferred.id : null

  return levels[0]?.id ?? null
}

export function resolveElevatorSupportY({
  buildingId,
  preferredLevelId,
  x,
  z,
  nodes,
}: {
  buildingId: string | null | undefined
  preferredLevelId?: string | null
  x: number
  z: number
  nodes?: Readonly<Record<string, AnyNode>>
}): number {
  const levelId = resolveElevatorSupportLevelId({ buildingId, preferredLevelId, nodes })
  if (!levelId) return 0

  let elevation = 0
  for (const slab of queryNodes(nodes ?? useScene.getState().nodes, {
    type: 'slab',
    parentId: levelId,
  })) {
    if (
      hasNativeTrait(slab, 'polygon') &&
      pointInPolygon(x, z, slab.polygon) &&
      !slab.holes?.some((hole) => pointInPolygon(x, z, hole))
    )
      elevation = Math.max(elevation, slab.elevation ?? 0.05)
  }
  return elevation
}

export function resolveElevatorNodeSupportY(
  node: ElevatorNode,
  position: [number, number, number] = node.position,
  nodes?: Readonly<Record<string, AnyNode>>,
): number {
  return resolveElevatorSupportY({
    buildingId: node.parentId,
    preferredLevelId: node.fromLevelId ?? node.defaultLevelId,
    x: position[0],
    z: position[2],
    nodes,
  })
}
