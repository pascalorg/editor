import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ColumnNode,
  cornerPair,
  createSceneApi,
  initializeWallLayout,
  setWallGeometry,
  structureChangeBatch,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  editByHand,
  useEditor,
  useFloorplanMode,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { startGroupPickUp } from '../../../editor/src/components/editor/group-actions'
import { commitDimensionValue } from '../../../editor/src/components/editor-2d/renderers/floorplan-dimension-edit-overlay'
import { wallInspector } from '../wall/inspector'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'
import { planHandleDrag } from './plan-handle-drag'

// The walls a move puts in between two others: which of them close again, and what never does.

type At = [number, number]
const wall = (id: string, start: At, end: At, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end, ...extra })
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const get = (id: string) => nodes()[`wall_${id}`] as WallNode
const walls = () => Object.values(nodes()).filter((n) => n.type === 'wall') as WallNode[]
const line = ({ start, end }: WallNode) =>
  [start, end].map((point) => point.map((v) => Math.round(v * 1e4) / 1e4 + 0))
const reason = () => usePlacementPreview.getState().reason
const inHand = () => useInteractionScope.getState().scope.kind !== 'idle'
const update = (id: string, data: object) =>
  act(async () => useScene.getState().updateNode(id as AnyNodeId, data as Partial<AnyNode>))

