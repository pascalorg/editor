import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  ColumnNode,
  DuctSegmentNode,
  DuctTerminalNode,
  initializeWallLayout,
  LevelNode,
  nodeRegistry,
  PipeSegmentNode,
  PipeTrapNode,
  resolveConnectivityUpdates,
  SeparatorNode,
  sceneRegistry,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  useEditor,
  useFloorplanMode,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { BoxGeometry, Mesh } from 'three'
import {
  duplicateSelectionAndPickUp,
  startGroupPickUp,
} from '../../../editor/src/components/editor/group-actions'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'
import { linkedPortFixture } from './linked-ports'
import { JOINS, twoStoreyHouse } from './two-storeys'

// Walls moved together keep the joins they have with the walls that stay, as one moved alone does.

type At = [number, number]
const wall = (id: string, start: At, end: At, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end, ...extra })
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const round = (point: At) => point.map((v) => Math.round(v * 1e4) / 1e4 + 0)
const line = (id: string) => {
  const { start, end } = nodes()[`wall_${id}`] as WallNode
  return [round(start), round(end)]
}
const joined = (id: string) =>
  (nodes()[`wall_${id}`] as WallNode).links
    .map(({ port, target, targetPort }) => `${port} ${target.slice(5)} ${targetPort}`)
    .sort()

/** Room 8 x 6 with a partition in the middle, so the front and the back are two walls each. */
const house = (extra: AnyNode[] = [], more: WallNode[] = []) => {
  const own = [
    wall('left', [0, 6], [4, 6]),
    wall('right', [4, 6], [8, 6]),
    wall('east', [8, 6], [8, 0]),
    wall('backright', [8, 0], [4, 0]),
    wall('backleft', [4, 0], [0, 0]),
    wall('west', [0, 0], [0, 6]),
    wall('middle', [4, 0], [4, 6]),
    ...more,
  ]
  initializeWallLayout(own)
  useScene.getState().applyNodeChanges({
    create: [...own, ...extra].map((node) => ({ node, parentId: level.id as AnyNodeId })),
  })
  useScene.temporal.getState().clear()
}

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

const reason = () => usePlacementPreview.getState().reason
const inHand = () => useInteractionScope.getState().scope.kind !== 'idle'
const steps = () => useScene.temporal.getState().pastStates.length
const undo = () => act(async () => useScene.temporal.getState().undo())
const redo = () => act(async () => useScene.temporal.getState().redo())
const update = (id: string, data: object) =>
  act(async () => useScene.getState().updateNode(id as AnyNodeId, data as Partial<AnyNode>))
const shown = (id: string) =>
  useLiveNodeOverrides.getState().get(id as AnyNodeId) as Record<string, unknown> | undefined

/** Opens a view with the grid at 10 cm, and rooms that follow. */
const open = async (mode: '2d' | '3d') => {
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.setState({ gridSnapStep: 0.1 })
  view = await openView(mode)
  return view
}
const select = (...ids: string[]) =>
  act(async () =>
    useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids as AnyNodeId[] }),
  )
/** Picks the group up by its own body, takes it from one point to another and puts it down there. */
const pickUp = async (ids: string[], from: At, to: At) => {
  await select(...ids)
  await act(async () => void startGroupPickUp({ grabbed: true }))
  await view!.move(from)
  await view!.move(to)
}
const carry = async (ids: string[], from: At, to: At) => {
  await pickUp(ids, from, to)
  await view!.event('pointerdown', to)
  await view!.event('pointerup', to)
}
/** Walls joined where they meet, and what stands with them. */
const seedWalls = (own: WallNode[], extra: AnyNode[] = [], mode: '2d' | '3d' = '2d') => {
  storey([], mode)
  stop = detectRooms()
  initializeWallLayout(own)
  useScene.getState().applyNodeChanges({
    create: [...own, ...extra].map((node) => ({
      node,
      parentId: (node.parentId ?? level.id) as AnyNodeId,
    })),
  })
  useScene.temporal.getState().clear()
}

