import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BeamNode,
  ColumnNode,
  emitter,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  StairNode,
  StairSegmentNode,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  getMovingNode,
  rebasePatch,
  useEditor,
  useFloorplanMode,
  usePlacementPreview,
} from '@pascal-app/editor'
import { act } from '@react-three/test-renderer'
import { planHandleDescriptors } from '../../../editor/src/components/editor-2d/floorplan-handle-layer'
import { startPlanHandleDrag } from '../../../editor/src/lib/floorplan/plan-handle-drag'
import { flipWindow } from '../window/flip'
import { installEditorScene, level, planPointer, Scene, seed, select } from './editor-scene'
import { mountCompiled as mount, settle } from './harness'

// Two people in one scene: while one has a node in hand, the other edits or deletes it. One kind
// for each placement family, picked up with Move and put down with a click.

installEditorScene()

type Case = {
  family: string
  nodes: () => AnyNode[]
  id: string
  /** What the other person changes, and what the move itself must end up with. */
  theirs: Record<string, unknown>
  moved: (node: Record<string, any>) => unknown
  view: '2d' | '3d'
}

const square = (x: number): [number, number][] => [
  [x, 0],
  [x + 4, 0],
  [x + 4, 4],
  [x, 4],
]

const cases: Case[] = [
  {
    family: 'place-on-surface',
    nodes: () => [
      StairNode.parse({
        id: 'stair_c',
        parentId: level.id,
        position: [0, 0, 0],
        railingMode: 'left',
        children: ['sseg_c'],
      }),
      StairSegmentNode.parse({ id: 'sseg_c', parentId: 'stair_c', length: 3, height: 3 }),
    ],
    id: 'stair_c',
    theirs: { railingMode: 'both' },
    moved: (node) => node.position[0] > 1,
    view: '3d',
  },
  {
    family: 'hosted-opening',
    nodes: () => [
      WallNode.parse({
        id: 'wall_c',
        parentId: level.id,
        start: [0, 0],
        end: [8, 0],
        height: 3,
      }),
      WindowNode.parse({
        id: 'window_c',
        parentId: 'wall_c',
        wallId: 'wall_c',
        position: [2, 1.5, 0],
        side: 'front',
        frameThickness: 0.05,
      }),
    ],
    id: 'window_c',
    theirs: { frameThickness: 0.09 },
    moved: (node) => node.position[0] > 3,
    view: '2d',
  },
  {
    family: 'draw-area',
    nodes: () => [
      SlabNode.parse({ id: 'slab_c', parentId: level.id, polygon: square(0), elevation: 0.1 }),
    ],
    id: 'slab_c',
    theirs: { polygon: [...square(0).slice(0, 2), [4, 6], [0, 6]] },
    // Their longer outline, moved.
    moved: (node) =>
      node.polygon[0][0] > 1 && Math.abs(node.polygon[2][1] - node.polygon[1][1] - 6) < 1e-6,
    view: '3d',
  },
  {
    family: 'draw-area with its own grip',
    nodes: () => [
      RoofNode.parse({ id: 'roof_c', parentId: level.id, position: [0, 0, 0] }),
      RoofSegmentNode.parse({ id: 'rseg_c', parentId: 'roof_c', width: 4, depth: 4 }),
    ],
    id: 'roof_c',
    theirs: { name: 'Barn' },
    moved: (node) => node.position[0] > 1,
    view: '3d',
  },
  {
    family: 'draw-along-path',
    nodes: () => [BeamNode.parse({ id: 'beam_c', parentId: level.id, start: [0, 0], end: [4, 0] })],
    id: 'beam_c',
    theirs: { width: 0.31 },
    moved: (node) => node.start[0] > 1,
    view: '3d',
  },
]

const now = (id: string) => useScene.getState().nodes[id as AnyNodeId] as Record<string, any>
const peer = (write: () => void) => act(async () => write())

