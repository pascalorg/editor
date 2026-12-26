import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ColumnNode,
  DoorNode,
  FenceNode,
  initializeWallLayout,
  RoofNode,
  RoofSegmentNode,
  type SceneMaterial,
  SlabNode,
  StairNode,
  subscribeSceneCommits,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { getMovingNode, useEditor, useFloorplanMode, useInteractionScope } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { duplicateNodeAndPickUp } from '../../../editor/src/components/editor/duplicate-node'
import {
  duplicateSelectionAndPickUp,
  pasteSelectionAndPickUp,
} from '../../../editor/src/components/editor/group-actions'
import { runHistoryShortcut } from '../../../editor/src/hooks/use-keyboard'
import { liveGestureKinds } from '../../../editor/src/lib/gesture-lifecycle'
import { runRedo, runUndo } from '../../../editor/src/lib/history'
import { putAway } from '../../../editor/src/lib/in-hand'
import { getSavedSceneDocument } from '../../../editor/src/lib/scene'
import { copySelectedNodesToEditorClipboard } from '../../../editor/src/lib/scene-clipboard'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'

// One thing is in hand at a time. Whatever comes next, by whatever way, first puts away what was,
// and undo by whatever way puts it away and does nothing else.

type Mode = '2d' | '3d'
const id = (name: string) => name as AnyNodeId
const WALLS = ['wall_s', 'wall_e', 'wall_n', 'wall_w']
const marble = {
  id: 'mat_marble',
  name: 'Marble',
  material: { properties: { color: '#cccccc' } },
} as unknown as SceneMaterial

const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const steps = () => useScene.temporal.getState().pastStates.length
const select = (...ids: string[]) =>
  useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids.map(id) })
/** What a save writes; an order of children that only follows them is no difference. */
const saved = () => {
  const { nodes, materials, collections } = getSavedSceneDocument()
  return structuredClone({ nodes, materials, collections })
}
/** Children no node of the save is. */
const dangling = () => {
  const { nodes } = getSavedSceneDocument()
  return Object.values(nodes).flatMap((node) =>
    ((node as { children?: AnyNodeId[] }).children ?? []).filter((child) => !nodes[child]),
  )
}

let view: DrawnView | null = null
let stop = () => {}
const clips: Record<string, string> = {}
let clipboard = ''
const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
beforeEach(() => {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      userAgent: '',
      platform: '',
      clipboard: {
        readText: async () => clipboard,
        writeText: async (text: string) => {
          clipboard = text
        },
      },
    },
  })
})
afterEach(async () => {
  await view?.close()
  view = null
  stop()
  stop = () => {}
  useLiveNodeOverrides.getState().clearAll()
  useFloorplanMode.getState().dismissNotice()
  if (navigatorBefore) Object.defineProperty(globalThis, 'navigator', navigatorBefore)
})
installEditorScene()

async function house(mode: Mode) {
  const wall = (name: string, start: [number, number], end: [number, number]) =>
    WallNode.parse({
      id: `wall_${name}`,
      parentId: level.id,
      start,
      end,
      slots: { interior: 'scene:mat_marble' },
    })
  storey([], mode)
  stop = detectRooms()
  const walls = [
    wall('s', [0, 0], [4, 0]),
    wall('e', [4, 0], [4, 4]),
    wall('n', [4, 4], [0, 4]),
    wall('w', [0, 4], [0, 0]),
  ]
  initializeWallLayout(walls)
  const opening = { wallId: 'wall_s', parentId: 'wall_s', position: [2, 1.05, 0] }
  await act(async () => {
    const scene = useScene.getState()
    scene.addSceneMaterial(marble)
    scene.applyNodeChanges({
      create: walls.map((node) => ({ node, parentId: level.id as AnyNodeId })),
    })
    scene.createNodes([
      { node: DoorNode.parse({ id: 'door_a', ...opening }), parentId: id('wall_s') },
      {
        node: WindowNode.parse({
          id: 'window_a',
          ...opening,
          wallId: 'wall_n',
          parentId: 'wall_n',
        }),
        parentId: id('wall_n'),
      },
      {
        node: ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [8, 0, 8] }),
        parentId: level.id as AnyNodeId,
      },
      {
        node: StairNode.parse({ id: 'stair_a', parentId: level.id, position: [8, 0, -8] }),
        parentId: level.id as AnyNodeId,
      },
      {
        node: RoofNode.parse({ id: 'roof_a', parentId: level.id, position: [-8, 0, -8] }),
        parentId: level.id as AnyNodeId,
      },
      {
        node: RoofSegmentNode.parse({ id: 'rseg_a', parentId: 'roof_a' }),
        parentId: id('roof_a'),
      },
    ])
  })
  for (const [name, ids] of Object.entries({
    walls: WALLS,
    door: ['door_a'],
    window: ['window_a'],
  })) {
    copySelectedNodesToEditorClipboard(ids.map(id))
    clips[name] = clipboard
  }
  // The material comes with a paste only: here the walls are bare.
  await act(async () => {
    const scene = useScene.getState()
    scene.updateNodes(WALLS.map((wall) => ({ id: id(wall), data: { slots: {} } as never })))
    scene.removeSceneMaterial(marble.id as never)
    scene.createCollection('Outside', WALLS.map(id))
    scene.updateNode(id('column_a'), { name: 'Named last' })
  })
  view = await openView(mode)
}