test('a group turn let go before its notice was seen springs back and says it', async () => {
  stop = await twoStoreyHouse()
  const v = await open('2d')
  await select('wall_e', 'wall_n')
  const corner = v.plan!.root().querySelector('[data-group-rotate-handle]')!
  await v.plan!.event('pointerdown', [4, 4], { buttons: 1 }, corner as never)
  await v.input('pointermove', [2, 5], { buttons: 1 })
  const notice = reason()!
  expect(notice).toMatch(JOINS)
  await v.input('pointerup', [2, 5])
  expect(inHand()).toBe(false)
  expect(steps()).toBe(0)
  expect(useFloorplanMode.getState().notice?.message).toBe(notice)
})

for (const mode of ['2d', '3d'] as const)
  describe(`${mode} walls moved together`, () => {
    test('keep every join they had, with each other and with the walls that stay', async () => {
      storey([], mode)
      house()
      await open(mode)
      const before = ['left', 'right', 'east', 'west', 'middle'].map(joined)
      await carry(['wall_left', 'wall_right'], [2, 6], [2, 6.4])
      expect(line('right')).toEqual([
        [4, 6.4],
        [8, 6.4],
      ])
      expect(['left', 'right', 'east', 'west', 'middle'].map(joined)).toEqual(before)
      expect(steps()).toBe(1)
    })

    test('what someone else changed since they were last shown is shown before it is written', async () => {
      storey([], mode)
      house()
      await open(mode)
      await pickUp(['wall_left', 'wall_right'], [2, 6], [2, 6.4])
      await update('wall_east', { end: [8, 1] })
      await update('wall_right', { start: [4, 5], end: [8, 5] })
      const before = nodes()
      await view!.event('pointerdown', [2, 6.4])
      await view!.event('pointerup', [2, 6.4])
      expect(nodes()).toBe(before)
      expect(inHand()).toBe(true)
      await view!.key('Escape')
      // A change it does not touch lets it through.
      await pickUp(['wall_left', 'wall_west'], [2, 6], [2, 6.4])
      await update('wall_backright', { name: 'North' })
      await view!.event('pointerdown', [2, 6.4])
      await view!.event('pointerup', [2, 6.4])
      expect(line('left')[0]).toEqual([0, 6.4])
      expect(nodes().wall_backright!.name).toBe('North')
    })

    test('a wall and the invisible one that closes its room, put where the room would open, are not', async () => {
      const own = [
        wall('front', [0, 0], [5, 0]),
        wall('return', [5, 0], [5, 1]),
        wall('side', [5, 1], [5, 5]),
        wall('back', [5, 5], [10, 5]),
        wall('slant', [10, 5], [9, 1]),
      ]
      seedWalls(own, [], mode)
      const divider = { id: 'separator_a', parentId: level.id, start: [5, 1], end: [9, 1] }
      await act(async () =>
        useScene.getState().createNode(SeparatorNode.parse(divider), level.id as AnyNodeId),
      )
      await open(mode)
      const rooms = () => Object.values(nodes()).filter((node) => node.type === 'zone')
      expect(rooms()).toHaveLength(1)
      const before = nodes()
      await carry(['wall_front', 'separator_a'], [2, 0], [2, 1])
      expect(reason()).toBeTruthy()
      expect(nodes()).toBe(before)
    })

    for (const when of ['before the move', 'after it was shown'])
      test(`a wall someone else puts in a collection ${when} is not pressed away`, async () => {
        const own = [
          wall('left', [0, 0], [4, 0]),
          wall('return', [4, 0], [4, 1]),
          wall('right', [4, 1], [8, 1]),
          wall('far', [8, 1], [12, 1]),
        ]
        seedWalls(own, [], mode)
        await open(mode)
        const list = () =>
          act(async () => void useScene.getState().createCollection('Lights', [own[1]!.id]))
        await pickUp(['wall_right', 'wall_far'], [6, 1], [6, 0.9])
        if (when === 'before the move') await list()
        await view!.move([6, 0])
        if (when !== 'before the move') {
          expect(reason()).toBeFalsy()
          await list()
        }
        await view!.event('pointerdown', [6, 0])
        await view!.event('pointerup', [6, 0])
        expect(nodes().wall_return).toBeDefined()
        expect(line('right')[0]).toEqual([4, 1])
        expect(reason()).toBe('Lights needs this space.')
      })

    test('one of them moved alone afterwards still takes its side wall along', async () => {
      storey([], mode)
      house()
      await open(mode)
      await carry(['wall_left', 'wall_right'], [2, 6], [2, 6.4])
      await act(async () => useEditor.getState().setMovingNode(nodes().wall_right!))
      await view!.move([6, 6.4])
      await view!.click([6, 7.4])
      const [, corner] = line('right')
      expect(corner![1]).toBeGreaterThan(7)
      expect(line('east')[0]).toEqual(corner!)
      expect(joined('east')).toContain('start right end')
    })

    test('with something else in hand, a wall that ends along one of them is shown where it is saved', async () => {
      storey([], mode)
      house(
        [ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [6, 0, 7] })],
        [wall('spur', [2, 9], [2, 6])],
      )
      await open(mode)
      const ids = ['wall_left', 'wall_right', 'column_a']
      await pickUp(ids, [2, 6], [2, 6.4])
      expect(shown('wall_spur')).toBeDefined()
      await view!.event('pointerdown', [2, 6.4])
      await view!.event('pointerup', [2, 6.4])
      expect(line('spur')).toEqual([
        [2, 9],
        [2, 6.4],
      ])
      expect(joined('spur')).toEqual(['end left through'])
    })

    test('never remove a wall they land on, whoever changed it since', async () => {
      seedWalls(
        [
          wall('a', [0, 0], [4, 0]),
          wall('b', [5, 0], [9, 0]),
          wall('chimney', [1, 3], [3, 3], { name: 'Chimney wall', thickness: 0.25 }),
        ],
        [
          WindowNode.parse({
            id: 'window_w',
            parentId: 'wall_chimney',
            wallId: 'wall_chimney',
            position: [1, 1.5, 0],
            width: 1,
          }),
        ],
        mode,
      )
      await open(mode)
      await pickUp(['wall_a', 'wall_b'], [2, 0], [2, 3])
      expect(reason()).toBe('Chimney wall is already there.')
      await update('wall_chimney', { name: 'Chimney breast', thickness: 0.31 })
      const before = nodes()
      await view!.event('pointerdown', [2, 3])
      await view!.event('pointerup', [2, 3])
      expect(nodes()).toBe(before)
      expect(inHand()).toBe(true)
      expect(reason()).toBe('Chimney breast is already there.')
    })

    test('take a window that turns their corner along, the pair still at that corner', async () => {
      const half = (id: string, host: string, x: number, other: string, role: 'left' | 'right') =>
        WindowNode.parse({
          id: `window_${id}`,
          parentId: `wall_${host}`,
          wallId: `wall_${host}`,
          position: [x, 1.5, 0],
          width: 1.2,
          corner: {
            end: role === 'left' ? 'end' : 'start',
            partnerId: `window_${other}`,
            post: 'none',
          },
        } as never)
      seedWalls(
        [
          wall('front', [0, 0], [6, 0]),
          wall('east', [6, 0], [6, 5]),
          wall('back', [6, 5], [0, 5]),
          wall('west', [0, 5], [0, 0]),
        ],
        [half('l', 'front', 5.4, 'r', 'left'), half('r', 'east', 0.6, 'l', 'right')],
        mode,
      )
      const corner = { ...(nodes().window_l as WindowNode) }
      await open(mode)
      await carry(['wall_east', 'wall_back'], [6, 2], [7, 2])
      const [left, right] = [nodes().window_l as WindowNode, nodes().window_r as WindowNode]
      expect(left.position[0]).toBeCloseTo(6.4)
      expect(right.position[0]).toBeCloseTo(0.6)
      expect(corner.corner?.partnerId as string).toBe('window_r')
      expect(left.corner).toEqual(corner.corner)
      expect(right.corner?.partnerId as string).toBe('window_l')
    })

    test('keep a curved wall that ends on them', async () => {
      for (const ids of [['wall_a', 'wall_b'], ['wall_a']]) {
        seedWalls(
          [
            wall('a', [0, 0], [6, 0]),
            wall('b', [6, 0], [9, 0]),
            wall('arc', [3, 0], [3, 5], { curveOffset: 0.5 }),
          ],
          [ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [12, 0, 0] })],
          mode,
        )
        await open(mode)
        await carry([...ids, ...(ids.length < 2 ? ['column_a'] : [])], [1, 0], [1, -1])
        expect(line('a')[0]).toEqual([0, -1])
        expect(line('arc')[0]).toEqual([3, -1])
        expect(joined('arc')).toEqual(['start a through'])
        await view!.close()
        view = null
        stop()
      }
    })

    test('say which rooms of the storey above become one', async () => {
      const upper = LevelNode.parse({
        id: 'level_upper',
        parentId: level.parentId,
        level: 1,
        height: 3,
      })
      const tall = { top: { target: level.id, feature: 'elevation', offset: 5.5 } }
      storey([], mode)
      stop = detectRooms()
      const lower = [
        wall('s', [0, 0], [4, 0], tall),
        wall('e', [4, 0], [4, 4], tall),
        wall('n', [4, 4], [0, 4], tall),
        wall('w', [0, 4], [0, 0], tall),
      ]
      initializeWallLayout(lower)
      useScene.getState().applyNodeChanges({
        create: [
          { node: upper, parentId: level.parentId as AnyNodeId },
          ...lower.map((node) => ({ node, parentId: level.id as AnyNodeId })),
          {
            node: WallNode.parse({
              id: 'wall_mid',
              parentId: upper.id,
              start: [0, 2],
              end: [4, 2],
            }),
            parentId: upper.id as AnyNodeId,
          },
        ],
        update: [{ id: level.id as AnyNodeId, data: { height: 2.5 } as Partial<AnyNode> }],
      })
      const above = () =>
        Object.values(nodes()).filter((node) => node.type === 'zone' && node.parentId === upper.id)
      expect(above()).toHaveLength(2)
      const [office, nursery] = above()
      await update(office!.id, { name: 'Office' })
      await update(nursery!.id, { name: 'Nursery' })
      useScene.temporal.getState().clear()
      await open(mode)
      await pickUp(['wall_e', 'wall_n'], [4, 2], [5, 2])
      expect(reason()).toMatch(/^(Office will join Nursery|Nursery will join Office)\.$/)
      await view!.input('pointerdown', [5, 2])
      await view!.input('pointerup', [5, 2])
      expect(inHand()).toBe(true)
      expect(above()).toHaveLength(2)
      expect(steps()).toBe(0)
      await view!.event('pointerdown', [5, 2])
      await view!.event('pointerup', [5, 2])
      expect(inHand()).toBe(false)
      expect(above()).toHaveLength(1)
    })

    test('a copy of an arc is never put down on the arc it was copied from', async () => {
      seedWalls([wall('arc', [0, 0], [4, 0], { curveOffset: 0.5, name: 'Bay' })], [], mode)
      await open(mode)
      const { duplicateNodeAndPickUp } = await import('@pascal-app/editor')
      await act(async () => duplicateNodeAndPickUp(nodes().wall_arc!))
      await view!.move([2, 1])
      await view!.click([2, 0])
      expect(reason()).toBe('Bay is already there.')
      expect(inHand()).toBe(true)
      expect(steps()).toBe(0)
      await view!.key('Escape')
      expect(Object.keys(nodes()).filter((id) => id.startsWith('wall_'))).toEqual(['wall_arc'])
    })

    test('copies are never put down on the walls they were copied from', async () => {
      seedWalls([wall('a', [0, 0], [4, 0], { name: 'A' }), wall('b', [0, 2], [4, 2])], [], mode)
      await open(mode)
      await select('wall_a', 'wall_b')
      await act(async () => void duplicateSelectionAndPickUp())
      await view!.move([2, 1])
      await view!.move([2, 1.5])
      await view!.move([2, 1])
      const before = nodes()
      await view!.event('pointerdown', [2, 1])
      await view!.event('pointerup', [2, 1])
      expect(nodes()).toBe(before)
      expect(inHand()).toBe(true)
      expect(reason()).toBe('A is already there.')
    })
  })

