import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  ColumnNode,
  clearSceneHistory,
  DuctSegmentNode,
  FenceNode,
  initializeWallLayout,
  LevelNode,
  nodeRegistry,
  PipeSegmentNode,
  registerNode,
  spatialGridManager,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useEditor, useFloorplanMode, useInteractionScope } from '@pascal-app/editor'
import { sfxEmitter } from '../../../editor/src/lib/sfx-bus'
import { beamDefinition } from '../beam/definition'
import { columnDefinition } from '../column/definition'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { fenceDefinition } from '../fence/definition'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { wallDefinition } from '../wall/definition'
import { linkedPortFixture } from './linked-ports'
import { planHandleDrag } from './plan-handle-drag'

// Someone else edits what a handle has in hand: what it shows comes back without the pointer
// moving, and a release never writes over what they changed.

const LEVEL = 'level_held'
const saved = { scene: useScene.getState(), editor: useEditor.getState() }
let restore: () => void
let said = 0
let stopHearing: () => void
let sounds: string[] = []
const hear = (name: string) => sounds.push(name)

beforeEach(() => {
  restore = nodeRegistry._snapshot()
  for (const def of [
    beamDefinition,
    columnDefinition,
    ductSegmentDefinition,
    fenceDefinition,
    pipeSegmentDefinition,
    wallDefinition,
  ])
    registerNode(def as never)
  useEditor.setState(({ snappingModeByContext: modes }) => ({
    snappingModeByContext: Object.fromEntries(
      Object.keys(modes).map((key) => [key, 'off']),
    ) as typeof modes,
  }))
  said = 0
  stopHearing = useFloorplanMode.subscribe(({ notice }, was) => {
    if (notice && notice !== was.notice) said++
  })
  sounds = []
  sfxEmitter.on('*', hear as never)
})
afterEach(() => {
  sfxEmitter.off('*', hear as never)
  stopHearing()
  useFloorplanMode.getState().dismissNotice()
  useScene.document.transient.clearAll()
  useLiveNodeOverrides.getState().clearAll()
  useInteractionScope.getState().end()
  spatialGridManager.clear()
  restore()
  useScene.setState(saved.scene)
  useEditor.setState(saved.editor)
})

type Point = [number, number]
const on = { parentId: LEVEL }
const fence = (id: string, start: Point, end: Point) =>
  FenceNode.parse({ ...on, id: `fence_${id}`, start, end })
const wall = (id: string, start: Point, end: Point) =>
  WallNode.parse({ ...on, id: `wall_${id}`, start, end, thickness: 0.2 })
const now = (id: string) => useScene.getState().nodes[id as AnyNodeId] as Record<string, any>
const shown = (id: string) => useLiveNodeOverrides.getState().get(id as AnyNodeId)
const steps = () => useScene.temporal.getState().pastStates.length
const peer = (...updates: [string, Record<string, unknown>][]) =>
  void useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNodes(updates.map(([id, data]) => ({ id: id as AnyNodeId, data }))),
  )

function seed(...nodes: AnyNode[]) {
  initializeWallLayout(nodes.filter((node): node is WallNode => node.type === 'wall'))
  const levels = [LEVEL, 'level_other'].map((id) =>
    LevelNode.parse({
      id,
      children: nodes.filter(({ parentId }) => parentId === id).map(({ id }) => id),
    }),
  )
  const all = Object.fromEntries([...levels, ...nodes].map((node) => [node.id, node]))
  useScene.setState({
    nodes: linkedPortFixture(all),
    rootNodeIds: levels.map(({ id }) => id),
    readOnly: false,
  } as never)
  clearSceneHistory()
}

const ended = () => {
  expect(useInteractionScope.getState().scope.kind).toBe('idle')
  expect([...useScene.document.transient.entries()]).toHaveLength(0)
}
/** The release wrote nothing, and said so once. */
const refused = () => {
  expect(steps()).toBe(0)
  expect(said).toBe(1)
  expect(sounds).not.toContain('sfx:item-place')
  ended()
}