const paste = async (clip: string) => {
  clipboard = clips[clip]!
  await pasteSelectionAndPickUp()
}
/** Every way to take up something new. */
const PICK_UP: Record<string, () => unknown> = {
  'a room duplicated': () => {
    select(...WALLS)
    duplicateSelectionAndPickUp()
  },
  'a room pasted': () => paste('walls'),
  'a door pasted': () => paste('door'),
  'a window pasted': () => paste('window'),
  'a door duplicated': () => duplicateNodeAndPickUp(nodes().door_a!),
  'a column duplicated': () => duplicateNodeAndPickUp(nodes().column_a!),
  'a stair duplicated': () => duplicateNodeAndPickUp(nodes().stair_a!),
  'a roof duplicated': () => duplicateNodeAndPickUp(nodes().roof_a!),
  'a room by its floor': () =>
    duplicateNodeAndPickUp(Object.values(nodes()).find(({ type }) => type === 'zone')!),
}
const ALSO = {
  slab_a: SlabNode.parse({
    id: 'slab_a',
    parentId: level.id,
    polygon: [
      [-9, 5],
      [-7, 5],
      [-7, 7],
      [-9, 7],
    ],
  }),
  fence_a: FenceNode.parse({ id: 'fence_a', parentId: level.id, start: [-9, 2], end: [-7, 2] }),
}
const carrying = () =>
  useInteractionScope.getState().scope.kind !== 'idle' || liveGestureKinds().length > 0
const added = (before: Record<string, AnyNode>) =>
  Object.values(nodes()).filter((node) => !before[node.id])
const nothingInHand = (before: ReturnType<typeof saved>) => {
  expect([useInteractionScope.getState().scope, liveGestureKinds()]).toEqual([
    { kind: 'idle' },
    [],
  ] as never)
  expect(added(before.nodes)).toEqual([])
  expect(nodes()).toEqual(before.nodes)
  expect(useScene.getState().materials).toEqual(before.materials)
  expect(useScene.getState().collections).toEqual(before.collections)
  expect(useEditor.getState().placementDragMode).toBe(false)
  expect(useScene.hasPendingDrafts()).toBe(false)
  expect(useScene.temporal.getState().isTracking).toBe(true)
}

/** Every way to turn to something else, and the mode it leaves. */
const TURN: Record<string, [() => unknown, string]> = {
  'the key of the wall tool': [() => view!.key('b'), 'build'],
  'the key to delete': [() => view!.key('x'), 'delete'],
  'the key to measure': [() => view!.key('m'), 'build'],
  'the preview': [() => useEditor.getState().setPreviewMode(true), 'select'],
  'the studio': [() => useEditor.getState().setWorkspaceMode('studio'), 'select'],
}

/** Every way to undo. */
const UNDO: Record<string, () => unknown> = {
  'the key': () => view!.key('z', { metaKey: true }),
  'the button': () => runUndo(),
  'the palette': () => runHistoryShortcut('undo'),
}