describe('the floor and ceiling the walls hold', () => {
  const room = () => {
    const own = [
      wall('s', [0, 0], [6, 0]),
      wall('e', [6, 0], [6, 4]),
      wall('n', [6, 4], [0, 4]),
      wall('w', [0, 4], [0, 0]),
    ]
    seedWalls(own)
    return own.map(({ id }) => id)
  }
  const automatic = () =>
    Object.values(nodes()).filter(({ type }) => type === 'slab' || type === 'ceiling')
  const reach = (ring: At[]) => [0, 1].map((i) => Math.max(...ring.map((p) => p[i]!)))

  test('turn with them while they are in hand', async () => {
    const ids = room()
    expect(automatic().length).toBeGreaterThan(0)
    await open('2d')
    await pickUp(ids, [3, 2], [3, 2])
    await view!.key('r')
    await view!.key('r')
    for (const { id, polygon } of automatic() as (AnyNode & { polygon: At[] })[]) {
      const turned = shown(id)?.polygon as At[]
      expect(turned).toBeDefined()
      // A quarter turn about the middle of 6 x 4: now 4 wide and 6 deep.
      const [x, z] = reach(turned)
      const [wasX, wasZ] = reach(polygon)
      expect(x! - 3).toBeCloseTo(wasZ! - 2, 3)
      expect(z! - 2).toBeCloseTo(wasX! - 3, 3)
    }
  })

  test('go where the walls put them, picked with the walls or not', async () => {
    const ids = room()
    await open('2d')
    await carry([...ids, ...automatic().map(({ id }) => id)], [3, 2], [4, 2])
    expect(line('s')[0]).toEqual([1, 0])
    for (const { polygon } of automatic() as (AnyNode & { polygon: At[] })[])
      expect(Math.min(...polygon.map(([x]) => x))).toBeGreaterThan(0.8)
    expect(steps()).toBe(1)
  })
})