let view: DrawnView | null = null
let stop = () => {}
afterEach(async () => {
  await view?.close()
  view = null
  stop()
  stop = () => {}
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

// The plan of the arrow keys measures the view with it.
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

for (const mode of ['2d', '3d'] as const) {
  const open = async (own: WallNode[], extra: AnyNode[] = [], rooms = true) => {
    storey([], mode)
    if (rooms) stop = detectRooms()
    initializeWallLayout(own)
    useScene.getState().applyNodeChanges({
      create: [...own, ...extra].map((node) => ({
        node,
        parentId: (node.parentId ?? level.id) as AnyNodeId,
      })),
    })
    useScene.temporal.getState().clear()
    useEditor.getState().setSnappingMode('wall', 'grid')
    useEditor.setState({ gridSnapStep: 0.1 })
    view = await openView(mode)
  }
  const move = async (id: string, from: At, to: At) => {
    await act(async () => useEditor.getState().setMovingNode(get(id)))
    await view!.move(from)
    await view!.click(to)
  }
  const together = async (ids: string[], from: At, to: At) => {
    await act(async () =>
      useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids as AnyNodeId[] }),
    )
    await act(async () => void startGroupPickUp({ grabbed: true }))
    await view!.move(from)
    await view!.move(to)
    await view!.event('pointerdown', to)
    await view!.event('pointerup', to)
  }

  /** A 10 by 8 room whose front is two walls, 15 and 30 cm thick. */
  const halves = (right = 0.3) => [
    wall('left', [0, 8], [5, 8], { thickness: 0.15 }),
    wall('right', [5, 8], [10, 8], { thickness: right }),
    wall('east', [10, 8], [10, 0]),
    wall('back', [10, 0], [0, 0]),
    wall('west', [0, 0], [0, 8]),
  ]
  /** The wall the last move put in. */
  const madeSince = (before: Record<string, AnyNode>) =>
    walls().filter(({ id }) => !before[id]) as WallNode[]

  describe(`${mode} the wall between two halves`, () => {
    test('one a person drew stays: at it and past it the move is refused, naming it', async () => {
      await open(
        [
          wall('front', [0, 9], [5, 9], { name: 'Wall 1' }),
          wall('return', [5, 9], [5, 8], { name: 'Wall 2' }),
        ],
        [],
        false,
      )
      const before = nodes()
      await move('front', [2, 9], [2, 8])
      for (const z of [8, 7]) {
        await view!.click([2, z])
        expect(nodes()).toBe(before)
        expect(inHand()).toBe(true)
        expect(reason()).toBe('Wall 2 would disappear. Delete or merge it first.')
      }
    })

    if (mode === '2d')
      test('is gone from the plan as it closes: its neighbours are drawn as they will be', async () => {
        await open(halves())
        await move('left', [2, 8], [2, 9])
        const drawn = () =>
          ['left', 'right'].map((id) =>
            [
              ...view!.plan!.dom.document.querySelectorAll(`[data-node-id="wall_${id}"] polygon`),
            ].map((one) => one.getAttribute('points')),
          )
        await act(async () => useEditor.getState().setMovingNode(get('left')))
        await view!.move([2, 9])
        await view!.move([2, 8])
        const held = drawn()
        await view!.click([2, 8])
        expect(held).toEqual(drawn())
      })

    for (const [what, data] of [
      ['its thickness', { thickness: 0.3 }],
      ['its name', { name: 'Wall 999' }],
      ['its role', { metadata: { roomBoundaryRole: 'partition' } }],
      ['its finish', { slots: { interior: 'library:brick' } }],
    ] as [string, object][])
      test(`one a move made stays once someone changed ${what}`, async () => {
        await open(halves())
        const start = nodes()
        await move('left', [2, 8], [2, 9])
        const [jog] = madeSince(start)
        await update(jog!.id, data)
        const before = nodes()
        await move('left', [2, 9], [2, 8])
        expect(nodes()).toBe(before)
        expect(inHand()).toBe(true)
        expect(reason()).toContain('would disappear')
      })

    test('one a move made closes again, though the halves are not as thick', async () => {
      await open(halves())
      const start = nodes()
      await move('left', [2, 8], [2, 9])
      expect(madeSince(start)).toHaveLength(1)
      await move('left', [2, 9], [2, 8])
      expect(nodes()).toEqual(start)
    })

    test('changed and changed back, it closes', async () => {
      await open(halves())
      const start = nodes()
      await move('left', [2, 8], [2, 9])
      const [jog] = madeSince(start)
      await update(jog!.id, { thickness: 0.3 })
      await update(jog!.id, { thickness: jog!.thickness })
      await move('left', [2, 9], [2, 8])
      expect(nodes()[jog!.id]).toBeUndefined()
    })

    test('moved past where it closes, it is the same wall on the other side', async () => {
      await open(halves())
      const start = nodes()
      await move('left', [2, 8], [2, 9])
      const [jog] = madeSince(start)
      await move('left', [2, 9], [2, 7])
      expect(madeSince(start).map(({ id }) => id)).toEqual([jog!.id])
      expect(line(nodes()[jog!.id] as WallNode).toSorted((a, b) => a[1]! - b[1]!)).toEqual([
        [5, 7],
        [5, 8],
      ])
      await move('left', [2, 7], [2, 8])
      expect(nodes()).toEqual(start)
    })

    test('a mark copied from another wall is no proof', async () => {
      await open(halves())
      const start = nodes()
      await move('left', [2, 8], [2, 9])
      const [jog] = madeSince(start)
      await view!.close()
      stop()
      const [left, ...rest] = halves()
      const { connector } = jog!
      await open([
        { ...left!, start: [0, 9], end: [5, 9] },
        wall('copy', jog!.start, jog!.end, { ...jog, id: 'wall_copy', links: [], connector }),
        ...rest.map((one) => (one.id === 'wall_west' ? { ...one, end: [0, 9] as At } : one)),
      ])
      const before = nodes()
      expect(get('copy').connector).toBe(connector!)
      await move('left', [2, 9], [2, 8])
      expect(nodes()).toBe(before)
      expect(reason()).toContain('would disappear')
    })
  })

  describe(`${mode} a corner with a window round it`, () => {
    const side = (host: string, along: number, end: 'start' | 'end', partner: string) =>
      WindowNode.parse({
        id: `window_${host}`,
        name: `Window ${host}`,
        parentId: `wall_${host}`,
        wallId: `wall_${host}`,
        position: [along, 1.5, 0],
        width: 1.2,
        corner: { end, partnerId: `window_${partner}`, post: 'none' },
      })
    const slanted = async (extra: AnyNode[] = []) => {
      const front = Math.hypot(6, 1)
      await open(
        [
          wall('front', [0, 1], [6, 0]),
          wall('east', [6, 0], [6, 5]),
          wall('back', [6, 5], [0, 5]),
          wall('west', [0, 5], [0, 1]),
        ],
        [side('front', front - 0.6, 'end', 'east'), side('east', 0.6, 'start', 'front'), ...extra],
      )
    }
    const kept = (x: number) => {
      const [front, east] = [get('front'), get('east')]
      expect(front.end).toEqual(east.start)
      expect(front.end[0]).toBeCloseTo(x)
      // On its own line still: only longer or shorter.
      expect(front.end[1]).toBeCloseTo(1 - x / 6)
      const [a, b] = ['front', 'east'].map((id) => nodes()[`window_${id}`] as WindowNode)
      expect([a!.corner?.partnerId, b!.corner?.partnerId] as string[]).toEqual([
        'window_east',
        'window_front',
      ])
      expect(b!.position[0]).toBeCloseTo(0.6)
      const length = Math.hypot(front.end[0] - front.start[0], front.end[1] - front.start[1])
      expect(a!.position[0]).toBeCloseTo(length - 0.6)
    }
    test('keeps it, whatever is moved with the wall', async () => {
      await slanted()
      await move('east', [6, 2.5], [7, 2.5])
      expect(walls()).toHaveLength(4)
      kept(7)
      await view!.close()
      stop()
      await slanted()
      await together(['wall_east', 'wall_back'], [6, 2.5], [7, 2.5])
      expect(walls()).toHaveLength(4)
      kept(7)
      await view!.close()
      stop()
      await slanted([ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [3, 0, 3] })])
      await together(['wall_east', 'column_a'], [6, 2.5], [7, 2.5])
      expect(walls()).toHaveLength(4)
      kept(7)
    })

    test('stops where the window needs the wall, and says so', async () => {
      await slanted()
      await act(async () => useEditor.getState().setMovingNode(get('east')))
      await view!.move([6, 2.5])
      await view!.move([0.5, 2.5])
      expect(reason()).toBe('Window front needs this space.')
      await view!.click([0.5, 2.5])
      expect(walls()).toHaveLength(4)
      kept(get('east').start[0])
      expect(get('east').start[0]).toBeGreaterThan(1.1)
    })

    test('where it cannot be kept the move is refused, naming the window', async () => {
      await open(
        [wall('front', [0, 0], [4, 0]), wall('east', [4, 0], [7, 3])],
        [side('front', 3.4, 'end', 'east'), side('east', 0.6, 'start', 'front')],
        false,
      )
      const before = nodes()
      await act(async () => useEditor.getState().setMovingNode(get('east')))
      await view!.move([5.5, 1.5])
      // Turned to run the way the front does, it would have no corner with that.
      await view!.key('r')
      expect(reason()).toBe('Window east needs this space.')
      await view!.click([5.5, 1.5])
      expect(nodes()).toBe(before)
      expect(inHand()).toBe(true)
    })
  })

  // Every way to change walls that a person or a command has, each with the same rule: the two
  // windows still go round the corner, or nothing is written and it is said which one is why.
  const selected = (...ids: string[]) =>
    act(async () =>
      useViewer.getState().setSelection({ levelId: level.id, selectedIds: ids as AnyNodeId[] }),
    )
  const byHand = (id: string, data: object) =>
    act(async () => void editByHand([{ id: id as AnyNodeId, data: data as Partial<AnyNode> }]))
  const byCommand = async (input: object) => {
    const plan = setWallGeometry(nodes(), {
      wallId: 'wall_a',
      mintId: (kind) => `${kind}_${crypto.randomUUID()}`,
      ...input,
    } as Parameters<typeof setWallGeometry>[1])
    if (plan.conflicts?.length) said = plan.conflicts[0]!.message
    else
      await act(async () =>
        useScene.getState().applyNodeChanges(structureChangeBatch(plan.changes)),
      )
  }
  let said = ''
  const ENTRIES: Record<string, () => Promise<unknown>> = {
    'its end dragged': async () => {
      const drag = planHandleDrag('wall_a', 'end', [6, 0])
      drag.move([6, 0.1])
      said = reason() ?? ''
      drag.release()
    },
    'the other end of the corner dragged': async () => {
      const drag = planHandleDrag('wall_b', 'start', [6, 0])
      drag.move([6, 0.1])
      said = reason() ?? ''
      drag.release()
    },
    'the far end dragged': async () => {
      const drag = planHandleDrag('wall_b', 'end', [12, 1.1])
      drag.move([12, 0.5])
      said = reason() ?? ''
      drag.release()
    },
    'an end typed': () => byHand('wall_a', { end: [6, 0.1] }),
    'the far end typed': () => byHand('wall_b', { end: [12, 0.5] }),
    'a length typed': async () => {
      const sceneApi = createSceneApi(useScene)
      const { wall_a } = nodes()
      await act(async () =>
        wallInspector.commit!(wall_a as WallNode, { length: 6.5 }, { sceneApi } as never),
      )
      expect(get('a').end[0]).toBeCloseTo(6.5)
      expect((nodes().window_a as WindowNode).position[0]).toBeCloseTo(5.9)
    },
    'a length typed on the plan': () =>
      act(async () => {
        const outcome = commitDimensionValue({
          target: {
            ownerNodeId: 'wall_a' as AnyNodeId,
            witnessStart: [6, 0],
            witnessEnd: [0, 0],
            value: 6,
          },
          nextLength: 6.5,
        })
        if (!outcome.ok) said = outcome.reason
      }),
    'an end by a command': () => byCommand({ end: [6, 0.1] }),
    'the whole wall by a command': () => byCommand({ start: [0, 0.1], end: [6, 0.1] }),
    'the wall moved': () => move('a', [3, 0], [3, 0.1]),
    'the other wall moved': () => move('b', [9, 0.55], [9, 0.45]),
    'a wall moved with a column': () => together(['wall_a', 'column_a'], [3, 0], [3, 0.1]),
    'both walls moved': () => together(['wall_a', 'wall_b'], [3, 0], [3, 1]),
    'both walls turned': async () => {
      await selected('wall_a', 'wall_b')
      await view!.key('r', { code: 'KeyR' })
    },
    'one wall and a column turned': async () => {
      await selected('wall_b', 'column_a')
      await view!.key('r', { code: 'KeyR' })
    },
    ...(mode === '2d' && {
      'an arrow key': async () => {
        await selected('wall_a')
        for (let i = 0; i < 4; i++) await view!.key('ArrowDown', { code: 'ArrowDown' })
      },
    }),
  }
  test.each(Object.keys(ENTRIES))(`${mode} a corner with a window round it: %s`, async (entry) => {
    const side = (host: string, along: number, end: 'start' | 'end', partner: string) =>
      WindowNode.parse({
        id: `window_${host}`,
        name: `Window ${host}`,
        parentId: `wall_${host}`,
        wallId: `wall_${host}`,
        position: [along, 1.5, 0],
        width: 1.2,
        corner: { end, partnerId: `window_${partner}`, post: 'none' },
      })
    await open(
      [wall('a', [0, 0], [6, 0]), wall('b', [6, 0], [12, 1.1])],
      [
        side('a', 5.4, 'end', 'b'),
        side('b', 0.6, 'start', 'a'),
        ColumnNode.parse({ id: 'column_a', parentId: level.id, position: [3, 0, 3] }),
      ],
      false,
    )
    said = ''
    const before = nodes()
    const words = () =>
      [said, reason(), useFloorplanMode.getState().notice?.message].filter(Boolean).join(' ')
    await ENTRIES[entry]!()
    const written = nodes() !== before
    for (const id of ['window_a', 'window_b']) {
      const window = nodes()[id] as WindowNode
      expect(window.corner).toEqual((before[id] as WindowNode).corner!)
      expect(cornerPair(nodes(), window)).not.toBeNull()
    }
    if (!written) expect(words()).toMatch(/Window [ab]|needs this space/)
    useFloorplanMode.getState().dismissNotice()
  })

  describe(`${mode} a curve on a curve`, () => {
    test('is refused along the same arc, however short the piece', async () => {
      const offset = 12.5 - Math.sqrt(12.5 ** 2 - 0.55 ** 2)
      const z = 10.5 - Math.sqrt(12.5 ** 2 - 0.55 ** 2)
      await open(
        [
          wall('long', [0, 0], [20, 0], { curveOffset: 5 }),
          wall('short', [9.45, z], [10.55, z], { curveOffset: offset, name: 'Bow' }),
        ],
        [],
        false,
      )
      const before = nodes()
      await act(async () => useEditor.getState().setMovingNode(get('long')))
      await view!.move([10, 0])
      await view!.click([10, 3])
      expect(nodes()).toBe(before)
      expect(reason()).toBe('Bow is already there.')
    })
  })
}
