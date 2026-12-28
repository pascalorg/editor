import { afterEach, describe, expect, test } from 'bun:test'
import { addLevel, duplicateLevel } from '../agent-operations'
import { computeRoomVolume } from '../lib/room-volume'
import {
  closeLiveScene,
  openLiveScene,
  settle,
  snapshotOf,
} from '../runtime/__fixtures__/live-scene'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  WallNode,
  type ZoneNode,
} from '../schema'
import useScene from '../store/use-scene'

const roofTop = { target: 'roof_1', feature: 'underside', offset: 0 }
const nodes = () => useScene.getState().nodes
const rooms = (levelId: string) =>
  Object.values(nodes()).filter(
    (node): node is ZoneNode => node.type === 'zone' && node.parentId === levelId,
  )
const height = (room: ZoneNode) => computeRoomVolume(room, nodes())?.maxClearHeight
const wall = (id: string, start: [number, number], end: [number, number]) => ({
  node: WallNode.parse({ id, start, end, thickness: 0.1 }) as AnyNode,
  parentId: 'level_0' as AnyNodeId,
})
const edit = async (id: string, data: object) => {
  useScene.getState().updateNode(id as AnyNodeId, data as Partial<AnyNode>)
  await settle()
}

/** An 8 × 6 m gable on its own level, over a storey whose one room follows it. */
async function house() {
  const under = (id: string, ...children: string[]) => ({ parentId: id, children })
  const list = [
    { ...BuildingNode.parse({ id: 'building_1' }), children: ['level_0', 'level_1'] },
    { ...LevelNode.parse({ id: 'level_0', level: 0, height: 2.7 }), ...under('building_1') },
    {
      ...LevelNode.parse({ id: 'level_1', level: 1, height: 3, metadata: { role: 'roof' } }),
      ...under('building_1', 'roof_1'),
    },
    { ...RoofNode.parse({ id: 'roof_1' }), ...under('level_1', 'rseg_1') },
    {
      ...RoofSegmentNode.parse({
        ...{ id: 'rseg_1', roofType: 'gable', width: 8, depth: 6, pitch: 30, wallHeight: 0 },
      }),
      ...under('roof_1'),
    },
  ]
  await openLiveScene(
    snapshotOf({
      nodes: Object.fromEntries(list.map((node) => [node.id, node])),
      rootNodeIds: ['building_1'],
    }),
  )
  useScene
    .getState()
    .createNodes([
      wall('wall_0', [-4, -3], [4, -3]),
      wall('wall_1', [4, -3], [4, 3]),
      wall('wall_2', [4, 3], [-4, 3]),
      wall('wall_3', [-4, 3], [-4, -3]),
    ])
  await settle()
  const [room] = rooms('level_0')
  await edit(room!.id, { top: roofTop })
  expect(height(rooms('level_0')[0]!)).toBeCloseTo(4.38, 2)
  return room!.id
}

const run = async ({ changes }: { changes: unknown }) => {
  useScene.getState().applyNodeChanges(changes as never)
  await settle()
}
const off =
  'The roof stands over another storey now: a room attached to it is back at the top of its own storey.'

afterEach(closeLiveScene)

describe('a room that follows a roof', () => {
  test('is left at its storey by a copy put above it, which takes the roof', async () => {
    await house()
    const before = nodes()
    const plan = duplicateLevel(before, { levelId: 'level_0' }, {} as never) as never as {
      changes: unknown
      result: { newLevelId: string; notes: string[] }
    }
    await run(plan)
    expect(plan.result.notes).toEqual([off])
    const [lower] = rooms('level_0')
    const [upper] = rooms(plan.result.newLevelId)
    expect(lower!.top).toBeUndefined()
    expect(height(lower!)).toBeLessThan(2.7)
    expect(upper!.top).toMatchObject(roofTop)
    expect(height(upper!)).toBeCloseTo(4.38, 2)
    useScene.temporal.getState().undo()
    await settle()
    expect(rooms('level_0')[0]!.top).toMatchObject(roofTop)
  })

  test('keeps it over a copy put below, which has the top of its own storey', async () => {
    await house()
    const plan = duplicateLevel(
      nodes(),
      { levelId: 'level_0', position: 'below' } as never,
      {} as never,
    ) as never as { changes: unknown; result: { newLevelId: string } }
    await run(plan)
    expect(rooms('level_0')[0]!.top).toMatchObject(roofTop)
    expect(height(rooms('level_0')[0]!)).toBeCloseTo(4.38, 2)
    expect(rooms(plan.result.newLevelId)[0]!.top).toBeUndefined()
  })

  test('is left at its storey by an empty one added over it', async () => {
    await house()
    const plan = addLevel(nodes(), {}, {} as never) as never as {
      changes: unknown
      result: { message: string }
    }
    expect(plan.result.message).toContain(off)
    await run(plan)
    expect(rooms('level_0')[0]!.top).toBeUndefined()
  })

  test('is divided where the roof comes down to the floor, and both halves follow it', async () => {
    const id = await house()
    await edit('roof_1', { position: [0, -3.5, 0] })
    expect(height(nodes()[id as AnyNodeId] as ZoneNode)).toBeGreaterThan(0)
    useScene.getState().createNodes([wall('wall_mid', [-4, 2], [4, 2])])
    await settle()
    const heights = () => rooms('level_0').map((room) => height(room)!)
    expect(rooms('level_0').map((room) => room.top)).toEqual([roofTop, roofTop] as never)
    expect(Math.min(...heights())).toBe(0)
    await edit('roof_1', { position: [0, 0, 0] })
    expect(Math.min(...heights())).toBeGreaterThan(2)
  })

  test.each(['undone', 'made again in one edit'])(
    'reaches it through a storey between, its own storey deleted and %s',
    async (way) => {
      const id = await house()
      await run(addLevel(nodes(), {}, {} as never) as never)
      await edit(id, { top: roofTop })
      const before = structuredClone(nodes())
      expect(before[id as AnyNodeId]).toMatchObject({ top: roofTop })
      useScene.getState().deleteNode('level_0' as AnyNodeId)
      await settle()
      if (way === 'undone') useScene.temporal.getState().undo()
      else
        useScene.getState().createNodes(
          Object.values(before)
            .filter((node) => !nodes()[node.id])
            .map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
        )
      await settle()
      expect(nodes()[id as AnyNodeId]).toEqual(before[id as AnyNodeId])
      if (way === 'undone') expect(nodes()).toEqual(before)
      await openLiveScene(snapshotOf({ nodes: nodes(), rootNodeIds: ['building_1'] }))
      expect(nodes()[id as AnyNodeId]).toEqual(before[id as AnyNodeId])
    },
  )
})
