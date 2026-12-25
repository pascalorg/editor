import { afterEach, describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type AnyNode,
  type AnyNodeId,
  getSceneDocument,
  ItemNode,
  initializeWallLayout,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import {
  useEditor,
  useFloorplanMode,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { duplicateSelectionAndPickUp } from '../../../editor/src/components/editor/group-actions'
import { commitDimensionValue } from '../../../editor/src/components/editor-2d/renderers/floorplan-dimension-edit-overlay'
import { deleteByHand, watchQuestion } from '../../../editor/src/lib/edit-consent'
import { runUndo } from '../../../editor/src/lib/history'
import { commitParametricNodeFields } from '../../../editor/src/lib/parametric-node-update'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'
import { planHandleDrag } from './plan-handle-drag'
import { drawn, yes } from './question'
import { JOINS, MID, rooms, twoStoreyHouse } from './two-storeys'

// A change that takes a room away is asked for before it is made, whatever makes it; and copies
// that nobody has put down yet are nothing undo knows of.

type At = [number, number]
const wall = (id: string, start: At, end: At, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end, ...extra })
let view: DrawnView | null = null
let stop = () => {}
afterEach(async () => {
  await view?.close()
  view = null
  stop()
  stop = () => {}
  useLiveNodeOverrides.getState().clearAll()
  useFloorplanMode.getState().dismissNotice()
})
installEditorScene()

const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const saved = () => getSceneDocument().nodes as Record<string, AnyNode>
const steps = () => useScene.temporal.getState().pastStates.length
const asked = () => useFloorplanMode.getState().notice?.message
const down = (name: string, extra: object = {}) =>
  act(async () => view!.key(name, { code: name, ...extra }))
const up = (name: string) =>
  act(async () => {
    const { Event } = view!.plan?.dom ?? globalThis
    window.dispatchEvent(Object.assign(new Event('keyup'), { key: name, code: name }) as never)
  })
const key = async (name: string) => {
  await down(name)
  await up(name)
}
const undo = () => act(async () => useScene.temporal.getState().undo())
const redo = () => act(async () => useScene.temporal.getState().redo())
const select = (...ids: string[]) =>
  act(async () =>
    useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids as AnyNodeId[] }),
  )
const walls = (from = nodes()) => Object.keys(from).filter((id) => id.startsWith('wall_'))

async function twoStoreys(mode: '2d' | '3d') {
  const undetect = await twoStoreyHouse(mode)
  view = await openView(mode)
  const unwatch = watchQuestion()
  stop = () => {
    unwatch()
    undetect()
  }
}

test('2d: an arrow key says which rooms become one, and only the same key again does it', async () => {
  await twoStoreys('2d')
  Object.assign(globalThis, {
    DOMPoint: class {
      constructor(
        public x: number,
        public y: number,
      ) {}
      matrixTransform({ scale }: { scale: number }) {
        return { x: this.x * scale, y: this.y * scale }
      }
    },
  })
  try {
    await select('wall_e')
    let presses = 0
    while (!asked() && presses++ < 20) await down('ArrowRight')
    expect(asked()).toMatch(JOINS)
    expect(rooms()).toHaveLength(2)
    const before = [nodes(), steps()]
    const still = () => expect([nodes(), steps()]).toEqual(before)
    // Neither is the key held down an answer, nor what comes before anybody has seen the question.
    await down('ArrowRight', { repeat: true })
    await down('ArrowRight')
    still()
    await key('ArrowRight')
    await key('ArrowRight')
    still()
    drawn()
    await down('ArrowRight', { repeat: true })
    still()
    await key('ArrowRight')
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe((before[1] as number) + 1)
    await undo()
    expect(
      rooms()
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['Nursery', 'Office'])
    // Its button is the other answer, to the same edit.
    await key('ArrowRight')
    expect(asked()).toMatch(JOINS)
    drawn()
    await yes()
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe((before[1] as number) + 1)
  } finally {
    Reflect.deleteProperty(globalThis, 'DOMPoint')
  }
})

/** What a person can do to a wall by hand that no drag is part of. */
const BY_HAND: Record<string, () => void> = {
  'a dimension typed over': () =>
    void commitDimensionValue({
      target: { ownerNodeId: MID, witnessStart: [0, 2], witnessEnd: [4, 2], value: 4 },
      nextLength: 3,
    }),
  'a field of the inspector': () =>
    commitParametricNodeFields(MID, { end: [3, 2] } as Partial<AnyNode>),
  'no longer the boundary of a room': () =>
    commitParametricNodeFields(MID, { metadata: { roomBoundary: false } } as Partial<AnyNode>),
}
for (const [name, write] of Object.entries(BY_HAND))
  test(`${name} asks before two rooms become one`, async () => {
    await twoStoreys('2d')
    const before = nodes()
    await act(async () => write())
    expect(asked()).toMatch(JOINS)
    expect(nodes()).toBe(before)
    // Something else was wanted after all: the question goes, and is no answer to the next one.
    await act(async () => commitParametricNodeFields(MID, { name: 'Partition' }))
    expect(asked()).toBeUndefined()
    await act(async () => write())
    expect(rooms()).toHaveLength(2)
    const taken = steps()
    // Again, by no key anybody pressed, is no answer.
    drawn()
    await act(async () => write())
    expect(rooms()).toHaveLength(2)
    expect(useFloorplanMode.getState().notice!.answer!.label).toBe('Join rooms')
    await yes()
    expect(asked()).toBeUndefined()
    expect(rooms()).toHaveLength(1)
    expect(steps()).toBe(taken + 1)
  })

