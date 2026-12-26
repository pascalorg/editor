import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  type CeilingNode,
  DoorNode,
  ItemNode,
  initializeWallLayout,
  LevelNode,
  type SlabNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  type ZoneNode,
} from '@pascal-app/core'
import { useEditor, useFloorplanMode, usePlacementPreview } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { type DrawnView, openView, storey } from './drawn-views'
import { checkRelease, detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'
import { planHandleDrag } from './plan-handle-drag'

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
afterEach(async () => {
  await view?.close()
  view = null
  stop()
  stop = () => {}
  useLiveNodeOverrides.getState().clearAll()
  useFloorplanMode.getState().dismissNotice()
})
installEditorScene()

/** A 4 by 4 room upstairs: three walls of its own and one from downstairs through both storeys. */
async function study(mode: '2d' | '3d') {
  storey([], mode)
  stop = detectRooms()
  const above = LevelNode.parse({ id: upper, parentId: level.parentId, level: 1, height: 3 })
  const tall = WallNode.parse({
    id: 'wall_tall',
    parentId: level.id,
    start: [0, 4],
    end: [0, 0],
    height: 5.5,
    top: { target: upper, feature: 'top', offset: 0, value: 5.5 },
  })
  const own = (
    [
      ['n', [0, 0], [4, 0]],
      ['e', [4, 0], [4, 4]],
      ['s', [4, 4], [0, 4]],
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
        position: [2, 0, 2],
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
          u: 2,
          v: -2,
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
  view = await openView(mode)
}
const made = () => ({
  floors: upstairs<SlabNode>('slab'),
  ceilings: upstairs<CeilingNode>('ceiling'),
  light: nodes().item_light,
})

for (const mode of ['2d', '3d'] as const)
  describe(mode, () => {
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
  const open = 'Study on Floor 1 will be left open.'
  /** Pulls the tall wall's end through these points and lets go: what was said, and is said after. */
  const pulled = async (...points: At[]) => {
    let beside: string | null | undefined
    await act(async () => {
      const drag = planHandleDrag('wall_tall', 'end', [0, 0])
      for (const point of points) drag.move(point, true)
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
