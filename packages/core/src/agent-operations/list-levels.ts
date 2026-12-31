import { levelGradeStanding } from '../lib/grade-standing'
import { groundSeat } from '../lib/ground-seat'
import { resolveLinkedLevelPrototype } from '../lib/level-instance'
import type { AnyNode, AnyNodeId, BuildingNode, ItemNode, SiteNode } from '../schema'
import { getLevelElevations } from '../services/storey'
import { levelRole, levelsOf, queryNodes } from './scene-queries'
import type { AgentOperation } from './types'

const round3 = (v: number) => Math.round(v * 1000) / 1000

/** `list_levels`: every level of every building, in floor order, with its role, elevations, and any building/site-hosted transversals. */
export const listLevels: AgentOperation = (nodes, _input, context) => {
  const sceneNodes = nodes as Record<AnyNodeId, AnyNode>
  const elevations = getLevelElevations(sceneNodes)
  const site = queryNodes<SiteNode>(nodes, { type: 'site' })[0]
  const buildingNodes = queryNodes<BuildingNode>(nodes, { type: 'building' })
  const groundLevels = buildingNodes.flatMap((building) => {
    const seat = groundSeat(sceneNodes, building.id)
    return seat
      ? [
          {
            buildingId: building.id,
            levelId: seat.levelId,
            named: seat.explicit,
            floorElevation: seat.floorElevation,
            gradeElevation: seat.gradeElevation,
            floorOverGrade: round3(seat.offset),
            seated: seat.seated,
          },
        ]
      : []
  })
  const allLevels = levelsOf(nodes)
  const linkedInstanceCounts = new Map<string, number>()
  for (const level of allLevels) {
    if (!level.instanceOf) continue
    const resolved = resolveLinkedLevelPrototype(nodes, level)
    const protoId = resolved?.prototype.id ?? level.instanceOf.prototypeLevelId
    linkedInstanceCounts.set(protoId, (linkedInstanceCounts.get(protoId) ?? 0) + 1)
  }

  const levels = allLevels.map((level) => {
    const { role, metadataRole, referenceLevelId } = levelRole(nodes, level)
    const elev = elevations.get(level.id)
    const linkedInstanceCount = linkedInstanceCounts.get(level.id) ?? 0
    return {
      id: level.id,
      name: level.name,
      floorIndex: level.level,
      parentId: level.parentId,
      baseY: elev ? round3(elev.baseY) : 0,
      height: elev ? round3(elev.height) : (level.height ?? 2.5),
      role,
      metadataRole,
      isOccupiedStory: role === 'occupied',
      isSupportLevel: role !== 'occupied',
      referenceLevelId,
      childCount: Array.isArray(level.children) ? level.children.length : 0,
      gradeStanding: levelGradeStanding(sceneNodes, level.id),
      isGroundLevel: groundLevels.some((ground) => ground.levelId === level.id),
      isActive: level.id === context.activeLevelId,
      ...(level.instanceOf ? { instanceOf: level.instanceOf } : {}),
      ...(linkedInstanceCount > 0 ? { linkedInstanceCount } : {}),
    }
  })

  const buildings = buildingNodes.map((building) => ({
    id: building.id,
    name: building.name ?? 'Building',
    position: building.position,
    levelCount: levels.filter((l) => l.parentId === building.id).length,
  }))

  const transversals = queryNodes<ItemNode>(nodes, { type: 'item' })
    .filter((item) => {
      if (!item.transversal || !item.parentId) return false
      const parent = nodes[item.parentId]
      return parent?.type === 'building' || parent?.type === 'site'
    })
    .map((item) => {
      const parent = nodes[item.parentId!]!
      const height = (item.asset.dimensions?.[1] ?? 0) * (item.scale?.[1] ?? 1)
      const yMin = round3(item.position[1])
      const yMax = round3(item.position[1] + height)
      const spannedLevels =
        parent.type === 'building'
          ? levels
              .filter((l) => l.parentId === parent.id)
              .filter((l) => {
                const top = l.role === 'roof' ? Number.POSITIVE_INFINITY : l.baseY + l.height
                return Math.min(yMax, top) - Math.max(yMin, l.baseY) > 0.15
              })
              .map((l) => l.name ?? l.id)
          : []
      return {
        id: item.id,
        name: item.name,
        transversal: item.transversal,
        parentId: item.parentId,
        hostType: parent.type as 'building' | 'site',
        category: item.asset.category,
        position: item.position,
        yRange: [yMin, yMax] as [number, number],
        ...(spannedLevels.length > 0 ? { spannedLevels } : {}),
      }
    })

  const occupiedStoryCount = levels.filter((level) => level.isOccupiedStory).length
  return {
    result: {
      activeLevelId: context.activeLevelId,
      ...(site ? { siteId: site.id } : {}),
      buildings,
      groundLevels,
      levelCount: levels.length,
      occupiedStoryCount,
      supportLevelCount: levels.length - occupiedStoryCount,
      roofLevelIds: levels.filter((level) => level.role === 'roof').map((level) => level.id),
      levels,
      ...(transversals.length > 0 ? { transversals } : {}),
    },
  }
}