for (const entry of cases) {
  const send = async (x: number, z: number, click = false) => {
    if (entry.view === '2d') return planPointer(x, z, click)
    await act(async () =>
      emitter.emit(click ? 'grid:click' : 'grid:move', {
        position: [x, 0, z],
        localPosition: [x, 0, z],
        nativeEvent: { altKey: true },
      } as never),
    )
  }
  const pickUp = async () => {
    seed(entry.nodes())
    select(now(entry.id) as AnyNode, entry.view)
    const renderer = await mount(<Scene />)
    await settle(renderer)
    await act(async () => useEditor.getState().setMovingNode(now(entry.id) as never))
    await settle(renderer)
    await send(entry.view === '2d' ? 2 : 0, 0)
    await send(entry.view === '2d' ? 4 : 2, 0)
    await settle(renderer)
    useScene.temporal.getState().clear()
    return renderer
  }

  for (const late of [false, true])
    test(`${entry.family}: what someone else changes ${late ? 'just before the release' : 'mid-move'} is kept`, async () => {
      const renderer = await pickUp()
      await peer(() =>
        useScene.getState().updateNode(entry.id as AnyNodeId, structuredClone(entry.theirs)),
      )
      if (!late) await send(entry.view === '2d' ? 4.5 : 2.5, 0)
      await send(entry.view === '2d' ? 4.5 : 2.5, 0, true)
      await settle(renderer)
      expect(getMovingNode()).toBeNull()
      const after = now(entry.id)
      expect(entry.moved(after)).toBe(true)
      if (!('polygon' in entry.theirs)) expect(after).toMatchObject(entry.theirs)
      await renderer.unmount()
    })

  test(`${entry.family}: what someone else changes mid-move does not take it off the screen`, async () => {
    const renderer = await pickUp()
    const { transient } = useScene.document
    const shown = () => {
      const { transforms, overrides } = transient.proposed()
      return !!(transforms?.[entry.id] ?? overrides?.[entry.id])
    }
    expect(shown()).toBe(true)
    await peer(() =>
      useScene.getState().updateNode(entry.id as AnyNodeId, structuredClone(entry.theirs)),
    )
    expect(shown()).toBe(true)
    await renderer.unmount()
    expect(shown()).toBe(false)
  })

  test(`${entry.family}: one that someone else deletes leaves the hand and stays deleted`, async () => {
    const renderer = await pickUp()
    await peer(() => useScene.getState().deleteNode(entry.id as AnyNodeId))
    await send(entry.view === '2d' ? 4.5 : 2.5, 0)
    await send(entry.view === '2d' ? 4.5 : 2.5, 0, true)
    await settle(renderer)
    expect(getMovingNode()).toBeNull()
    expect(now(entry.id)).toBeUndefined()
    expect(usePlacementPreview.getState().node).toBeNull()
    expect(useLiveTransforms.getState().get(entry.id as AnyNodeId)).toBeUndefined()
    expect(useLiveNodeOverrides.getState().get(entry.id as AnyNodeId)).toBeUndefined()
    await renderer.unmount()
  })
}

test('a window someone else turns round mid-move is put down turned round', async () => {
  const entry = cases[1]!
  seed(entry.nodes())
  select(now(entry.id) as AnyNode, '2d')
  const renderer = await mount(<Scene />)
  await settle(renderer)
  await act(async () => useEditor.getState().setMovingNode(now(entry.id) as never))
  await settle(renderer)
  await planPointer(2, 0)
  await planPointer(4, 0)
  await peer(() => flipWindow(entry.id as AnyNodeId))
  const { side, rotation } = now(entry.id)
  await planPointer(4, 0, true)
  await settle(renderer)
  expect(getMovingNode()).toBeNull()
  expect(now(entry.id)).toMatchObject({ side, rotation })
  expect(now(entry.id).position[0]).toBeCloseTo(4)
  expect(rotation[1]).toBeCloseTo(Math.PI)
  await renderer.unmount()
})

test('a drawn line someone else moves goes on from where they put it, onto the grid', async () => {
  const beam = cases[4]!
  seed(beam.nodes())
  select(now(beam.id) as AnyNode, '3d')
  const renderer = await mount(<Scene />)
  await settle(renderer)
  await act(async () => useEditor.getState().setMovingNode(now(beam.id) as never))
  await settle(renderer)
  const send = (type: 'grid:move' | 'grid:click', x: number) =>
    act(async () =>
      emitter.emit(type, {
        position: [x, 0, 0],
        localPosition: [x, 0, 0],
        nativeEvent: { altKey: true },
      } as never),
    )
  await send('grid:move', 0)
  await send('grid:move', 2)
  await peer(() =>
    useScene.getState().updateNode(beam.id as AnyNodeId, { start: [0, 3], end: [4, 3] } as never),
  )
  await send('grid:move', 2)
  await send('grid:click', 2)
  await settle(renderer)
  expect(now(beam.id)).toMatchObject({ start: [2, 3], end: [6, 3] })
  await renderer.unmount()
})

