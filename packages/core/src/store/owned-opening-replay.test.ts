import { afterEach, expect, test } from 'bun:test'
import { createZone } from '../commands/structure/create-zone'
import { structureChangeBatch } from '../commands/structure/shared'
import {
  closeLiveScene,
  openLiveScene,
  settle,
  snapshotOf,
} from '../runtime/__fixtures__/live-scene'
import { reconcileSceneNodes } from '../runtime/scene-runtime'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ElevatorNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  StairNode,
  StairSegmentNode,
} from '../schema'
import { generateId } from '../schema/base'
import useScene, { clearSceneHistory } from './use-scene'

afterEach(closeLiveScene)
type Patch = Record<string, unknown>
const scene = () => useScene.getState()
const nodes = () => scene().nodes as Record<string, AnyNode>
const set = (id: string, data: Patch) => scene().updateNode(id as AnyNodeId, data as never)

/** Two storeys of one room each, joined by a straight stair or a lift at x = 3. */
async function house(owner: 'stair' | 'elevator', prepare = () => {}) {
  const building = BuildingNode.parse({ id: 'building_f', children: ['level_0', 'level_1'] })
  const levels = [0, 1].map((level) =>
    LevelNode.parse({ id: `level_${level}`, parentId: building.id, level, height: 3 }),
  )
  await openLiveScene(
    snapshotOf({
      nodes: Object.fromEntries([building, ...levels].map((node) => [node.id, node])),
      rootNodeIds: [building.id],
    }),
  )
  for (const { id } of levels)
    scene().applyNodeChanges(
      structureChangeBatch(
        createZone(nodes(), {
          levelId: id,
          polygon: [
            [0, 0],
            [8, 0],
            [8, 6],
            [0, 6],
          ],
          enclose: true,
          mintId: generateId,
        }).changes,
      ),
    )
  prepare()
  await settle()
  const span = { fromLevelId: 'level_0', toLevelId: 'level_1' }
  if (owner === 'elevator')
    scene().createNode(
      ElevatorNode.parse({
        id: 'elevator_way',
        parentId: building.id,
        position: [3, 0, 3],
        ...span,
      }),
      building.id,
    )
  else
    scene().createNodes([
      {
        node: StairNode.parse({
          id: 'stair_way',
          parentId: 'level_0',
          position: [3, 0, 1],
          stairType: 'straight',
          slabOpeningMode: 'destination',
          children: ['sseg_way'],
          ...span,
        }),
        parentId: 'level_0' as AnyNodeId,
      },
      {
        node: StairSegmentNode.parse({
          id: 'sseg_way',
          parentId: 'stair_way',
          segmentType: 'stair',
          width: 1,
          length: 3,
          height: 3,
          stepCount: 16,
        }),
        parentId: 'stair_way' as AnyNodeId,
      },
    ])
  await settle()
  clearSceneHistory()
}
const lower = () =>
  Object.values(nodes()).find((node) => node.type === 'zone' && node.parentId === 'level_0')!.id
const under = { target: 'roof_way', feature: 'underside', offset: 0 }
/** The lower room goes up to the roof over the house. */
function underRoof() {
  const id = 'roof_way' as AnyNodeId
  scene().createNodes([
    {
      node: RoofNode.parse({
        id,
        parentId: 'level_1',
        position: [4, 3, 3],
        children: ['rseg_way'],
      }),
      parentId: 'level_1' as AnyNodeId,
    },
    {
      node: RoofSegmentNode.parse({
        id: 'rseg_way',
        parentId: id,
        width: 9,
        depth: 7,
        wallHeight: 0.5,
      }),
      parentId: id,
    },
  ])
  set(lower(), { top: under })
}
/** Every hole: its surface, whose it says it is, and where along x it lies. */
const holes = (all = nodes()) =>
  Object.values(all).flatMap((node) => {
    if (node.type !== 'slab' && node.type !== 'ceiling') return []
    // What a room that goes up through the floor takes of it is not looked at here.
    const own = node.holeMetadata.map((entry) => !entry?.openingId?.includes('_room_'))
    const rings = node.holes.filter((_, i) => own[i] ?? true)
    const named = own.filter(Boolean)
    return rings.length + named.length
      ? [
          `${node.type}${node.parentId?.slice(-1)} ${rings.length}/${named.length} ${rings.map((ring) => ((Math.min(...ring.map(([x]) => x)) + Math.max(...ring.map(([x]) => x))) / 2).toFixed(1))}`,
        ]
      : []
  })