test('a wall bent by its handle says so beside the pointer, and a release takes only what was said', async () => {
  await twoStoreys('2d')
  const said = () => usePlacementPreview.getState().reason
  const before = nodes()
  const drag = planHandleDrag('wall_e', 'curveOffset', [4, 2])
  await act(async () => drag.move([5, 2]))
  expect(said()).toMatch(JOINS)
  expect(nodes()).toBe(before)
  // Someone else names a room meanwhile: what is said is no longer so, and a release writes nothing.
  const office = rooms().find(({ name }) => name === 'Office')!
  await act(async () => useScene.getState().updateNode(office.id, { name: 'Study' }))
  await act(async () => drag.release())
  expect(asked()).toBe('Someone else changed this meanwhile. Take it again.')
  expect(said()).toBeNull()
  expect(rooms()).toHaveLength(2)
  const again = planHandleDrag('wall_e', 'curveOffset', [4, 2])
  await act(async () => again.move([5, 2]))
  expect(said()).toMatch(/^(Study will join Nursery|Nursery will join Study)\.$/)
  await act(async () => again.release())
  expect(rooms()).toHaveLength(1)
  expect((nodes().wall_e as WallNode).curveOffset).toBeCloseTo(1)
  await undo()
  expect(rooms()).toHaveLength(2)
})

test('a wall deleted goes at once, and what became of its rooms is said after', async () => {
  await twoStoreys('2d')
  await act(async () => deleteByHand([MID]))
  expect(nodes()[MID]).toBeUndefined()
  expect(rooms()).toHaveLength(1)
  expect(asked()).toMatch(/^(Office joined Nursery|Nursery joined Office)\.$/)
  expect(steps()).toBe(1)
})

test('a room whose walls all go is said to be gone, with how much went with it', async () => {
  await twoStoreys('2d')
  const room = Object.values(nodes()).find(
    (node) => node.type === 'zone' && node.parentId === level.id,
  ) as ZoneNode
  await act(async () => useScene.getState().updateNode(room.id, { name: 'Bedroom' }))
  const over = Object.values(nodes()).find(
    (node) => node.type === 'ceiling' && node.zoneId === room.id,
  )!
  const thing = (id: string, parentId: string, attach: object = {}) =>
    ItemNode.parse({
      id: `item_${id}`,
      parentId,
      position: [2, 0, 1],
      asset: {
        id,
        category: 'x',
        name: id,
        thumbnail: '/items/x.webp',
        src: '/items/x.glb',
        dimensions: [0.2, 0.2, 0.2],
        ...attach,
      },
    })
  const put = [thing('lamp', over.id, { attachTo: 'ceiling' }), thing('chair', level.id)]
  await act(async () =>
    useScene.getState().applyNodeChanges({
      create: put.map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
    }),
  )
  const before = steps()
  await act(async () => deleteByHand([...room.boundaryWallIds] as AnyNodeId[]))
  expect(nodes()[room.id]).toBeUndefined()
  expect(put.map(({ id }) => nodes()[id])).toEqual([undefined, undefined])
  expect(asked()).toMatch(/^Bedroom was deleted with 2 objects\.$/m)
  expect(steps()).toBe(before + 1)
  await undo()
  expect(put.every(({ id }) => nodes()[id])).toBe(true)
})

