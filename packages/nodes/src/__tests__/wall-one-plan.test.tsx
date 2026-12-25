import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  DoorNode,
  emitter,
  initializeWallLayout,
  sceneRegistry,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  duplicateNodeAndPickUp,
  sceneLayout,
  selectWallDrawVariant,
  sfxEmitter,
  swallowNextClick,
  useDrawingFamilyPreview,
  useEditor,
  useFloorplanMode,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { BoxGeometry, Mesh } from 'three'
import { wallHandles } from '../wall/handles'
import { type DrawnView, openView, storey } from './drawn-views'
import { installEditorScene, level } from './editor-scene'
import { planHandleDrag } from './plan-handle-drag'

// What a wall gesture shows is what its release writes, in the real plan and the real canvas.

type At = [number, number]
const wall = (id: string, start: At, end: At, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end, ...extra })
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const walls = () => Object.values(nodes()).filter((n) => n.type === 'wall') as WallNode[]
const line = (id: string) => {
  const { start, end } = nodes()[`wall_${id}`] as WallNode
  return [start, end].map((point) => point.map((v) => Math.round(v * 1e4) / 1e4 + 0))
}
const shown = (id: string) =>
  useLiveNodeOverrides.getState().get(id as AnyNodeId) as Record<string, unknown> | undefined
const steps = () => useScene.temporal.getState().pastStates.length
const reason = () => usePlacementPreview.getState().reason
const inHand = () => useInteractionScope.getState().scope.kind !== 'idle'
/** An event of the window itself, whichever view is open. */
const send = (type: string, extra: object = {}) => {
  const { Event: Kind = Event } = window as unknown as { Event?: typeof Event }
  const event = Object.assign(new Kind(type, { cancelable: true, bubbles: true }), extra)
  window.dispatchEvent(event)
  return event
}
const HERE = 'There is already a wall here.'
const THERE = (name: string) => `${name} is already there.`