const cut = (x: string) => [`ceiling0 1/1 ${x}`, `slab1 1/1 ${x}`]
/** An edit made and settled in another editor, and taken in here. */
function peer(id: string, data: Patch) {
  const before = nodes()
  const after = reconcileSceneNodes(before, {
    ...before,
    [id]: { ...before[id], ...data } as AnyNode,
  } as never) as Record<string, AnyNode>
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) => {
    for (const node of Object.values(after))
      if (!before[node.id]) tx.createNode(node, node.parentId as AnyNodeId)
      else if (before[node.id] !== node) {
        const was = before[node.id] as unknown as Patch
        const changed = Object.entries(node).filter(
          ([key, value]) =>
            key !== 'children' && JSON.stringify(value) !== JSON.stringify(was[key]),
        )
        if (changed.length)
          tx.updateNode(node.id as AnyNodeId, Object.fromEntries(changed) as never)
      }
    for (const gone of Object.keys(before)) if (!after[gone]) tx.deleteNode(gone as AnyNodeId)
  })
}

for (const roofed of [false, true]) {
  const where = roofed ? ', the room below up to the roof' : ''
  /** Under a roof the lower room takes the whole floor above, so what cuts that shows once it is lower. */
  const expectCuts = async (expected: string[]) => {
    await settle()
    if (!roofed) return expect(holes().sort()).toEqual(expected)
    const ceilings = (list: string[]) => list.filter((hole) => hole.startsWith('ceiling'))
    expect(ceilings(holes())).toEqual(ceilings(expected))
    const { nodes: before } = scene()
    const lowered = reconcileSceneNodes(before, {
      ...before,
      [lower()]: { ...before[lower() as AnyNodeId], top: undefined },
    } as never)
    expect(holes(lowered as Record<string, AnyNode>).sort()).toEqual(expected)
  }
  test.each(['stair', 'elevator'] as const)(
    `undoing a move of a %s whose opening somebody closed since opens nothing${where}`,
    async (owner) => {
      await house(owner, roofed ? underRoof : undefined)
      const way = `${owner}_way`
      const z = owner === 'stair' ? 1 : 3
      await expectCuts(cut('3.0'))
      set(way, { position: [5, 0, z] })
      await expectCuts(cut('5.0'))
      peer(way, { slabOpeningMode: 'none' })
      await expectCuts([])
      const { undo, redo } = useScene.temporal.getState()
      undo()
      await expectCuts([])
      expect(nodes()[way]).toMatchObject({ position: [3, 0, z], slabOpeningMode: 'none' })
      redo()
      await expectCuts([])
    },
  )
  test(`undoing the close of a lift somebody moved since opens it where it stands${where}`, async () => {
    await house('elevator', roofed ? underRoof : undefined)
    const way = 'elevator_way'
    set(way, { slabOpeningMode: 'none' })
    await settle()
    peer(way, { position: [5, 0, 3] })
    await expectCuts([])
    const { undo, redo } = useScene.temporal.getState()
    undo()
    await expectCuts(cut('5.0'))
    redo()
    await expectCuts([])
    undo()
    await expectCuts(cut('5.0'))
  })
}

test('a stair is open in the ceiling of a room made lower, and in none it does not reach', async () => {
  await house('stair', () => {
    underRoof()
    set(lower(), { top: { value: 5 } })
  })
  const outlines = () =>
    JSON.stringify(
      Object.values(nodes()).flatMap((node) => (node.type === 'ceiling' ? node.holes : [])),
    )
  // The room itself opens the floor over it.
  expect(holes()).toEqual([])
  const steps: [string, Patch, boolean][] = [
    ['room', { top: { value: 2.9 } }, true],
    ['room', { top: { value: 2.4 } }, true],
    ['room', { top: { value: 5 } }, false],
    ['room', { top: under }, true],
    ['room', { top: { value: 5 } }, false],
    ['room', { top: { target: 'level_0', feature: 'top', offset: -0.2 } }, true],
    ['level_0', { height: 2.7 }, true],
    ['room', { top: undefined }, true],
  ]
  for (const [id, data, reached] of steps) {
    set(id === 'room' ? lower() : id, data)
    await settle()
    // Up to the roof the room is open to the storey above, as it is at 5 m.
    const expected = cut('3.0').filter((hole) => data.top !== under || hole.startsWith('ceiling'))
    expect([data, holes().sort()]).toEqual([data, reached ? expected : []])
    // An edit of the stair itself finds nothing left to cut.
    const found = outlines()
    set('stair_way', { name: JSON.stringify(data) })
    await settle()
    expect([data, outlines()]).toEqual([data, found])
  }
})
