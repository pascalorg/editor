import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  DoorNode,
  ItemNode,
  initializeWallLayout,
  LevelNode,
  type SlabNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import {
  duplicateNodeAndPickUp,
  getMovingNode,
  NodeArrowHandles,
  useEditor,
  useFloorplanMode,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { Group, Vector3 } from 'three'
import { type DrawnView, openView, storey } from './drawn-views'
import { checkRelease, detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'
import { paintFrame } from './harness'
import { planHandleDrag } from './plan-handle-drag'
import { MID, twoStoreyHouse } from './two-storeys'

// What a person did to a room upstairs outlasts what is done to the walls that hold it up, and
// nothing is taken from it without a word.

type At = [number, number]
const upper = 'level_upper'
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const upstairs = <T extends AnyNode>(type: string) =>
  Object.values(nodes()).filter((n) => n.type === type && n.parentId === upper) as T[]
const update = (id: string, data: object) =>
  useScene.getState().updateNode(id as AnyNodeId, data as Partial<AnyNode>)
const word = () => usePlacementPreview.getState().reason
const steps = () => useScene.temporal.getState().pastStates.length

let view: DrawnView | null = null
let stop = () => {}
// Another file may have left one.
beforeEach(() => useFloorplanMode.getState().dismissNotice())
afterEach(async () => {
  await view?.close()
  view = null
  stop()
  stop = () => {}
  useLiveNodeOverrides.getState().clearAll()
  useFloorplanMode.getState().dismissNotice()
})
installEditorScene()

/** A square room upstairs: three walls of its own and one from downstairs through both storeys. */
async function study(mode: '2d' | '3d', side = 4, handles = false) {
  storey([], mode)
  stop = detectRooms()
  const above = LevelNode.parse({ id: upper, parentId: level.parentId, level: 1, height: 3 })
  const tall = WallNode.parse({
    id: 'wall_tall',
    parentId: level.id,
    start: [0, side],
    end: [0, 0],
    height: 5.5,
    top: { target: upper, feature: 'top', offset: 0, value: 5.5 },
  })
  const own = (
    [
      ['n', [0, 0], [side, 0]],
      ['e', [side, 0], [side, side]],
      ['s', [side, side], [0, side]],
    ] as [string, At, At][]
  ).map(([id, start, end]) => WallNode.parse({ id: `wall_${id}`, parentId: upper, start, end }))
  initializeWallLayout(own)
  useScene.getState().applyNodeChanges({
    create: [
      { node: above, parentId: level.parentId as AnyNodeId },
      { node: tall, parentId: level.id as AnyNodeId },
      ...own.map((node) => ({ node, parentId: upper as AnyNodeId })),
    ],
    update: [{ id: level.id as AnyNodeId, data: { height: 2.5 } as Partial<AnyNode> }],
  })
  const [room] = upstairs<ZoneNode>('zone')
  const [ceiling] = upstairs<CeilingNode>('ceiling')
  await act(async () => {
    update(room!.id, { name: 'Study', floor: { finish: 'oak' } })
    update(ceiling!.id, { height: 2.3, slots: { surface: 'library:brick' } })
    useScene.getState().createNode(
      ItemNode.parse({
        id: 'item_light',
        parentId: ceiling!.id,
        position: [side / 2, 0, side / 2],
        asset: {
          id: 'lamp',
          category: 'x',
          name: 'Lamp',
          thumbnail: '/items/lamp.webp',
          src: '/items/lamp.glb',
          dimensions: [0.4, 0.4, 0.4],
          attachTo: 'ceiling',
        },
        surfaceBinding: {
          target: ceiling!.id,
          feature: 'underside',
          u: side / 2,
          v: -side / 2,
          offset: 0,
          pose: 'normal',
        },
      }),
      ceiling!.id as AnyNodeId,
    )
  })
  useScene.temporal.getState().clear()
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.setState({ gridSnapStep: 0.5 })
  view = await openView(mode, { also: handles && <NodeArrowHandles /> })
}
const made = () => ({
  floors: upstairs<SlabNode>('slab'),
  ceilings: upstairs<CeilingNode>('ceiling'),
  light: nodes().item_light,
})

const frame = () => act(async () => paintFrame())
const open = 'Study on Floor 1 will be left open.'
const drag = async (id: string, from: At, pointerType = 'mouse') => {
  await act(async () => {
    useEditor.getState().setPlacementDragMode(true, { pointerId: 1, pointerType })
    useEditor.getState().setMovingNode(nodes()[id]!)
  })
  await view!.move(from, { buttons: 1, pointerType })
  return {
    move: (to: At) => view!.input('pointermove', to, { buttons: 1, pointerType }),
    release: (to: At) => view!.input('pointerup', to, { pointerType }),
  }
}
const stillHeld = (before: ReturnType<typeof nodes>, notice: string) => {
  expect(steps()).toBe(0)
  expect(nodes()).toBe(before)
  expect(getMovingNode()).toBeTruthy()
  expect(word()).toBe(notice)
  expect(useFloorplanMode.getState().notice).toBeNull()
}

for (const mode of ['2d', '3d'] as const)
  describe(mode, () => {
    for (const pointer of ['mouse', 'touch']) {
      test(`a quick ${pointer} release keeps the wall in hand until the next click`, async () => {
        await study(mode)
        const before = nodes()
        const hand = await drag('wall_tall', [0, 2], pointer)
        await hand.move([-1, 2])
        expect(word()).toBe(open)
        await frame()
        await hand.release([-1, 2])
        stillHeld(before, open)
        await frame()
        await view!.click([-1, 2], { pointerType: pointer })
        expect((nodes().wall_tall as WallNode).start[0]).toBe(-1)
        expect(getMovingNode()).toBeNull()
        expect(steps()).toBe(1)
        await act(async () => useScene.temporal.getState().undo())
        expect((nodes().wall_tall as WallNode).start[0]).toBe(0)
      })
    }

    test('a copy released across a small room stays a draft until its notice has been seen', async () => {
      await study(mode, 0.8)
      await act(async () => duplicateNodeAndPickUp(nodes().wall_tall!))
      const draft = getMovingNode()!
      const before = nodes()
      const at: At = [0.4, 0.4]
      await view!.input('pointermove', at, { altKey: true })
      expect(word()).toBe(open)
      await frame()
      await view!.input('pointerdown', at, { altKey: true })
      await view!.input('pointerup', at, { altKey: true })
      await view!.input('click', at, { altKey: true })
      stillHeld(before, open)
      expect(getMovingNode()?.id).toBe(draft.id)
      await frame()
      await view!.click(at, { altKey: true })
      expect(getMovingNode()).toBeNull()
      const copy = useViewer.getState().selection.selectedIds[0]!
      expect((nodes()[copy] as WallNode).start[0]).toBeCloseTo(0.4)
      expect(steps()).toBe(1)
      await act(async () => useScene.temporal.getState().undo())
      expect(nodes()[copy]).toBeUndefined()
      expect(nodes()[draft.id]).toBeUndefined()
    })

    test('returning to the start clears a painted notice but a nudge on release keeps it', async () => {
      await study(mode)
      const hand = await drag('wall_tall', [0, 2])
      await hand.move([-1, 2])
      await frame()
      await frame()
      await hand.move([0, 2])
      expect(word()).toBeFalsy()
      await hand.move([-1, 2])
      const before = nodes()
      await hand.release([-1, 2])
      stillHeld(before, open)
      await frame()
      await frame()
      await view!.input('pointermove', [-1.5, 2])
      await view!.input('pointerdown', [-1.5, 2])
      await view!.input('pointerup', [-1.5, 2])
      await view!.input('click', [-1.5, 2])
      expect((nodes().wall_tall as WallNode).start[0]).toBe(-1.5)
      expect(steps()).toBe(1)
    })

    test('a move without a notice needs no frame', async () => {
      stop = await twoStoreyHouse(mode, true)
      view = await openView(mode)
      const hand = await drag(MID, [2, 2])
      await hand.move([2, 2.5])
      expect(word()).toBeFalsy()
      await hand.release([2, 2.5])
      expect((nodes()[MID] as WallNode).start[1]).toBeCloseTo(2.5)
      expect(steps()).toBe(1)
    })

    test('a different notice in the same frame needs its own paint', async () => {
      stop = await twoStoreyHouse(mode, true)
      useEditor.getState().setSnappingMode('polygon', 'off')
      view = await openView(mode)
      const hand = await drag(MID, [2, 2])
      const before = nodes()
      await hand.move([2, 0.1])
      await frame()
      // A's second callback is pending when the pointer crosses to the other side.
      await hand.move([2, 0.1])
      const first = word()!
      expect(first).toMatch(/Office will join Nursery|Nursery will join Office/)
      await hand.move([2, 3.9])
      const second = word()!
      expect(second).toMatch(/Office will join Nursery|Nursery will join Office/)
      expect(second).not.toBe(first)
      await frame()
      await hand.release([2, 3.9])
      stillHeld(before, second)
      await view!.key('Escape')
      expect(getMovingNode()).toBeNull()
      expect(word()).toBeNull()
    })

    test('a wall from downstairs taken out and back leaves the room upstairs as it was', async () => {
      await study(mode)
      const before = made()
      expect([before.floors.length, before.ceilings.length]).toEqual([1, 1])
      await act(async () => useEditor.getState().setMovingNode(nodes().wall_tall!))
      await view!.move([0, 2])
      await view!.move([-1, 2])
      expect(word()).toBe('Study on Floor 1 will be left open.')
      await view!.click([-1, 2])
      expect((nodes().wall_tall as WallNode).start[0]).toBe(-1)
      expect(upstairs<ZoneNode>('zone')).toMatchObject([
        { name: 'Study', enclosureStatus: 'open', floor: { finish: 'oak' } },
      ])
      expect(made()).toEqual(before)
      await act(async () => useEditor.getState().setMovingNode(nodes().wall_tall!))
      await view!.move([-1, 2])
      await view!.click([0, 2])
      expect(upstairs<ZoneNode>('zone')).toMatchObject([
        { name: 'Study', enclosureStatus: 'enclosed', floor: { finish: 'oak' } },
      ])
      expect(made()).toEqual(before)
    })
  })

test.each([0, 1, 2, 3])(
  'the 3D whole-wall handle writes only after a paint (%i frame callbacks)',
  async (frames) => {
    await study('3d', 4, true)
    const wall = nodes().wall_tall!
    const parent = sceneRegistry.nodes.get(level.id)!
    sceneRegistry.nodes.set(wall.id, new Group())
    Object.assign(window, { requestAnimationFrame, cancelAnimationFrame })
    await act(async () => useViewer.getState().setSelection({ selectedIds: [wall.id] }))
    await view!.move([0, 1])
    // The move cross is three quarters of the way along the wall.
    const cross = new Vector3(0, 0, 1)
    const grips: { distance: number; press: (event: object) => void }[] = []
    parent.traverse((part) => {
      const press = (part as { __r3f?: { handlers?: { onPointerDown?: (event: object) => void } } })
        .__r3f?.handlers?.onPointerDown
      if (press)
        grips.push({ distance: part.getWorldPosition(new Vector3()).distanceTo(cross), press })
    })
    const grip = grips.sort((a, b) => a.distance - b.distance)[0]!
    expect(grip.distance).toBeLessThan(0.2)
    await act(async () =>
      grip.press({
        button: 0,
        stopPropagation() {},
        nativeEvent: { pointerId: 1, button: 0, ...view!.canvas!.screen([0, 1]) },
      }),
    )
    await view!.input('pointermove', [-1, 1], { buttons: 1 })
    for (let i = 0; i < frames; i++) await frame()
    await view!.input('pointerup', [-1, 1])
    if (frames === 3) {
      expect(steps()).toBe(1)
      expect((nodes().wall_tall as WallNode).start[0]).toBe(-1)
      expect(useFloorplanMode.getState().notice).toBeNull()
    } else {
      expect(steps()).toBe(0)
      expect(nodes().wall_tall).toBe(wall)
      // A 3D handle draws once a frame: let go before the first, nothing was led to yet.
      const notice = useFloorplanMode.getState().notice
      expect(notice?.message).toBe(frames ? open : undefined)
      expect(notice?.answer).toBeUndefined()
    }
    expect(word()).toBeNull()
    expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  },
)

test('a deleted wall from downstairs says what it opened, and takes nothing with it', async () => {
  await study('3d')
  const before = made()
  await act(async () =>
    useViewer
      .getState()
      .setSelection({ levelId: level.id, selectedIds: ['wall_tall'] as AnyNodeId[] }),
  )
  await view!.key('Delete', { code: 'Delete' })
  expect(nodes().wall_tall).toBeUndefined()
  expect(useFloorplanMode.getState().notice?.message).toBe('Study on Floor 1 is left open.')
  expect(made()).toEqual(before)
})

describe('what checks every input of these tests', () => {
  const out = { start: [-1, 4], end: [-1, 0] }
  test('a key that opens a room upstairs without a word', async () => {
    await study('3d')
    const press = async () => update('wall_tall', out)
    await expect(checkRelease(press, 'moves')).rejects.toThrow(
      'nothing said that Study is left open',
    )
  })

  test('one input that takes two steps to undo', async () => {
    await study('3d')
    const press = async () => {
      update('wall_n', { thickness: 0.2 })
      update('wall_s', { thickness: 0.2 })
    }
    await expect(checkRelease(press, 'press')).rejects.toThrow('One input, and 2 steps to undo')
  })

  test('a ceiling upstairs that loses its finish, with nothing hung from it', async () => {
    await study('3d')
    await act(async () => useScene.getState().deleteNode('item_light' as AnyNodeId))
    const [ceiling] = upstairs<CeilingNode>('ceiling')
    const release = async () =>
      useScene.getState().applyNodeChanges({
        update: [
          { id: 'wall_n' as AnyNodeId, data: { thickness: 0.2 } as Partial<AnyNode> },
          { id: ceiling!.id as AnyNodeId, data: { slots: undefined } as Partial<AnyNode> },
        ],
      })
    await expect(checkRelease(release)).rejects.toThrow('Taken without a word')
    expect(steps()).toBeGreaterThan(0)
  })
})

describe('a room upstairs that a pulled end leaves open is told of from the first step', () => {
  /** Pulls the tall wall's end through these points and lets go: what was said, and is said after. */
  const pulled = async (...points: At[]) => {
    let beside: string | null | undefined
    await act(async () => {
      const drag = planHandleDrag('wall_tall', 'end', [0, 0])
      for (const point of points) drag.move(point, true)
      paintFrame()
      paintFrame()
      beside = word()
      drag.release()
    })
    expect(upstairs<ZoneNode>('zone')).toMatchObject([{ enclosureStatus: 'open' }])
    return [beside, useFloorplanMode.getState().notice?.message]
  }

  test('let go of at once', async () => {
    await study('2d')
    expect(await pulled([-1, 0])).toEqual([open, undefined])
  })

  test('once, however many steps it took', async () => {
    await study('2d')
    expect(await pulled([-1, 0], [-1.1, 0])).toEqual([open, undefined])
  })

  test('also where a door stops it short', async () => {
    await study('2d')
    await act(async () =>
      useScene.getState().createNode(
        DoorNode.parse({
          id: 'door_tall',
          parentId: 'wall_tall',
          wallId: 'wall_tall',
          position: [2, 1.05, 0],
          width: 0.9,
        }),
        'wall_tall' as AnyNodeId,
      ),
    )
    const [beside, after] = await pulled([0, 3.7])
    expect(beside).toContain('Door needs this space')
    expect(beside).toContain(open)
    expect(after).toBeUndefined()
  })
})
