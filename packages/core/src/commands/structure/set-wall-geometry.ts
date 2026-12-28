import { type AnyNode, type AnyNodeId, WallNode } from '../../schema'
import type { Collection } from '../../schema/collections'
import { isNativeWall } from '../../schema/element-base-kinds'
import { planWallJustification } from '../../systems/wall/wall-frame'
import {
  applyToScratch,
  conflict,
  diffStructure,
  type Point,
  type StructureMintId,
  type StructureNodes,
  type StructurePlan,
} from './shared'
import { needsRoom, planWallLines, readWallLevel, wallDoubledBy } from './wall-edit'

export function setWallGeometry(
  nodes: StructureNodes,
  input: {
    wallId: string
    start?: Point
    end?: Point
    thickness?: number
    justification?: 'a' | 'b' | null
    collections?: Readonly<Record<string, Collection>>
    mintId: StructureMintId
  },
): StructurePlan {
  const original = nodes[input.wallId]
  if (!isNativeWall(original)) throw Error('Select a wall.')
  let scratch = { ...nodes }
  if (input.justification !== undefined)
    scratch = applyToScratch(scratch, {
      create: [],
      delete: [],
      update: planWallJustification(nodes, original.id, input.justification ?? undefined),
    })
  const wall = scratch[original.id] as WallNode
  const start = input.start ?? wall.start,
    end = input.end ?? wall.end
  const next = WallNode.parse({
    ...wall,
    start,
    end,
    ...(input.thickness !== undefined ? { thickness: input.thickness } : {}),
  })
  if (
    !(
      [...start, ...end].every(Number.isFinite) &&
      Math.hypot(end[0] - start[0], end[1] - start[1]) >= 0.05 &&
      (next.thickness ?? 0.1) > 0
    )
  )
    throw Error('Invalid wall geometry.')
  scratch[wall.id] = { ...next, start: wall.start, end: wall.end }
  if (input.start || input.end) {
    // The same plan a drag of the wall makes: nothing is taken over, and what has no room says so.
    const level = readWallLevel(scratch as Record<AnyNodeId, AnyNode>, wall.parentId, {
      collections: input.collections,
      mintId: () => input.mintId('wall'),
    })
    const { changes, stuck } = planWallLines(level, new Map([[wall.id, { start, end }]]))
    const there = wallDoubledBy(level, changes)
    if (there)
      return conflict(
        'walls-overlap',
        [there.id],
        there.name ? `${there.name} is already there.` : 'There is already a wall here.',
      )
    if (stuck && 'short' in stuck)
      return conflict('wall-too-short', [stuck.short.id], 'The next wall would be too short.')
    if (stuck && 'shut' in stuck)
      return conflict('hosted-openings', [stuck.shut.id], 'The next wall cannot close here.')
    if (needsRoom(stuck))
      return conflict(
        'hosted-openings',
        [stuck.needs.id],
        `${stuck.needs.name || 'Something on or at a wall'} needs this space.`,
      )
    scratch = applyToScratch(scratch, changes)
  }
  return { changes: diffStructure(nodes, scratch) }
}