test.each([
  ['fence', (id: string) => fence(id, [0, 0], [4, 0])],
  ['beam', (id: string) => BeamNode.parse({ ...on, id: `beam_${id}`, start: [0, 0], end: [4, 0] })],
  ['wall', (id: string) => wall(id, [0, 0], [4, 0])],
])('a %s end: shown again after their edit, and both are kept', async (kind, make) => {
  const id = `${kind}_a`
  seed(make('a'))
  const drag = planHandleDrag(id, 'end', [4, 0])
  drag.move([5, 1])
  const before = shown(id)
  expect(before?.end).toEqual([5, 1])
  peer([id, { name: 'Theirs' }])
  await Promise.resolve()
  expect(shown(id)?.end).toEqual([5, 1])
  drag.release()
  expect(now(id)).toMatchObject({ end: [5, 1], name: 'Theirs' })
  expect(steps()).toBe(1)
  expect(said).toBe(0)
  ended()
})

test.each([
  ['at once', false],
  ['after it was shown again', true],
] as const)('an end they moved too is theirs, let go %s', async (_, late) => {
  seed(fence('a', [0, 0], [4, 0]))
  const drag = planHandleDrag('fence_a', 'end', [4, 0])
  drag.move([5, 1])
  peer(['fence_a', { end: [9, 0] }])
  if (late) {
    await Promise.resolve()
    drag.move([5, 1.5])
  }
  drag.release()
  drag.release()
  expect(now('fence_a').end).toEqual([9, 0])
  refused()
  const again = planHandleDrag('fence_a', 'end', [9, 0])
  again.move([8, 1])
  again.release()
  expect(now('fence_a').end).toEqual([8, 1])
})

test('a size they set too is theirs', () => {
  seed(ColumnNode.parse({ ...on, id: 'column_a', radius: 0.3 }))
  const drag = planHandleDrag('column_a', 'radius', [0.3, 0])
  drag.move([0.6, 0])
  expect(shown('column_a')?.radius).toBeCloseTo(0.6)
  peer(['column_a', { radius: 0.9 }])
  drag.release()
  expect(now('column_a').radius).toBe(0.9)
  refused()
})

describe.each([
  ['duct', DuctSegmentNode, ductSegmentDefinition],
  ['pipe', PipeSegmentNode, pipeSegmentDefinition],
] as const)('%s runs joined at an end', (kind, schema, definition) => {
  const run = (id: string, path: number[][]) =>
    schema.parse({
      ...definition.defaults(),
      ...on,
      id: `${kind}-segment_${id}`,
      path,
    }) as AnyNode
  const [a, b] = [`${kind}-segment_a`, `${kind}-segment_b`]
  const open = () => {
    seed(
      run('a', [
        [-2, 1, 0],
        [0, 1, 0],
      ]),
      run('b', [
        [0, 1, 0],
        [2, 1, 0],
      ]),
    )
    const drag = planHandleDrag(a, 'path.1', [0, 0])
    drag.move([1, 0])
    expect(shown(b)?.path).toBeDefined()
    return drag
  }

  test('their name for the other run is kept, and it still follows', async () => {
    const drag = open()
    peer([b, { name: 'Theirs' }])
    await Promise.resolve()
    expect(shown(b)?.path).toBeDefined()
    drag.release()
    expect(now(b).name).toBe('Theirs')
    expect(now(b).path[0][0]).toBeCloseTo(1, 4)
    expect(now(a).path[1][0]).toBeCloseTo(1, 4)
    expect(steps()).toBe(1)
    expect(said).toBe(0)
  })

  test('the joined end they moved is theirs, and the run in hand stays too', () => {
    const drag = open()
    const theirs = [
      [0, 1, 3],
      [2, 1, 0],
    ]
    peer([b, { path: theirs }])
    drag.release()
    expect(now(b).path).toEqual(theirs)
    expect(now(a).path[1]).toEqual([0, 1, 0])
    refused()
  })
})

