import { describe, expect, test } from 'bun:test'
import { applySceneChanges } from '../agent-operations/apply-changes'
import { reconcileSceneStructure } from '../lib/structure-reconcile'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  StairNode,
  WallNode,
} from '../schema'
import { resolveStairTotalRise } from '../systems/stair/stair-rise-query'
import {
  buildDetachLevelInstanceOps,
  buildLinkedLevelDuplicateOps,
  buildUnderLinkedLevelsOps,
} from './level-duplication'

type Nodes = Record<AnyNodeId, AnyNode>

let serial = 0
const mintId = (kind: string) => `${kind}_linked${++serial}`
const reconcile = (nodes: Nodes, levelIds?: string[]) =>
  reconcileSceneStructure({ nodes, levelIds, mintId }).nodes as Nodes
const on = (nodes: Nodes, levelId: string, type: string) =>
  Object.values(nodes).filter((node) => node.parentId === levelId && node.type === type)

const joint = (port: string, target: string, targetPort: string) => ({
  ...{ port, target, targetPort },
  mode: 'linked' as const,
})

/** A walled storey with a stair up to the next, whose roof one of its walls and its room follow. */
function house(): Nodes {
  const ring: [number, number][] = [
    [0, 0],
    [6, 0],
    [6, 4],
    [0, 4],
  ]
  const top = { target: 'roof_1', feature: 'underside', offset: 0 }
  const walls = ring.map((start, i) =>
    WallNode.parse({
      id: `wall_${i}`,
      parentId: 'level_0',
      start,
      end: ring[(i + 1) % 4],
      thickness: 0.2,
      ...(i === 0 ? { top, links: [joint('end', 'wall_1', 'start')] } : {}),
      ...(i === 1 ? { links: [joint('start', 'wall_0', 'end')] } : {}),
    }),
  )
  const list: AnyNode[] = [
    BuildingNode.parse({ id: 'building_1', children: ['level_0', 'level_1'] }),
    LevelNode.parse({
      id: 'level_0',
      parentId: 'building_1',
      level: 0,
      height: 3,
      children: [...walls.map((wall) => wall.id), 'stair_1'],
    }),
    LevelNode.parse({
      id: 'level_1',
      parentId: 'building_1',
      level: 1,
      height: 3,
      children: ['roof_1'],
    }),
    ...walls,
    StairNode.parse({
      id: 'stair_1',
      parentId: 'level_0',
      position: [3, 0, 2],
      fromLevelId: 'level_0',
      toLevelId: 'level_1',
    }),
    RoofNode.parse({
      id: 'roof_1',
      parentId: 'level_1',
      position: [3, 0, 2],
      children: ['rseg_1'],
    }),
    RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: 'roof_1',
      partOf: { assemblyId: 'roof_1', partId: 'rseg_1' },
      width: 7,
      depth: 5,
    }),
  ]
  const nodes = Object.fromEntries(list.map((node) => [node.id, node])) as Nodes
  return reconcile(nodes)
}

function linkedOver(nodes: Nodes, count: number) {
  const level = nodes['level_0' as AnyNodeId] as LevelNode
  const linked = buildLinkedLevelDuplicateOps({
    level,
    levels: Object.values(nodes).filter((node) => node.type === 'level'),
    parentBuildingId: 'building_1' as AnyNodeId,
    prototype: level,
    baseRotationDeg: 0,
    baseMirrorAxis: 'none',
    count,
    mirrorAxis: 'x',
  })
  const update = [...linked.updateOps, ...buildUnderLinkedLevelsOps(nodes, level, linked)]
  return {
    linked,
    after: applySceneChanges(nodes, { create: linked.createOps, update }) as Nodes,
  }
}

describe('linked storeys put over a storey', () => {
  test('its stair goes up to the first of them, and its walls let go of the roof over them', () => {
    const nodes = house()
    const { linked, after } = linkedOver(nodes, 3)
    const stair = after['stair_1' as AnyNodeId] as StairNode
    expect(stair.toLevelId).toBe(linked.newLevelId)
    expect(resolveStairTotalRise(stair, after)).toBeCloseTo(3, 6)
    expect((nodes['wall_0' as AnyNodeId] as WallNode).top?.target).toBe('roof_1')
    expect((after['wall_0' as AnyNodeId] as WallNode).top?.target).not.toBe('roof_1')
  })
})

describe('a linked storey given content of its own', () => {
  const nodes = linkedOver(house(), 1).after
  const level = Object.values(nodes).find(
    (node): node is LevelNode => node.type === 'level' && !!node.instanceOf,
  )!
  const { createOps, updateOps } = buildDetachLevelInstanceOps({
    nodes,
    level,
    prototype: nodes['level_0' as AnyNodeId] as LevelNode,
    rotationDeg: level.instanceOf!.rotationDeg ?? 0,
    mirrorAxis: level.instanceOf!.mirrorAxis ?? 'none',
  })
  const after = applySceneChanges(nodes, { create: createOps, update: updateOps }) as Nodes

  test('has one floor and one ceiling per room, and stays as it is when worked out again', () => {
    expect(on(after, level.id, 'wall')).toHaveLength(4)
    expect(on(after, level.id, 'zone')).toHaveLength(1)
    for (const kind of ['slab', 'ceiling'])
      expect(on(after, level.id, kind).length).toBe(on(after, 'level_0', kind).length)
    expect(on(after, level.id, 'ceiling')).toHaveLength(1)
    const again = reconcile(after, [level.id])
    for (const id of new Set([...Object.keys(after), ...Object.keys(again)]))
      expect(again[id as AnyNodeId]).toEqual(after[id as AnyNodeId])
  })

  test('keeps its walls joined to each other, not to the ones they are copies of', () => {
    const walls = on(after, level.id, 'wall') as WallNode[]
    const joined = walls.filter((wall) => wall.links.length > 0)
    expect(joined).toHaveLength(2)
    for (const wall of joined)
      expect(walls.map(({ id }) => id as string)).toContain(wall.links[0]!.target)
  })

  test('changes nothing of the other storeys', () => {
    for (const [id, node] of Object.entries(nodes))
      if (id !== level.id && node.type !== 'building') expect(after[id as AnyNodeId]).toEqual(node)
  })
})
