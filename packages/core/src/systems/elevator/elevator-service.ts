import { queryNodes } from '../../runtime/node-queries'
import type { AnyNode, AnyNodeId, BuildingNode, ElevatorNode, LevelNode } from '../../schema'
import { getLevelElevations } from '../../services/storey'
import { resolveElevatorDimensions } from './elevator-geometry'

export type ElevatorLevelEntry = {
  id: LevelNode['id']
  label: string
  baseY: number
}

function getBuildingLevels(elevator: ElevatorNode, nodes: Record<string, AnyNode>): LevelNode[] {
  const parent = elevator.parentId ? nodes[elevator.parentId as AnyNodeId] : undefined
  // Older saves attach elevators to a level. Opening queries must agree before
  // and after client hydration reparents them to the owning building.
  // Relation validation exposes direct reads only. Use the ordered children
  // in that view too, reserving the reverse lookup for legacy orphans.
  const level = parent?.type === 'level' ? parent : undefined
  const candidate = level ? nodes[level.parentId ?? ''] : parent
  const building =
    candidate?.type === 'building'
      ? candidate
      : level
        ? queryNodes<BuildingNode>(nodes, { type: 'building' }).find((b) =>
            b.children.includes(level.id),
          )
        : undefined
  if (!building) return []
  return building.children
    .map((id) => nodes[id])
    .filter((n): n is LevelNode => n?.type === 'level')
    .sort((left, right) => left.level - right.level)
}

function findLevelIndex(levels: LevelNode[], levelId: string | null | undefined) {
  if (!levelId) return -1
  return levels.findIndex((level) => level.id === levelId)
}

export function resolveElevatorBuildingLevels(
  elevator: ElevatorNode,
  nodes: Record<string, AnyNode>,
): LevelNode[] {
  return getBuildingLevels(elevator, nodes)
}

export function resolveElevatorServiceLevelIds(
  elevator: ElevatorNode,
  nodes: Record<string, AnyNode>,
): string[] {
  return resolveElevatorServiceLevels(elevator, nodes).map((level) => level.id)
}

export function resolveElevatorServiceLevels(
  elevator: ElevatorNode,
  nodes: Record<string, AnyNode>,
): LevelNode[] {
  const levels = getBuildingLevels(elevator, nodes)
  if (levels.length === 0) return []

  const hasServiceBounds = Boolean(elevator.fromLevelId || elevator.toLevelId)
  let legacyServedLevels: LevelNode[] = []
  if (!hasServiceBounds && elevator.servedLevelIds && elevator.servedLevelIds.length > 0) {
    const servedIds = new Set(elevator.servedLevelIds)
    legacyServedLevels = levels.filter((level) => servedIds.has(level.id))
  }

  const legacyFromLevelId = legacyServedLevels[0]?.id ?? null
  const legacyToLevelId = legacyServedLevels[legacyServedLevels.length - 1]?.id ?? null
  const explicitFromIndex = findLevelIndex(levels, elevator.fromLevelId ?? legacyFromLevelId)
  const defaultFromIndex = findLevelIndex(levels, elevator.defaultLevelId)
  const fromIndex = explicitFromIndex >= 0 ? explicitFromIndex : Math.max(defaultFromIndex, 0)
  const toIndex = findLevelIndex(levels, elevator.toLevelId ?? legacyToLevelId)
  const resolvedToIndex =
    toIndex >= 0
      ? toIndex
      : elevator.toLevelId
        ? Math.min(fromIndex + 1, levels.length - 1)
        : levels.length - 1
  const minIndex = Math.min(fromIndex, resolvedToIndex)
  const maxIndex = Math.max(fromIndex, resolvedToIndex)

  return levels.slice(minIndex, maxIndex + 1)
}

export function defaultElevatorStop<T extends { id: string }>(
  elevator: ElevatorNode,
  stops: readonly T[],
): T | null {
  const disabled = new Set(elevator.disabledLevelIds)
  const available = stops.filter((stop) => !disabled.has(stop.id))
  return (
    available.find((entry) => entry.id === elevator.defaultLevelId) ??
    available.find((entry) => entry.id === elevator.fromLevelId) ??
    available[0] ??
    null
  )
}

function computeElevatorLevels(
  elevator: ElevatorNode,
  nodes: Record<string, AnyNode>,
): {
  entries: ElevatorLevelEntry[]
  defaultEntry: ElevatorLevelEntry | null
  shaftBaseY: number
  shaftTopY: number
  totalHeight: number
} {
  const dimensions = resolveElevatorDimensions(elevator)
  const cabHeight = dimensions.cabHeight
  // Keep the cab below the cap even when a thick shaft wall also makes a thick cap.
  const topClearance = Math.max(0.3, dimensions.shaftWallThickness + 0.01)
  const allLevels = resolveElevatorBuildingLevels(elevator, nodes)
  const levelElevations = getLevelElevations(nodes as Record<AnyNodeId, AnyNode>)

  const serviceLevels = resolveElevatorServiceLevels(elevator, nodes)
  const entries = serviceLevels.map((level) => ({
    id: level.id,
    label: String(level.level),
    baseY: levelElevations.get(level.id)?.baseY ?? 0,
  }))

  const defaultEntry = defaultElevatorStop(elevator, entries)
  const firstServedLevel = serviceLevels[0] ?? null
  const lastServedLevel = serviceLevels[serviceLevels.length - 1] ?? null
  const shaftBaseY =
    elevator.shaftBaseY ??
    (firstServedLevel ? (levelElevations.get(firstServedLevel.id)?.baseY ?? 0) : 0) +
      (elevator.base?.offset ?? 0)
  const lastServedIndex = lastServedLevel
    ? allLevels.findIndex((level) => level.id === lastServedLevel.id)
    : -1
  const nextLevel = lastServedIndex >= 0 ? allLevels[lastServedIndex + 1] : null
  // Highest ceiling in the stack, not the topmost level's: a negative
  // baseElevation on the top level can put its ceiling below the level
  // beneath it, and a shaft top under a served level would clip the cab.
  let stackTopY = 0
  for (const level of allLevels) {
    const elevation = levelElevations.get(level.id)
    if (!elevation) continue
    stackTopY = Math.max(stackTopY, elevation.baseY + elevation.height)
  }
  const configuredTopY = nextLevel
    ? (levelElevations.get(nextLevel.id)?.baseY ?? stackTopY)
    : lastServedLevel
      ? stackTopY
      : cabHeight + topClearance

  const shaftTopY =
    elevator.shaftTopY ??
    Math.max(
      configuredTopY + (elevator.top?.offset ?? 0),
      shaftBaseY + cabHeight + topClearance,
      ...entries.map((entry) => entry.baseY + cabHeight + topClearance),
    )

  return {
    entries,
    defaultEntry,
    shaftBaseY,
    shaftTopY,
    totalHeight: Math.max(shaftTopY - shaftBaseY, cabHeight + topClearance),
  }
}

const levelCache = new WeakMap<
  Record<string, AnyNode>,
  WeakMap<ElevatorNode, ReturnType<typeof computeElevatorLevels>>
>()

export function resolveElevatorLevels(elevator: ElevatorNode, nodes: Record<string, AnyNode>) {
  let cache = levelCache.get(nodes)
  if (!cache) {
    cache = new WeakMap()
    levelCache.set(nodes, cache)
  }
  let resolved = cache.get(elevator)
  if (!resolved) {
    resolved = computeElevatorLevels(elevator, nodes)
    cache.set(elevator, resolved)
  }
  return resolved
}