test('a wall whose far end they draw out and join to another stays in hand', async () => {
  seed(wall('a', [0, 0], [6, 0]))
  const drag = planHandleDrag('wall_a', 'start', [0, 0])
  drag.move([0, 1])
  const link = (port: string, target: string, targetPort: string) => ({
    links: [{ port, target, targetPort, mode: 'linked' }],
  })
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) => {
    const other = { ...wall('b', [7, 0], [7, 4]), ...link('start', 'wall_a', 'end') }
    tx.createNode(other as AnyNode, LEVEL as AnyNodeId)
    tx.updateNode(
      'wall_a' as AnyNodeId,
      {
        ...link('end', 'wall_b', 'start'),
        end: [7, 0],
      } as never,
    )
  })
  await Promise.resolve()
  drag.release()
  expect(now('wall_a')).toMatchObject({ start: [0, 1], end: [7, 0] })
  expect(now('wall_a').links).toHaveLength(1)
  expect(said).toBe(0)
})

test('an end they put to the same place is no conflict', () => {
  seed(fence('a', [0, 0], [4, 0]))
  const drag = planHandleDrag('fence_a', 'end', [4, 0])
  drag.move([5, 1])
  peer(['fence_a', { end: [5, 1] }])
  drag.release()
  expect(now('fence_a').end).toEqual([5, 1])
  expect(said).toBe(0)
  ended()
})

test('put on another storey by them, it leaves the hand', () => {
  seed(fence('a', [0, 0], [4, 0]))
  const drag = planHandleDrag('fence_a', 'end', [4, 0])
  drag.move([5, 1])
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.reparentNode('fence_a' as AnyNodeId, 'level_other' as AnyNodeId),
  )
  ended()
  drag.release()
  expect(now('fence_a')).toMatchObject({ end: [4, 0], parentId: 'level_other' })
  refused()
})

test('deleted by them, it stays deleted', async () => {
  seed(fence('a', [0, 0], [4, 0]))
  const drag = planHandleDrag('fence_a', 'end', [4, 0])
  drag.move([5, 1])
  useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.deleteNode('fence_a' as AnyNodeId),
  )
  await Promise.resolve()
  drag.release()
  expect(now('fence_a')).toBeUndefined()
  expect(steps()).toBe(0)
  ended()
})

test('what they change and take back is no change', async () => {
  seed(fence('a', [0, 0], [4, 0]))
  const drag = planHandleDrag('fence_a', 'end', [4, 0])
  drag.move([5, 1])
  peer(['fence_a', { end: [9, 0] }])
  await Promise.resolve()
  peer(['fence_a', { end: [4, 0] }])
  drag.release()
  expect(now('fence_a').end).toEqual([5, 1])
  expect(steps()).toBe(1)
  await useScene.temporal.getState().undo()
  expect(now('fence_a').end).toEqual([4, 0])
  await useScene.temporal.getState().redo()
  expect(now('fence_a').end).toEqual([5, 1])
})

test("Escape takes back this drag's own preview alone, for good", async () => {
  seed(fence('a', [0, 0], [4, 0]), fence('b', [0, 3], [4, 3]))
  const { transient } = useScene.document
  transient.publish('another hand', { overrides: { fence_b: { end: [5, 3] } } })
  const drag = planHandleDrag('fence_a', 'end', [4, 0])
  drag.move([5, 1])
  peer(['fence_a', { name: 'Theirs' }])
  drag.escape()
  peer(['fence_a', { name: 'Theirs too' }])
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect([...transient.entries()].map(([owner]) => owner)).toEqual(['another hand'])
  expect(shown('fence_b')?.end).toEqual([5, 3])
  expect(shown('fence_a')).toBeUndefined()
  expect(now('fence_a').end).toEqual([4, 0])
  expect(steps()).toBe(0)
})