describe('a divider pulled onto an outer wall', () => {
  test.each(['2d', '3d'] as const)('%s is refused, and both rooms stay', async (mode) => {
    seedWalls(
      [
        wall('s1', [0, 0], [2, 0]),
        wall('s2', [2, 0], [4, 0]),
        wall('e', [4, 0], [4, 4]),
        wall('n1', [4, 4], [2, 4]),
        wall('n2', [2, 4], [0, 4]),
        wall('w', [0, 4], [0, 0], { name: 'West wall' }),
        wall('divider', [2, 0], [2, 4]),
      ],
      [],
      mode,
    )
    await open(mode)
    const rooms = () => Object.values(nodes()).filter(({ type }) => type === 'zone')
    expect(rooms()).toHaveLength(2)
    await act(async () => useEditor.getState().setMovingNode(nodes().wall_divider as never))
    await view!.move([2, 2])
    await view!.move([0, 2])
    expect(reason()).toBeTruthy()
    await update(rooms()[1]!.id, { name: 'Nursery' })
    await view!.click([0, 2])
    expect(rooms().map(({ name }) => name)).toContain('Nursery')
    expect(rooms()).toHaveLength(2)
    expect(inHand()).toBe(true)
  })
})

describe('taken hold of from a button in 3D', () => {
  /** Walls far from under the camera, drawn 2.5 m tall. */
  const tall = async () => {
    seedWalls([wall('a', [0, 12], [4, 12]), wall('b', [6, 12], [8, 12])], [], '3d')
    for (const [id, x, length] of [
      ['wall_a', 2, 4],
      ['wall_b', 7, 2],
    ] as const) {
      const mesh = new Mesh(new BoxGeometry(length, 2.5, 0.1))
      mesh.position.set(x, 1.25, 12)
      sceneRegistry.nodes.set(id, mesh)
    }
    await open('3d')
  }
  /** Where the camera sees the floor behind a point half way up a wall. */
  const behind = ([x, z]: At): At => [2 + ((x - 2) * 20) / 18.75, 2 + ((z - 2) * 20) / 18.75]

  test('a wall stays under a pointer on its middle, and goes as far as that goes', async () => {
    await tall()
    await act(async () => useEditor.getState().setMovingNode(nodes().wall_a as never))
    await view!.move(behind([2, 12]))
    expect(shown('wall_a')?.start ?? [0, 12]).toEqual([0, 12])
    await view!.move(behind([2, 11.6]))
    expect(round(shown('wall_a')!.start as At)).toEqual([0, 11.6])
    await view!.click(behind([2, 11.6]))
    expect(line('a')).toEqual([
      [0, 11.6],
      [4, 11.6],
    ])
  })

  test('several come centred under the pointer, wherever the button was', async () => {
    await tall()
    await select('wall_a', 'wall_b')
    await act(async () => void startGroupPickUp())
    await view!.move(behind([4, 11.6]))
    await view!.event('pointerdown', behind([4, 11.6]))
    await view!.event('pointerup', behind([4, 11.6]))
    expect(line('a')).toEqual([
      [0, 11.6],
      [4, 11.6],
    ])
    expect(line('b')[0]).toEqual([6, 11.6])
  })
})