test('a drawn line someone else puts on another storey leaves the hand, where they put it', async () => {
  const beam = cases[4]!
  const other = LevelNode.parse({ id: 'level_theirs', parentId: level.parentId, level: 1 })
  seed([...beam.nodes(), other])
  select(now(beam.id) as AnyNode, '3d')
  const renderer = await mount(<Scene />)
  await settle(renderer)
  await act(async () => useEditor.getState().setMovingNode(now(beam.id) as never))
  await settle(renderer)
  await act(async () => {
    for (const x of [0, 2])
      emitter.emit('grid:move', { position: [x, 0, 0], localPosition: [x, 0, 0] } as never)
  })
  await peer(() =>
    useScene.document.transact({ origin: 'host', history: 'ignore' }, (tx) =>
      tx.reparentNode(beam.id as AnyNodeId, other.id),
    ),
  )
  await settle(renderer)
  expect(getMovingNode()).toBeNull()
  expect(now(beam.id)).toMatchObject({ parentId: other.id, start: [0, 0] })
  expect(useFloorplanMode.getState().notice?.message).toContain('Someone else')
  useFloorplanMode.getState().dismissNotice()
  await renderer.unmount()
})

// Handles run through one runner in both views: every plan handle of one kind per handle family.
const handleKinds: Record<string, () => AnyNode[]> = {
  stair_c: cases[0]!.nodes,
  sseg_c: cases[0]!.nodes,
  window_c: cases[1]!.nodes,
  wall_c: cases[1]!.nodes,
  roof_c: cases[3]!.nodes,
  rseg_c: cases[3]!.nodes,
  beam_c: cases[4]!.nodes,
  column_c: () => [ColumnNode.parse({ id: 'column_c', parentId: level.id })],
}

for (const [id, nodes] of Object.entries(handleKinds)) {
  const modifiers = { altKey: false, shiftKey: false, ctrlKey: false, metaKey: false }
  /** Drags each of the node's plan handles in turn, on a fresh scene, with `peer` cutting in. */
  const eachHandle = (cutIn: () => void, check: (before: AnyNode, dragged: boolean) => void) => {
    let count = 0
    for (let index = 0; ; index++) {
      seed(nodes().map((node) => ({ ...node, name: 'Before' }) as AnyNode))
      select(now(id) as AnyNode, '2d')
      const node = now(id) as AnyNode
      const descriptor = planHandleDescriptors(node, false)[index]
      if (!descriptor) break
      const gesture = startPlanHandleDrag({
        descriptor,
        nodeId: id as AnyNodeId,
        levelId: level.id,
        planPoint: [1, 1],
        modifiers,
      })
      if (!gesture) continue
      gesture.preview({ planPoint: [1.6, -1.9], modifiers })
      cutIn()
      const dragged = gesture.active
      gesture.commit()
      check(node, dragged)
      count++
    }
    expect(count).toBeGreaterThan(0)
  }

  test(`the handles of ${id} keep what someone else changes during the drag`, () => {
    let changed = 0
    eachHandle(
      () => useScene.getState().updateNode(id as AnyNodeId, { name: 'Theirs' }),
      (before) => {
        const { name, ...after } = now(id)
        const { name: _, ...start } = before as Record<string, any>
        expect(name).toBe('Theirs')
        if (JSON.stringify(after) !== JSON.stringify(start)) changed++
      },
    )
    // The drag itself still landed.
    expect(changed).toBeGreaterThan(0)
  })

  test(`the handles of ${id} let go of what someone else deletes`, () => {
    eachHandle(
      () => useScene.getState().deleteNode(id as AnyNodeId),
      (_, dragged) => {
        expect(dragged).toBe(false)
        expect(now(id)).toBeUndefined()
        expect(useLiveNodeOverrides.getState().get(id as AnyNodeId)).toBeUndefined()
      },
    )
  })
}

test('two people edit one record: each keeps their own key', () => {
  const base = { id: 'procedural-item_x', type: 'procedural-item' }
  const start = { ...base, parameters: { width: 1, depth: 1 } } as never
  const theirs = { ...base, parameters: { width: 1, depth: 2 } } as never
  expect(rebasePatch(start, { parameters: { width: 3, depth: 1 } } as never, theirs)).toEqual({
    parameters: { width: 3, depth: 2 },
  } as never)
})