for (const mode of ['2d', '3d'] as const)
  describe(mode, () => {
    test.each(['r', 't'])(
      '%s says which rooms become one before it turns the walls',
      async (turn) => {
        await twoStoreys(mode)
        await select('wall_e', 'wall_n')
        const before = nodes()
        await key(turn)
        expect(asked()).toMatch(JOINS)
        expect(nodes()).toBe(before)
        expect(steps()).toBe(0)
        await key(turn)
        expect(nodes()).toBe(before)
        drawn()
        await key(turn)
        expect(rooms()).toHaveLength(1)
        expect(steps()).toBe(1)
        const turned = structuredClone([nodes().wall_e, nodes().wall_n])
        // Its button is the other answer, to the same edit.
        await undo()
        await key(turn)
        drawn()
        await yes()
        expect(rooms()).toHaveLength(1)
        expect([nodes().wall_e, nodes().wall_n]).toEqual(turned)
        expect(steps()).toBe(1)
      },
    )

    /** Two walls and their copies in hand, over the place they are to go. */
    async function copy(to: At) {
      storey([], mode)
      const own = [wall('a', [0, 0], [4, 0]), wall('b', [0, 2], [4, 2])]
      initializeWallLayout(own)
      useScene.getState().applyNodeChanges({
        create: own.map((node) => ({ node, parentId: level.id as AnyNodeId })),
      })
      useScene.temporal.getState().clear()
      useEditor.getState().setSnappingMode('wall', 'grid')
      view = await openView(mode)
      await select('wall_a', 'wall_b')
      const before = structuredClone(saved())
      await act(async () => void duplicateSelectionAndPickUp())
      expect(walls()).toHaveLength(4)
      expect(saved()).toEqual(before)
      expect(steps()).toBe(0)
      // Taken by the middle of the pair.
      await view.move([2, 1])
      await view.move(to)
      return before
    }

    test('copies put down are one step, gone with it and back with it', async () => {
      const before = await copy([2, 4])
      await view!.click([2, 4])
      const [, , ...copies] = walls(saved())
      expect(copies).toHaveLength(2)
      expect([...useViewer.getState().selection.selectedIds].sort()).toEqual([...copies].sort())
      const after = structuredClone(saved())
      expect(steps()).toBe(1)
      await undo()
      expect(nodes()).toEqual(before)
      await redo()
      expect(nodes()).toEqual(after)
    })

    test('copies let go of leave nothing for undo to bring back', async () => {
      const before = await copy([2, 4])
      await view!.key('Escape')
      expect(nodes()).toEqual(before)
      expect(useScene.temporal.getState().futureStates).toHaveLength(0)
      await undo()
      expect(nodes()).toEqual(before)
    })

    test('the Undo button puts copies away, and leaves what was done before', async () => {
      const before = await copy([2, 4])
      await act(async () =>
        useScene.getState().updateNode('wall_a' as AnyNodeId, { name: 'Front' }),
      )
      await act(async () => runUndo())
      expect(walls()).toEqual(['wall_a', 'wall_b'])
      expect(nodes().wall_a!.name).toBe('Front')
      await act(async () => runUndo())
      expect(saved()).toEqual(before)
    })

    test('copies refused where they were put, then let go of, leave nothing either', async () => {
      const before = await copy([2, 1])
      await view!.click([2, 1])
      expect(useInteractionScope.getState().scope.kind).not.toBe('idle')
      expect(steps()).toBe(0)
      await view!.key('Escape')
      await undo()
      expect(nodes()).toEqual(before)
    })

    test('what someone changes meanwhile is a step of its own', async () => {
      await copy([2, 4])
      await act(async () =>
        useScene.getState().updateNode('wall_a' as AnyNodeId, { name: 'Front' }),
      )
      expect(steps()).toBe(1)
      await view!.move([2, 4.5])
      await view!.click([2, 4.5])
      expect(steps()).toBe(2)
      await undo()
      expect(walls()).toEqual(['wall_a', 'wall_b'])
      expect(nodes().wall_a!.name).toBe('Front')
      await undo()
      expect(nodes().wall_a!.name).not.toBe('Front')
      expect(walls()).toHaveLength(2)
    })
  })

const PACKAGES = join(import.meta.dir, '../../..')
const WRITES = /\b(updateNodes?|deleteNodes?)\(|applyNodeChanges\??\.?\(|sceneApi\??\.update\(/
const SHAPES = /\b(curveOffset|roomBoundary)\b/
/** Files that write to the scene and know both walls and what shapes them, and do not ask. */
const NOT_ASKED: Record<string, string> = {
  'editor/src/components/tools/wall/wall-drafting.ts': 'draws and divides, which joins no rooms',
  'editor/src/components/editor/floorplan-panel.tsx': 'writes units, guides and the site',
  'nodes/src/wall/curtain-fields.ts': 'writes the grid of a glass wall',
  'nodes/src/fence/floorplan-affordances.ts': 'writes fences',
}

test('whatever shapes a wall by hand asks first', () => {
  const quiet = ['editor', 'nodes', 'viewer'].flatMap((name) =>
    readdirSync(join(PACKAGES, name, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((path) => /\.tsx?$/.test(path) && !/\.test\.|test-support|__\w+__|\.turbo/.test(path))
      .filter((path) => {
        const text = readFileSync(join(PACKAGES, name, 'src', path), 'utf8')
        const shapes = SHAPES.test(text) || (/\bstart:/.test(text) && /\bend:/.test(text))
        const walls = /\bisNativeWall\b|\bWallNode\b|'wall'/.test(text)
        return WRITES.test(text) && walls && shapes && !/\b(editByHand|acceptEdit)\(/.test(text)
      })
      .map((path) => `${name}/src/${path}`),
  )
  expect(quiet.sort()).toEqual(Object.keys(NOT_ASKED).sort())
})

// Fields given by name, whatever their kind, can be a wall's.
test.each([
  'editor/src/lib/parametric-node-update.ts',
  'editor/src/components/ui/panels/multi-field-value.ts',
  'editor/src/components/ui/panels/intent-binding-controls.tsx',
])('%s writes no field without asking', (file) => {
  const text = readFileSync(join(PACKAGES, file), 'utf8')
  expect(text).toMatch(/\beditByHand\(/)
  expect(text).not.toMatch(WRITES)
})