describe('a partition with a column', () => {
  test('goes along with a wall that slides along itself', async () => {
    // The top and the sides slide; the partition ends on the top and on the bottom, which stays.
    seedWalls(
      [
        wall('west', [-4, -3], [-4, 3]),
        wall('top', [-4, 3], [4, 3]),
        wall('east', [4, -3], [4, 3]),
        wall('bottom', [-4, -3], [4, -3]),
        wall('mid', [0, -3], [0, 3]),
      ],
      [ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [2, 0, 0] })],
    )
    await open('2d')
    await carry(['wall_west', 'wall_top', 'wall_east', 'column_a'], [4, 1], [3.6, 1])
    expect(line('mid')).toEqual([
      [-0.4, -3],
      [-0.4, 3],
    ])
  })

  test('goes on to where someone else drew it out to meanwhile', async () => {
    seedWalls(
      [wall('a', [3, 1], [7, 1]), wall('spur', [5, 1], [5, 6])],
      [ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [4, 0, 3] })],
    )
    await open('2d')
    await pickUp(['wall_a', 'column_a'], [4, 1], [4, 1.5])
    await update('wall_spur', { end: [5, 9] })
    await view!.move([4, 2])
    await view!.event('pointerdown', [4, 2])
    await view!.event('pointerup', [4, 2])
    expect(line('spur')).toEqual([
      [5, 2],
      [5, 9],
    ])
  })
})