for (const mode of ['2d', '3d'] as const)
  describe(mode, () => {
    for (const [first, one] of Object.entries(PICK_UP))
      test(`${first} in hand goes before anything else is taken up`, async () => {
        for (const [second, other] of Object.entries(PICK_UP))
          for (const again of [false, true]) {
            const name = `${second}${again ? ', carried first' : ''}`
            await house(mode)
            const before = saved()
            const had = steps()
            await act(async () => void (await one()))
            expect([name, carrying()]).toEqual([name, true])
            if (again) await view!.move([6, 6])
            await act(async () => void (await other()))
            expect([name, carrying()]).toEqual([name, true])
            // One thing in hand, and none of it in the save.
            const roots = added(before.nodes).filter(({ parentId }) => before.nodes[parentId!])
            const walls = roots.filter(({ type }) => type === 'wall')
            expect([name, walls.length]).toEqual([name, /^a room (dup|pas)/.test(second) ? 4 : 0])
            expect([name, dangling()]).toEqual([name, []])
            expect([name, saved()]).toEqual([name, before])
            await view!.key('Escape')
            expect([name, carrying()]).toEqual([name, false])
            nothingInHand(before)
            expect(saved()).toEqual(before)
            expect([name, steps()]).toEqual([name, had])
            await view!.close()
            view = null
            stop()
          }
      }, 240_000)

    test.each(['a room duplicated', 'a room pasted'])(
      '%s, and what is in hand duplicated in its turn, twice',
      async (first) => {
        await house(mode)
        const before = saved()
        const had = steps()
        await act(async () => void (await PICK_UP[first]!()))
        for (let i = 0; i < 2; i++) {
          await act(async () => void duplicateSelectionAndPickUp())
          expect(added(before.nodes).filter(({ type }) => type === 'wall')).toHaveLength(4)
          expect(dangling()).toEqual([])
          expect(saved()).toEqual(before)
        }
        // Put down, it is one step with all it brought.
        await view!.move([2, 2])
        await view!.move([12, 2])
        await view!.click([12, 2])
        expect(carrying()).toBe(false)
        const now = saved()
        expect(Object.values(now.nodes).filter(({ type }) => type === 'wall')).toHaveLength(8)
        expect(Object.keys(now.materials)).toEqual(first.includes('pasted') ? [marble.id] : [])
        expect(dangling()).toEqual([])
        expect(steps()).toBe(had + 1)
        await act(async () => void runUndo())
        expect(saved()).toEqual(before)
      },
    )

    for (const [name, pickUp] of [
      ...Object.entries(PICK_UP),
      ...['column_a', 'door_a', 'wall_s', 'roof_a'].map(
        (moved) =>
          [`${moved} moved`, () => useEditor.getState().setMovingNode(nodes()[moved]!)] as const,
      ),
    ])
      for (const [way, [turn, to]] of Object.entries(TURN))
        test(`${name}: ${way} puts it away, and is taken`, async () => {
          await house(mode)
          const before = saved()
          await act(async () => void (await pickUp()))
          await view!.move([2, 0.05])
          expect(carrying()).toBe(true)
          await act(async () => void (await turn()))
          try {
            expect(useEditor.getState().mode).toBe(to as never)
            expect(getMovingNode()).toBeNull()
            expect(nodes()).toEqual(before.nodes)
            // The studio has no plan to point at.
            if (mode === '3d' || way !== 'the studio') await view!.move([3, 3])
            expect(getMovingNode()).toBeNull()
            expect(nodes()).toEqual(before.nodes)
          } finally {
            await act(async () => {
              useEditor.getState().setPreviewMode(false)
              useEditor.getState().setWorkspaceMode('edit')
              useEditor.getState().armToolMode({ mode: 'select' })
            })
          }
        })

    for (const [name, pickUp] of Object.entries(PICK_UP))
      for (const [way, undo] of Object.entries(UNDO))
        for (const hovered of [false, true])
          test(`${name}, ${hovered ? 'carried' : 'just taken up'}: undo by ${way} puts it away and no more`, async () => {
            await house(mode)
            const before = saved()
            const had = steps()
            let told = 0
            const off = subscribeSceneCommits(() => told++)
            await act(async () => void (await pickUp()))
            expect(carrying()).toBe(true)
            if (hovered) await view!.move([2, 0.05])
            await act(async () => void (await undo()))
            off()
            expect(told).toBe(0)
            nothingInHand(before)
            expect(saved()).toEqual(before)
            expect(steps()).toBe(had)
            expect(useScene.temporal.getState().futureStates).toHaveLength(0)
            // The next one is an undo as any.
            await act(async () => void (await undo()))
            expect(nodes().column_a!.name).toBeUndefined()
          })

    // Older saves keep the mark of a placement on what was placed long ago.
    for (const [name, to] of [
      ['column_a', [6, 6]],
      ['stair_a', [6, -6]],
      ['door_a', [1, 0.05]],
      ['window_a', [1, 4]],
      ['roof_a', [-6, -6]],
      ['wall_s', [2, -1]],
      ['slab_a', [-6, 6]],
      ['fence_a', [-6, 2]],
    ] as const)
      test(`${name}, saved with the mark of a placement, is moved as any other`, async () => {
        const marked = async (metadata: object = { isNew: true, note: 'kept' }) => {
          await house(mode)
          const { slab_a, fence_a } = ALSO
          const node = { ...{ slab_a, fence_a, ...nodes() }[name]!, metadata } as AnyNode
          // As it comes from a save: no placement of this session made it.
          await act(async () => {
            const { rootNodeIds } = useScene.getState()
            const on = nodes()[node.parentId!] as AnyNode & { children: string[] }
            const children = [...new Set([...on.children, name])]
            useScene
              .getState()
              .setScene(
                { ...nodes(), [on.id]: { ...on, children }, [name]: node } as never,
                rootNodeIds,
              )
            useScene.temporal.getState().clear()
          })
          expect(useScene.freshDraftIds()).toEqual([])
          const before = saved()
          expect(before.nodes[name as AnyNodeId]).toBeDefined()
          await act(async () => useEditor.getState().setMovingNode(nodes()[name] as never))
          expect(carrying()).toBe(true)
          expect(saved()).toEqual(before)
          return before
        }
        const away = [
          ...Object.values(UNDO),
          () => putAway(),
          () => view!.key('Escape'),
          () => duplicateNodeAndPickUp(nodes().column_a!),
        ]
        for (const [index, end] of away.entries())
          for (const hovered of [false, true]) {
            const before = await marked()
            if (hovered) await view!.move([...to])
            await act(async () => void (await end()))
            expect([index, hovered, saved()]).toEqual([index, hovered, before])
            expect([index, hovered, steps()]).toEqual([index, hovered, 0])
            await view!.key('Escape')
            nothingInHand(before)
            await view!.close()
            view = null
            stop()
          }
        // This page has no layout, by which the plan's own mover tells what it is let go over, and
        // draws no tool of the fence's own.
        if ((mode === '2d' && name !== 'roof_a') || name === 'fence_a') return
        const place = async (metadata?: object) => {
          const before = await marked(metadata)
          await view!.move([to[0] - 1, to[1] - 1])
          await view!.move([...to])
          await view!.click([...to])
          expect(carrying()).toBe(false)
          expect(steps()).toBe(1)
          const { nodes } = saved()
          expect(Object.keys(nodes).sort()).toEqual(Object.keys(before.nodes).sort())
          await act(async () => void runUndo())
          expect(saved()).toEqual(before)
          await view!.close()
          view = null
          stop()
          // Where everything stands, whatever was joined to it included.
          return Object.values(nodes).map(({ id, ...node }) => {
            const { position, start, end, polygon } = node as Record<string, unknown>
            return id.includes(level.id) ? null : { id, position, start, end, polygon }
          })
        }
        expect(await place()).toEqual(await place({ note: 'kept' }))
      })

    test('redo puts away what is in hand and does no more', async () => {
      await house(mode)
      await act(async () => void runUndo())
      const before = saved()
      await act(async () => void (await PICK_UP['a door pasted']!()))
      await act(async () => void runRedo())
      nothingInHand(before)
      await act(async () => void runRedo())
      expect(nodes().column_a!.name).toBe('Named last')
    })
  })

test('whoever hears of a copy first, hears that nobody has put it down', async () => {
  for (const [name, pickUp] of Object.entries(PICK_UP)) {
    // A room moved by its floor is shown, and copied only where it is put.
    if (name === 'a room by its floor') continue
    await house('3d')
    const before = saved()
    const heard: unknown[] = []
    const off = useScene.subscribe(() => {
      if (added(before.nodes).length) heard.push([useScene.hasPendingDrafts(), saved()])
    })
    await act(async () => void (await pickUp()))
    off()
    expect(heard.length).toBeGreaterThan(0)
    for (const at of heard) expect(at).toEqual([true, before])
    await view!.key('Escape')
    await view!.close()
    view = null
    stop()
  }
})