let view: DrawnView | null = null
afterEach(async () => {
  if (useFloorplanMode.getState().notice) useFloorplanMode.getState().dismissNotice()
  await view?.close()
  view = null
  useScene.document.transient.clearAll()
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

/** The walls joined where they meet, and what they carry. */
const seedScene = (own: WallNode[], extra: AnyNode[] = []) => {
  useScene.getState().applyNodeChanges({
    create: [...own, ...extra].map((node) => ({
      node,
      parentId: (node.parentId ?? level.id) as AnyNodeId,
    })),
  })
  useScene.temporal.getState().clear()
  useEditor.getState().setSnappingMode('wall', 'grid')
  useEditor.setState({ gridSnapStep: 0.5 })
}
const onWall = (kind: typeof DoorNode | typeof WindowNode, id: string, host: string, extra = {}) =>
  kind.parse({ id, parentId: `wall_${host}`, wallId: `wall_${host}`, ...extra } as never)
const inWorld = (id: string) => {
  const node = nodes()[id] as WindowNode
  const { start, end } = nodes()[node.parentId!] as WallNode
  const length = Math.hypot(end[0] - start[0], end[1] - start[1])
  return start.map((v, i) => v + ((end[i]! - v) * node.position[0]) / length)
}

for (const mode of ['2d', '3d'] as const) {
  const other = mode === '2d' ? '3d' : '2d'
  const carry = async (id: string, from: At, own: WallNode[]) => {
    storey([], mode)
    seedScene(own)
    view = await openView(mode)
    await act(async () => useEditor.getState().setMovingNode(nodes()[`wall_${id}`]!))
    await view.move(from)
    return view
  }

  describe(`${mode} whole-wall move over another wall`, () => {
    const first = () => wall('first', [0, 0], [4, 0])
    const second = (z = 3) =>
      wall('second', [1, z], [3, z], { name: 'Chimney wall', thickness: 0.25 })

    test('is refused with its reason where it would stand in another wall, and goes on', async () => {
      const v = await carry('first', [2, 0], [first(), second()])
      await v.move([2, 3])
      expect(reason()).toBe(THERE('Chimney wall'))
      const before = nodes()
      await v.click([2, 3])
      expect(nodes()).toBe(before)
      expect(inHand()).toBe(true)
      await v.click([2, 2])
      expect(line('first')).toEqual([
        [0, 2],
        [4, 2],
      ])
      expect(nodes().wall_second).toBe(before.wall_second!)
      expect(steps()).toBe(1)
    })

    test('is refused on one that is a little askew, and the partition on that keeps its join', async () => {
      const askew = wall('askew', [1, 3], [3, 3.03], { name: 'Askew wall' })
      const own = [first(), askew, wall('partition', [2, 3.015], [2, 6])]
      initializeWallLayout(own)
      const v = await carry('first', [2, 0], own)
      const { links } = nodes().wall_askew as WallNode
      expect(links).toMatchObject([{ port: 'through', target: 'wall_partition' }])
      await v.move([2, 3])
      expect(reason()).toBe(THERE('Askew wall'))
      const before = nodes()
      await v.click([2, 3])
      expect(nodes()).toBe(before)
      expect(inHand()).toBe(true)
    })

    test('a wall someone else puts there after the last preview is shown first, then kept', async () => {
      const v = await carry('first', [2, 0], [first(), second(6)])
      await v.move([2, 3])
      expect(reason()).toBeFalsy()
      await act(async () =>
        useScene.getState().updateNode('wall_second' as AnyNodeId, { start: [1, 3], end: [3, 3] }),
      )
      const before = nodes()
      await v.event('pointerdown', [2, 3])
      await v.event('pointerup', [2, 3])
      await v.event('click', [2, 3])
      expect(nodes()).toBe(before)
      expect(reason()).toBe(THERE('Chimney wall'))
      expect(inHand()).toBe(true)
    })

    test('a wall that comes to follow after the last preview is shown before it is written', async () => {
      const v = await carry('first', [2, 0], [first(), wall('side', [4, -5], [6, -5])])
      await v.move([2, 1])
      await act(async () => {
        useScene.getState().deleteNode('wall_side' as AnyNodeId)
        const [own, corner] = [
          { ...(nodes().wall_first as WallNode) },
          wall('corner', [4, 0], [4, -4]),
        ]
        initializeWallLayout([own, corner])
        useScene.getState().applyNodeChanges({
          create: [{ node: corner, parentId: level.id as AnyNodeId }],
          update: [{ id: own.id as AnyNodeId, data: { links: own.links } }],
        })
      })
      const before = nodes()
      // Let go exactly where the pointer rests: nothing has shown the corner wall yet.
      await v.event('pointerdown', [2, 1])
      await v.event('pointerup', [2, 1])
      await v.event('click', [2, 1])
      expect(nodes()).toBe(before)
      expect(shown('wall_corner')).toMatchObject({ start: [4, 1] })
      await v.click([2, 1])
      expect(line('corner')[0]).toEqual([4, 1])
      expect(line('first')[1]).toEqual([4, 1])
    })

    test('a bare wall built just the same is not taken over either', async () => {
      const v = await carry('first', [2, 0], [first(), wall('second', [1, 3], [3, 3])])
      const before = nodes()
      await v.move([2, 3])
      expect(reason()).toBe(HERE)
      expect(shown('wall_second')).toBeUndefined()
      await v.click([2, 3])
      expect(nodes()).toBe(before)
      expect(inHand()).toBe(true)
    })
  })

  describe(`${mode} a copy in hand`, () => {
    test('stays in hand when the view is switched, and is built once by the click', async () => {
      storey([], mode)
      seedScene([wall('first', [0, 0], [4, 0])])
      view = await openView(mode)
      await act(async () => duplicateNodeAndPickUp(nodes().wall_first!))
      await view.move([2, 1])
      await view.move([2, 2])
      await view.close()
      useEditor.getState().setViewLayout(sceneLayout(other))
      view = await openView(other)
      expect(walls()).toHaveLength(2)
      await view.close()
      useEditor.getState().setViewLayout(sceneLayout(mode))
      view = await openView(mode)
      await view.move([2, 2])
      await view.click([2, 2])
      expect(walls()).toHaveLength(2)
      const copy = walls().find(({ id }) => id !== 'wall_first')!
      expect([copy.start[1], copy.end[1]]).toEqual([2, 2])
      expect(copy.metadata?.isNew).toBeUndefined()
      expect(useViewer.getState().selection.selectedIds).toEqual([copy.id])
      expect(steps()).toBe(1)
      expect(inHand()).toBe(false)
    })

    test('goes when it is let go of with no view holding it', async () => {
      storey([], mode)
      seedScene([wall('first', [0, 0], [4, 0])])
      view = await openView(mode)
      await act(async () => duplicateNodeAndPickUp(nodes().wall_first!))
      await view.move([2, 1])
      await view.close()
      view = null
      await act(async () => useEditor.getState().setMovingNode(null))
      expect(walls()).toHaveLength(1)
      expect(steps()).toBe(0)
    })

    test('is refused on the wall it was copied from', async () => {
      storey([], mode)
      seedScene([wall('first', [0, 0], [4, 0])])
      view = await openView(mode)
      await act(async () => duplicateNodeAndPickUp(nodes().wall_first!))
      await view.move([2, 1])
      await view.click([2, 0])
      expect(reason()).toBe(HERE)
      expect(steps()).toBe(0)
      expect(inHand()).toBe(true)
    })
  })

  describe(`${mode} drawing on walls that stand`, () => {
    const arm = async (own: WallNode[]) => {
      storey([], mode)
      seedScene(own)
      selectWallDrawVariant('walls')
      useEditor.getState().armToolMode({ mode: 'build', tool: 'wall' })
      view = await openView(mode)
      return view
    }
    const draft = () => useDrawingFamilyPreview.getState().preview

    test('a wall built otherwise is never replaced: it says so while drawing', async () => {
      const v = await arm([wall('old', [0, 0], [4, 0], { thickness: 0.3, name: 'Old' })])
      await v.click([0, 0])
      await v.move([4, 0])
      expect(draft()?.reason).toBe(THERE('Old'))
      const before = nodes()
      await v.click([4, 0])
      expect(nodes()).toBe(before)
    })

    test('past the end of one, only what is missing is built', async () => {
      const v = await arm([wall('old', [0, 0], [4, 0], { thickness: 0.3 })])
      const before = nodes().wall_old as WallNode
      await v.click([1, 0])
      await v.click([6, 0])
      expect(line('old')).toEqual([
        [0, 0],
        [4, 0],
      ])
      expect((nodes().wall_old as WallNode).thickness).toBe(before.thickness)
      const [own] = walls().filter(({ id }) => id !== 'wall_old')
      expect(line(own!.id.slice(5))).toEqual([
        [4, 0],
        [6, 0],
      ])
      expect(walls()).toHaveLength(2)
    })

    test('a wall inside the body of a thicker one is refused, though the lines are apart', async () => {
      const v = await arm([wall('old', [0, 0.1], [4, 0.1], { thickness: 0.3, name: 'Old' })])
      await v.click([-1, 0])
      await v.move([5, 0])
      expect(draft()?.reason).toBe(THERE('Old'))
      const before = nodes()
      await v.click([5, 0])
      expect(nodes()).toBe(before)
    })

    test('a wall someone else puts on the line after the last preview is shown before it is built', async () => {
      const v = await arm([])
      await v.click([0, 0])
      await v.move([6, 0])
      await act(async () =>
        useScene.getState().createNode(wall('peer', [2, 0], [4, 0], { thickness: 0.3 }), level.id),
      )
      // The release itself, with no move in between.
      for (const type of ['pointerdown', 'pointerup', 'click']) await v.event(type, [6, 0])
      expect(walls()).toHaveLength(1)
      expect(draft()).not.toBeNull()
      await v.click([6, 0])
      expect(line('peer')).toEqual([
        [2, 0],
        [4, 0],
      ])
      expect(walls()).toHaveLength(3)
    })

    test('a corner window someone else puts on the wall it runs into is shown to move over first', async () => {
      const own = [wall('front', [0, 0], [6, 0]), wall('side', [6, 0], [6, 4])]
      initializeWallLayout(own)
      const v = await arm(own)
      await v.click([2, -3])
      await v.move([2, 0])
      const at = (id: string, host: string, along: number, end: string, partner: string) =>
        onWall(WindowNode, id, host, {
          position: [along, 1.5, 0],
          width: 1.2,
          corner: { end, partnerId: partner, post: 'none' },
        })
      await act(async () =>
        useScene.getState().applyNodeChanges({
          create: [
            at('window_a', 'front', 5.4, 'end', 'window_b'),
            at('window_b', 'side', 0.6, 'start', 'window_a'),
          ].map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
        }),
      )
      const before = nodes()
      for (const type of ['pointerdown', 'pointerup', 'click']) await v.event(type, [2, 0])
      expect(nodes()).toBe(before)
      await v.click([2, 0])
      expect(walls()).toHaveLength(4)
      expect(inWorld('window_a')[0]).toBeCloseTo(5.4)
      expect((nodes().window_a as WindowNode).parentId).not.toBe('wall_front')
      expect((nodes().window_b as WindowNode).corner?.partnerId as string).toBe('window_a')
    })

    test('a wall it runs into is divided and keeps its id', async () => {
      const v = await arm([wall('old', [0, 0], [4, 0], { name: 'Old' })])
      await v.click([2, 3])
      await v.click([2, 0])
      expect(line('old')).toEqual([
        [0, 0],
        [2, 0],
      ])
      expect(walls()).toHaveLength(3)
    })
  })

  describe(`${mode} pulling a wall out of an end`, () => {
    const pull = async () => {
      storey([], mode)
      seedScene([wall('old', [0, 0], [4, 0], { thickness: 0.1 })])
      view = await openView(mode)
      const source = nodes().wall_old as WallNode
      const handle = wallHandles(source, createSceneApi(useScene)).filter(
        (h) => h.kind === 'action',
      )[1]!
      await act(async () => handle.onActivate(source, createSceneApi(useScene), {} as never))
      return view
    }
    const drawn = () => walls().filter(({ id }) => id !== 'wall_old')

    test('goes on from the wall as someone else left it', async () => {
      const v = await pull()
      await v.move([6, 0], { buttons: 1 })
      await act(async () =>
        useScene.getState().updateNode('wall_old' as AnyNodeId, { end: [5, 0], thickness: 0.3 }),
      )
      await v.event('pointerup', [6, 0])
      expect(line('old')).toEqual([
        [0, 0],
        [5, 0],
      ])
      expect((nodes().wall_old as WallNode).thickness).toBe(0.3)
      expect(drawn().map(({ start, end, thickness }) => [start, end, thickness])).toEqual([
        [[5, 0], [6, 0], 0.3],
      ])
    })

    test('every leg goes on from the one before as someone else left it', async () => {
      const v = await pull()
      await v.move([6, 0], { buttons: 1 })
      await v.event('pointerup', [6, 0])
      const [leg] = drawn()
      expect(line(leg!.id.slice(5))[1]).toEqual([6, 0])
      await v.move([6, 3])
      await act(async () =>
        useScene.getState().updateNode(leg!.id, { end: [7, 0], thickness: 0.3 }),
      )
      await v.move([7, 3.5])
      await v.click([7, 3.5])
      const second = drawn().find(({ id }) => id !== leg!.id)!
      expect(line(second.id.slice(5))).toEqual([
        [7, 0],
        [7, 3.5],
      ])
      expect(second.thickness).toBe(0.3)
      // Taken away, the run has nothing left to go on from.
      await v.move([9, 3.5])
      await act(async () => useScene.getState().deleteNode(second.id))
      expect(useEditor.getState().mode).toBe('select')
      expect(drawn()).toHaveLength(1)
    })

    test('goes on from its own end when someone divides the leg before', async () => {
      const v = await pull()
      await v.move([6, 0], { buttons: 1 })
      await v.event('pointerup', [6, 0])
      const [leg] = drawn()
      await v.move([6, 3])
      await act(async () => {
        const piece = { ...leg!, id: 'wall_piece', start: [5, 0], links: [] } as never as WallNode
        useScene.getState().applyNodeChanges({
          create: [{ node: piece, parentId: level.id as AnyNodeId }],
          update: [{ id: leg!.id, data: { end: [5, 0] } as Partial<AnyNode> }],
        })
      })
      await v.move([6, 3.5])
      await v.click([6, 3.5])
      const last = drawn().find(({ id }) => id !== leg!.id && id !== 'wall_piece')!
      expect(line(last.id.slice(5))).toEqual([
        [6, 0],
        [6, 3.5],
      ])
    })

    test('ends with the wall it is pulled from', async () => {
      const v = await pull()
      await v.move([6, 0], { buttons: 1 })
      await act(async () => useScene.getState().deleteNode('wall_old' as AnyNodeId))
      expect(useEditor.getState().mode).toBe('select')
      await v.event('pointerup', [6, 0])
      expect(walls()).toHaveLength(0)
    })

    test('let go outside the view, where nothing of it shows, it builds nothing', async () => {
      const v = await pull()
      await v.move([6, 0], { buttons: 1 })
      await act(async () => emitter.emit('grid:leave' as never, undefined as never))
      await act(async () => void send('pointerup', { pointerId: 1, button: 0 }))
      expect(drawn()).toHaveLength(0)
      expect(steps()).toBe(0)
      expect(useEditor.getState().mode).toBe('select')
      // The click of that release is the pull's too, and selects nothing.
      expect(send('click', { pointerId: 1, detail: 1 }).defaultPrevented).toBe(true)
      expect(send('click', { pointerId: 1, detail: 1 }).defaultPrevented).toBe(false)
    })

    test.each(['blur', 'a new press'])('a release never heard builds nothing (%s)', async (how) => {
      const v = await pull()
      await v.move([6, 0], { buttons: 1 })
      if (how === 'blur') await act(async () => void send('blur'))
      // Back at the editor, a button of the toolbar: its press, its release, its click.
      await v.event('pointerdown', [6, 2])
      await v.event('pointerup', [6, 2])
      expect(drawn()).toHaveLength(0)
      expect(steps()).toBe(0)
      expect(useEditor.getState().mode).toBe('select')
      expect(send('click', { pointerId: 1, detail: 1 }).defaultPrevented).toBe(false)
    })
  })
}

test('3d: a carried wall is never what the pointer is on', async () => {
  storey([], '3d')
  seedScene([wall('first', [0, 0], [4, 0]), wall('second', [0, -3], [4, -3])])
  useEditor.setState({ gridSnapStep: 0.1 })
  view = await openView('3d')
  // Both walls stand 2.5 m high where they are drawn.
  for (const [id, z] of [
    ['wall_first', 0],
    ['wall_second', -3],
  ] as const) {
    const body = new Mesh(new BoxGeometry(4, 2.5, 0.1))
    body.position.set(2, 1.25, z)
    body.updateMatrixWorld()
    sceneRegistry.nodes.set(id, body)
  }
  await act(async () => useEditor.getState().setMovingNode(nodes().wall_first!))
  // The ground seen through a point half way up it, just behind the wall and just behind the other
  // one: its body is in the way.
  const seen = (z: number): [number, number] => [2, 2 + ((z - 2) * 20) / 18.75]
  for (const z of [-0.2, -3.2]) {
    await view.move(seen(z))
    expect((shown('wall_first') as unknown as WallNode | undefined)?.start[1]).toBeCloseTo(z)
  }
  await view.click(seen(-0.2))
  expect(line('first')).toEqual([
    [0, -0.2],
    [4, -0.2],
  ])
})

test('3d: put down by the canvas click, the next button pressed keeps its click', async () => {
  storey([], '3d')
  seedScene([wall('first', [0, 0], [4, 0])])
  view = await openView('3d')
  await act(async () => useEditor.getState().setMovingNode(nodes().wall_first!))
  await view.move([2, 1])
  await view.click([2, 1])
  expect(line('first')[0]).toEqual([0, 1])
  send('pointerdown', { pointerId: 1, button: 0 })
  send('pointerup', { pointerId: 1, button: 0 })
  expect(send('click', { pointerId: 1, detail: 1 }).defaultPrevented).toBe(false)
  // And one that ends on the release still takes the click that follows it.
  swallowNextClick()
  expect(send('click', { detail: 1 }).defaultPrevented).toBe(true)
})

describe('dragging a wall by its end', () => {
  const corner = () => {
    const [a, b] = [wall('a', [0, 0], [6, 0]), wall('b', [6, 0], [6, 5])]
    initializeWallLayout([a, b])
    const side = (id: string, host: string, along: number, end: string, partner: string) =>
      onWall(WindowNode, id, host, {
        position: [along, 1.5, 0],
        width: 1.2,
        corner: { end, partnerId: partner, post: 'none' },
      })
    storey([])
    seedScene(
      [a, b],
      [
        side('window_a', 'a', 5.4, 'end', 'window_b'),
        side('window_b', 'b', 0.6, 'start', 'window_a'),
        onWall(DoorNode, 'door_a', 'a', { position: [2, 1.05, 0] }),
      ],
    )
  }

  test.each([-1, 0.5])('from its free start to x=%s its corner window and its door stay', (x) => {
    corner()
    const drag = planHandleDrag('wall_a', 'start', [0, 0])
    drag.move([x, 0])
    expect(useLiveTransforms.getState().transforms.get('window_a')?.position[0]).toBeCloseTo(
      5.4 - x,
    )
    drag.release()
    expect(line('a')).toEqual([
      [x, 0],
      [6, 0],
    ])
    expect(inWorld('window_a')[0]).toBeCloseTo(5.4)
    expect(inWorld('window_b')[1]).toBeCloseTo(0.6)
    expect(inWorld('door_a')[0]).toBeCloseTo(2)
    expect((nodes().window_a as WindowNode).corner?.partnerId as string).toBe('window_b')
    expect((nodes().window_b as WindowNode).corner?.partnerId as string).toBe('window_a')
    expect(steps()).toBe(1)
  })

  test('onto a wall someone else puts there since, it divides it only once that was shown', () => {
    storey([])
    seedScene([wall('a', [0, 0], [4, 0])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([6, 0])
    useScene
      .getState()
      .createNode(wall('peer', [6, -3], [6, 3], { name: 'Peer' }), level.id as AnyNodeId)
    const before = nodes()
    drag.release()
    expect(nodes()).toBe(before)
    const again = planHandleDrag('wall_a', 'end', [4, 0])
    again.move([6, 0])
    again.release()
    expect(line('a')[1]).toEqual([6, 0])
    expect((nodes().wall_peer as WallNode).end).toEqual([6, 0])
  })

  test('from the corner both windows go with it and the door stays', () => {
    corner()
    const drag = planHandleDrag('wall_a', 'end', [6, 0])
    drag.move([7, 0])
    drag.release()
    expect(inWorld('window_a')[0]).toBeCloseTo(6.4)
    expect(inWorld('window_b')[0]).toBeCloseTo(7 - 0.6 / Math.hypot(1, 5))
    expect(inWorld('door_a')[0]).toBeCloseTo(2)
    expect((nodes().window_a as WindowNode).corner?.partnerId as string).toBe('window_b')
  })

  test('it stops where a door needs the wall, and says why', () => {
    corner()
    const drag = planHandleDrag('wall_a', 'start', [0, 0])
    drag.move([5, 0])
    expect(reason()).toContain('needs this space')
    const { start } = shown('wall_a') as unknown as { start: At }
    expect(start[0]).toBeLessThan(5)
    drag.release()
    expect((nodes().wall_a as WallNode).start).toEqual(start)
    expect(nodes().door_a).toBeDefined()
  })

  test('it stops at the door even where joining a wall nearby would take a little more', () => {
    const own = [wall('a', [0, 0], [2, 0]), wall('t', [0.9, 3], [0.86, 0])]
    initializeWallLayout(own)
    storey([])
    seedScene(own, [onWall(DoorNode, 'door_a', 'a', { position: [1.4, 1.05, 0], width: 0.9 })])
    const drag = planHandleDrag('wall_a', 'end', [2, 0])
    drag.move([0.3, 0])
    const { end } = shown('wall_a') as unknown as { end: At }
    expect(end[0]).toBeGreaterThanOrEqual(0.9)
    drag.release()
    expect((nodes().wall_a as WallNode).end).toEqual(end)
    expect(nodes().door_a).toBeDefined()
    expect(steps()).toBe(1)
  })

  test.each([
    ['start', -0.5, 1, 2.5, null],
    ['end', 5, 1, 2.5, null],
    // The window slides to stay on the wall and the door makes room, until the two fill it.
    ['end', 2.5, 0.85, 1.9, null],
    ['end', 1.5, 0.45, 1.5, 'Front window needs this space.'],
    ['start', 5.5, 4.35, 5.4, 'Door needs this space.'],
  ] as const)(
    'its %s at x=%s keeps the door and the window on the wall, shown and saved',
    (end, x, door, window, why) => {
      storey([])
      seedScene(
        [wall('a', [0, 0], [6, 0])],
        [
          onWall(DoorNode, 'door_a', 'a', { position: [1, 1.05, 0], width: 0.9 }),
          onWall(WindowNode, 'window_a', 'a', {
            name: 'Front window',
            position: [2.5, 1.5, 0],
            width: 1.2,
          }),
        ],
      )
      const drag = planHandleDrag('wall_a', end, end === 'start' ? [0, 0] : [6, 0])
      drag.move([x, 0])
      const line = shown('wall_a') as unknown as { start: At }
      const placed = (id: string) =>
        line.start[0] +
        (useLiveTransforms.getState().transforms.get(id)?.position ??
          (nodes()[id] as DoorNode).position)[0]
      const seen = [placed('door_a'), placed('window_a')]
      expect(seen[0]).toBeCloseTo(door, 3)
      expect(seen[1]).toBeCloseTo(window, 3)
      expect(reason()).toBe(why)
      drag.release()
      expect(inWorld('door_a')[0]).toBeCloseTo(seen[0]!, 3)
      expect(inWorld('window_a')[0]).toBeCloseTo(seen[1]!, 3)
      expect(steps()).toBe(1)
    },
  )

  test('over a wall that stands it is refused, and nothing is written or sounds', () => {
    storey([])
    seedScene([
      wall('a', [0, 0], [4, 0]),
      wall('b', [6, 0], [9, 0], { name: 'Chimney wall', thickness: 0.3 }),
    ])
    const heard: string[] = []
    const hear = () => heard.push('place')
    sfxEmitter.on('sfx:item-place', hear)
    const before = nodes()
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([8, 0])
    expect(reason()).toBe(HERE)
    drag.release()
    sfxEmitter.off('sfx:item-place', hear)
    expect(nodes()).toBe(before)
    expect(heard).toEqual([])
  })
})