/** Room 10 x 8 with an inner wall in the middle of its front, which is two walls. */
const halves = (inner: boolean, more: Record<string, object> = {}) => [
  wall('left', [0, 8], [5, 8], more.left),
  wall('right', [5, 8], [10, 8], more.right),
  ...(inner ? [wall('inner', [5, 0], [5, 8])] : []),
  wall('back', [10, 0], [0, 0]),
  wall('west', [0, 0], [0, 8]),
  wall('east', [10, 8], [10, 0]),
]
/** A scene whatever ids it was given on the way: everything of it, by where it stands. */
const same = (a: Record<string, AnyNode>, b: Record<string, AnyNode>) => {
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) expect(b[id]).toEqual(a[id]!)
}

for (const mode of ['2d', '3d'] as const)
  describe(`${mode} half a side moved out and back in`, () => {
    const moveWall = async (id: string, from: At, to: At) => {
      await act(async () => useEditor.getState().setMovingNode(nodes()[id]!))
      await view!.move(from)
      await view!.click(to)
    }
    for (const inner of [true, false])
      test(`leaves the scene it began with${inner ? ', an inner wall between them' : ''}`, async () => {
        for (const order of [
          ['wall_left', 'wall_right'],
          ['wall_right', 'wall_left'],
        ]) {
          seedWalls(halves(inner), [], mode)
          await open(mode)
          const start = nodes()
          const x = (id: string) => (id === 'wall_left' ? 2 : 8)
          await moveWall('wall_left', [2, 8], [2, 9])
          expect(Object.keys(nodes()).length).toBeGreaterThan(Object.keys(start).length)
          const out = nodes()
          await moveWall('wall_left', [2, 9], [2, 8])
          same(start, nodes())
          await undo()
          same(out, nodes())
          await redo()
          same(start, nodes())
          await moveWall('wall_left', [2, 8], [2, 9])
          await moveWall('wall_right', [8, 8], [8, 9])
          for (const id of order) await moveWall(id, [x(id), 9], [x(id), 8])
          same(start, nodes())
          await view!.close()
          view = null
          stop()
        }
      })

    const jogOf = (before: Record<string, AnyNode>) =>
      Object.values(nodes()).find((node) => node.type === 'wall' && !before[node.id])!
    test('a jog someone else hung a window on since it was shown is kept, and says so', async () => {
      seedWalls(halves(false), [], mode)
      await open(mode)
      const start = nodes()
      await moveWall('wall_left', [2, 8], [2, 9])
      const jog = jogOf(start)
      await act(async () => useEditor.getState().setMovingNode(nodes().wall_left!))
      await view!.move([2, 9])
      await view!.move([2, 8])
      expect(reason()).toBeFalsy()
      await act(async () =>
        useScene.getState().createNode(
          WindowNode.parse({
            name: 'Window 3',
            parentId: jog.id,
            wallId: jog.id,
            position: [0.5, 1.5, 0],
            width: 0.4,
          }),
          jog.id as AnyNodeId,
        ),
      )
      const before = nodes()
      await view!.event('pointerdown', [2, 8])
      await view!.event('pointerup', [2, 8])
      await view!.event('click', [2, 8])
      expect(nodes()).toBe(before)
      expect(reason()).toBe('Window 3 needs this space.')
    })
  })

describe('fixtures moved together', () => {
  // Two traps joined by a drain.
  const drains = () => {
    const trap = (id: string, x: number) =>
      PipeTrapNode.parse({ id: `pipe-trap_${id}`, parentId: level.id, position: [x, 0.3, 0] })
    const [a, b] = [trap('a', 0), trap('b', 4)]
    const outlet = (node: PipeTrapNode) => {
      const ports = nodeRegistry.get('pipe-trap')!.ports!(node as never, {} as never)
      return ports.find(({ id }) => id !== 'inlet')!.position as [number, number, number]
    }
    const run = (id: string, path: [number, number, number][]) =>
      PipeSegmentNode.parse({ id: `pipe-segment_${id}`, parentId: level.id, path })
    const all = linkedPortFixture(
      Object.fromEntries(
        [a, b, run('own', [outlet(a), outlet(b)])].map((node) => [node.id, node]),
      ) as Record<string, AnyNode>,
    )
    storey(Object.values(all))
  }
  const path = () => (nodes()['pipe-segment_own'] as PipeSegmentNode).path
  const linked = () => (nodes()['pipe-segment_own'] as PipeSegmentNode).links.length

  test('the drain between them goes along, shown and saved', async () => {
    drains()
    const [from, to] = path()
    expect(linked()).toBe(2)
    await open('2d')
    await pickUp(['pipe-trap_a', 'pipe-trap_b'], [2, 2], [2, 3])
    const seen = shown('pipe-segment_own')!.path as number[][]
    expect(seen[0]![2]).toBeCloseTo(from![2] + 1)
    expect(seen.at(-1)![2]).toBeCloseTo(to![2] + 1)
    await view!.event('pointerdown', [2, 3])
    await view!.event('pointerup', [2, 3])
    expect(path() as unknown).toEqual(seen)
    expect(linked()).toBe(2)
  })

  // Two ceiling terminals joined by a duct between their collars.
  const terminals = async (more: AnyNode[] = []) => {
    const terminal = (id: string, x: number) =>
      DuctTerminalNode.parse({
        id: `duct-terminal_${id}`,
        parentId: level.id,
        position: [x, 0.3, 0],
      })
    const [a, b] = [terminal('a', 0), terminal('b', 4)]
    const collar = (node: AnyNode) =>
      nodeRegistry.get('duct-terminal')!.ports!(node as never, {} as never)[0]!.position
    const duct = DuctSegmentNode.parse({
      id: 'duct-segment_own',
      parentId: level.id,
      path: [collar(a), collar(b)],
    })
    const all = linkedPortFixture({ [a.id]: a, [b.id]: b, [duct.id]: duct } as never)
    storey([...(Object.values(all) as AnyNode[]), ...more])
    await open('2d')
  }
  const ends = () => {
    const { path } = nodes()['duct-segment_own'] as DuctSegmentNode
    return [path[0]!, path.at(-1)!].map(([x, , z]) => round([x, z]))
  }
  const collars = () =>
    ['a', 'b'].map((id) => {
      const [x, , z] = nodeRegistry.get('duct-terminal')!.ports!(
        nodes()[`duct-terminal_${id}`] as never,
        {} as never,
      )[0]!.position
      return round([x, z])
    })
  const joints = () => (nodes()['duct-segment_own'] as DuctSegmentNode).links

  test('one terminal carried off leaves the far end of the duct on the other', async () => {
    await terminals([ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [0, 0, 3] })])
    expect(joints()).toHaveLength(2)
    const [from, to] = ends()
    await carry(['duct-terminal_a', 'column_a'], [1, 1], [1, 2])
    expect(ends()).toEqual([[from![0], from![1]! + 1], to])
    expect(ends()).toEqual(collars())
    expect(joints()).toHaveLength(2)
  })

  test('both terminals turned take the duct round with them', async () => {
    await terminals()
    await pickUp(['duct-terminal_a', 'duct-terminal_b'], [2, 0], [2, 0.1])
    await view!.move([2, 0])
    await view!.key('r')
    await view!.key('r')
    await view!.event('pointerdown', [2, 0])
    await view!.event('pointerup', [2, 0])
    const [a, b] = collars()
    expect(Math.abs(a![0]! - b![0]!)).toBeLessThan(1e-3)
    expect(Math.abs(a![1]! - b![1]!)).toBeCloseTo(4)
    expect(ends()).toEqual([a, b])
    expect(joints()).toHaveLength(2)
  })

  test('one trap in the group takes the drain where it takes it alone', async () => {
    drains()
    const trap = nodes()['pipe-trap_a'] as PipeTrapNode
    const [x, y, z] = trap.position
    const alone = resolveConnectivityUpdates(analyzePortConnectivity(trap, nodes()), {
      ...trap,
      position: [x, y, z + 1],
    })!
    await act(async () =>
      useScene
        .getState()
        .createNode(
          ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [9, 0, 9] }),
          level.id as AnyNodeId,
        ),
    )
    await open('2d')
    await pickUp(['pipe-trap_a', 'column_a'], [2, 2], [2, 3])
    expect(alone.length).toBeGreaterThan(0)
    for (const { id, data } of alone) expect(shown(id)).toMatchObject(data)
  })
})
