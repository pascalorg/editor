import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ColumnNode,
  cornerPair,
  createSceneApi,
  initializeWallLayout,
  LevelNode,
  porchPartOf,
  railingWallDefaults,
  SeparatorNode,
  setWallGeometry,
  structureChangeBatch,
  useLiveNodeOverrides,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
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

// The walls a move puts in between two others: and those a person drew: what a move makes of them.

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
    test('one a person drew closes too, and undo brings it back', async () => {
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
      expect(walls().map(({ id }) => id as string)).toEqual(['wall_front'])
      act(() => useScene.temporal.getState().undo())
      expect(nodes()).toEqual(before)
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

    // What a person changes on it, and what the scene fits to it after the release.
    const tiles = (artifact: string) => ({
      kind: 'script',
      language: 'three',
      script: 'a'.repeat(64),
      artifact: artifact.repeat(64),
      inputs: artifact.repeat(16),
      manifest: {
        parts: [],
        slots: [],
        bounds: { min: [0, 0, 0], max: [1, 2.5, 0.01] },
        triangles: 12,
      },
    })
    for (const [what, data] of [
      ['its thickness', { thickness: 0.3 }],
      ['its name', { name: 'Wall 999' }],
      ['its finish', { slots: { interior: 'library:brick' } }],
      ['its tiles, fitted to its length', { finishScripts: { a: tiles('b') } }],
    ] as [string, object][])
      test(`one a move made closes whatever became of ${what}, saved and loaded too`, async () => {
        for (const loaded of [false, true]) {
          await open(
            halves().map((one) => ({ ...one, finishScripts: { a: tiles('c') } }) as WallNode),
          )
          const start = nodes()
          await move('left', [2, 8], [2, 9])
          const [jog] = madeSince(start)
          await update(jog!.id, data)
          if (loaded)
            await act(async () => {
              const { nodes, rootNodeIds } = JSON.parse(JSON.stringify(useScene.getState()))
              useScene.getState().setScene(nodes, rootNodeIds)
            })
          const before = nodes()
          await move('left', [2, 9], [2, 8])
          expect(nodes()[jog!.id]).toBeUndefined()
          expect(walls()).toHaveLength(5)
          expect(Object.values(nodes()).filter(({ type }) => type === 'zone')).toHaveLength(1)
          act(() => useScene.temporal.getState().undo())
          expect(nodes()).toEqual(before)
          await view!.close()
          stop()
        }
      })

    test('what is on it, ends on it or names it keeps it, and is named', async () => {
      const window = (host: string) =>
        WindowNode.parse({
          id: 'window_a',
          name: 'Window 3',
          parentId: host,
          wallId: host,
          position: [0.5, 1.5, 0],
          width: 0.4,
        })
      const from: [string, (jog: WallNode) => AnyNode][] = [
        ['Window 3', (jog) => window(jog.id)],
        [
          'Post',
          (jog) =>
            ColumnNode.parse({
              id: 'column_a',
              name: 'Post',
              parentId: level.id,
              position: [5, 0, 8.5],
              metadata: { beside: jog.id },
            }),
        ],
        ['Shelf wall', () => wall('t', [5, 8.5], [7, 8.5], { name: 'Shelf wall' })],
      ]
      for (const [name, made] of from) {
        await open(halves(), [], false)
        const start = nodes()
        await move('left', [2, 8], [2, 9])
        const [jog] = madeSince(start)
        const node = made(jog!)
        await act(async () => {
          const { links } = nodes()[jog!.id] as WallNode
          const own = { mode: 'linked', port: 'start', target: jog!.id, targetPort: 'through' }
          const back = { mode: 'linked', port: 'through', target: node.id, targetPort: 'start' }
          const ends = node.type === 'wall'
          useScene.getState().applyNodeChanges({
            create: [
              {
                node: (ends ? { ...node, links: [own] } : node) as AnyNode,
                parentId: node.parentId as AnyNodeId,
              },
            ],
            update: ends
              ? [{ id: jog!.id, data: { links: [...links, back] } as Partial<AnyNode> }]
              : [],
          })
        })
        const before = nodes()
        await act(async () => useEditor.getState().setMovingNode(get('left')))
        await view!.move([2, 9])
        await view!.move([2, 8])
        expect(reason()).toBe(`${name} needs this space.`)
        await view!.key('Escape')
        expect(nodes()).toBe(before)
        await view!.close()
      }
    })

    for (const painted of [false, true])
      test(`flush by a hair less closes it${painted ? ', painted' : ''}, a storey above`, async () => {
        const upper = LevelNode.parse({ id: 'level_up', parentId: level.parentId, level: 1 })
        const plan = [...halves(0.15), wall('part', [5, 0], [5, 8])]
        const above = plan.map(({ id, start, end, thickness }) =>
          wall(`${id.slice(5)}_up`, start, end, { thickness, parentId: upper.id }),
        )
        initializeWallLayout(above)
        await open(plan, [upper, ...above])
        const start = nodes()
        await move('left', [2, 8], [2, 9])
        const [jog] = madeSince(start)
        if (painted) await update(jog!.id, { slots: { interior: 'library:brick' } })
        const before = nodes()
        await act(async () => useEditor.getState().setMovingNode(get('left')))
        await view!.move([2, 9])
        await view!.click([2, 7.999999999999999])
        expect(reason()).toBeNull()
        expect(nodes()).not.toBe(before)
        expect(nodes()[jog!.id]).toBeUndefined()
        expect(get('left').end[1]).toBeCloseTo(8)
      })

    test('one a move made closes again, though the halves are not as thick', async () => {
      await open(halves())
      const start = nodes()
      await move('left', [2, 8], [2, 9])
      expect(madeSince(start)).toHaveLength(1)
      await move('left', [2, 9], [2, 8])
      expect(nodes()).toEqual(start)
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
  })

  describe(`${mode} a wall pressed to nothing leaves nothing hanging`, () => {
    const enclosed = () =>
      Object.values(nodes())
        .filter(({ type }) => ['zone', 'slab', 'ceiling'].includes(type))
        .map(({ type }) => type)
        .sort()
    const room = () => Object.values(nodes()).find(({ type }) => type === 'zone')!.name
    /** The wall carried there is refused, for what the words say, and nothing is written. */
    const refused = async (from: At, to: At, words: string) => {
      const before = nodes()
      await act(async () => useEditor.getState().setMovingNode(get('front')))
      await view!.move(from)
      await view!.click(to)
      expect(reason()).toBe(words)
      expect(nodes()).toBe(before)
      await view!.key('Escape')
      expect(nodes()).toBe(before)
    }

    for (const adjoining of [false, true])
      test(`where a wall carries on in line it closes but does not turn over${adjoining ? ', with a room beside it' : ''}`, async () => {
        await open([
          wall('front', [0, 0], [5, 0], { name: 'Front' }),
          wall('side', [5, 0], [5, 1], { name: 'Side' }),
          wall('onward', [5, 1], [5, 4], { name: 'Onward' }),
          wall('back', [5, 4], [0, 4]),
          wall('west', [0, 4], [0, 0]),
          ...(adjoining
            ? [
                wall('part', [5, 1], [9, 1], { name: 'Onward' }),
                wall('far', [9, 1], [9, 4]),
                wall('top', [9, 4], [5, 4]),
              ]
            : []),
        ])
        const rooms = enclosed()
        expect(rooms.filter((type) => type === 'zone')).toHaveLength(adjoining ? 2 : 1)
        await refused([2, 0], [2, 1.5], 'Onward needs this space.')
        for (const id of ['wall_onward', 'wall_part'])
          if (nodes()[id]) await update(id, { name: '' })
        await refused([2, 0], [2, 1.5], 'Side cannot close here.')
        await move('front', [2, 0], [2, 1])
        expect(nodes().wall_side).toBeUndefined()
        expect(enclosed()).toEqual(rooms)
      })

    test('a step in the railing of a covered porch closes, its posts and beams made anew', async () => {
      const railing = (id: string, start: At, end: At) =>
        wall(id, start, end, railingWallDefaults())
      await open([
        railing('front', [0, 0], [4, 0]),
        railing('step', [4, 0], [4, 1]),
        railing('last', [4, 1], [8, 1]),
        railing('east', [8, 1], [8, 4]),
        wall('house', [8, 4], [0, 4]),
        railing('west', [0, 4], [0, 0]),
      ])
      const porch = () => Object.values(nodes()).find(({ type }) => type === 'zone')!
      await update(porch().id, { roomType: 'porch', hasCeiling: true })
      const framing = () =>
        Object.values(nodes()).filter((node) => porchPartOf(node)?.porchOf === porch().id)
      const beams = () => framing().filter(({ type }) => type === 'beam').length
      const [rooms, id, stepped] = [enclosed(), porch().id, beams()]
      expect(rooms).toContain('ceiling')
      expect(stepped).toBeGreaterThan(0)
      await move('front', [2, 0], [2, 1])
      expect(reason()).toBeNull()
      expect(nodes().wall_step).toBeUndefined()
      expect(porch().id).toBe(id)
      expect(enclosed()).toEqual(rooms)
      expect(beams()).toBeGreaterThan(0)
      expect(beams()).toBeLessThan(stepped)
    })

    test('an invisible wall that ends partway along it keeps it, one at the corner does not', async () => {
      for (const z of [1, 3]) {
        await open(
          [
            wall('front', [0, 0], [5, 0]),
            wall('return', [5, 0], [5, 3]),
            wall('top', [5, 3], [9, 3]),
            wall('far', [9, 3], [9, z === 3 ? 0 : z]),
          ],
          [
            SeparatorNode.parse({
              id: 'separator_a',
              name: 'Divider',
              parentId: level.id,
              start: [9, z === 3 ? 0 : z],
              end: [5, z],
            }),
          ],
        )
        const rooms = enclosed()
        expect(rooms).toContain('zone')
        if (z === 1) await refused([2, 0], [2, 3], `${room()} needs this space.`)
        else {
          // The corner it ends at is still there.
          await move('front', [2, 0], [2, 3])
          expect(nodes().wall_return).toBeUndefined()
        }
        expect(enclosed()).toEqual(rooms)
        await view!.close()
        stop()
      }
    })

    test('a room it closes keeps it, on its curve or where a wall stops just short', async () => {
      const outline = (curveOffset: number) => [
        wall('front', [0, 0], [5, 0]),
        wall('return', [5, 0], [5, 3], { curveOffset }),
        wall('top', [5, 3], [9, 3]),
      ]
      const divider = SeparatorNode.parse({
        id: 'separator_a',
        parentId: level.id,
        start: [9, 1.5],
        end: [5.5, 1.5],
      })
      const seen: number[] = []
      for (const [walls, extra] of [
        [[...outline(0.5), wall('far', [9, 3], [9, 1.5])], [divider]],
        [[...outline(-0.5), wall('far', [9, 3], [9, 1.5])], [divider]],
        [[...outline(0), wall('far', [9, 3], [9, 1]), wall('part', [9, 1], [5.02, 1])], []],
      ] as [WallNode[], AnyNode[]][]) {
        await open(walls, extra)
        const rooms = enclosed()
        // The arc bulges one way or the other: the divider only reaches it on one side.
        if (rooms.includes('zone')) {
          seen.push(rooms.length)
          await refused([2, 0], [2, 3], `${room()} needs this space.`)
          expect(enclosed()).toEqual(rooms)
        }
        await view!.close()
        stop()
      }
      expect(seen).toEqual([3, 3])
    })

    test('a zone drawn by hand, another wall, the level or a collection that names it keeps it', async () => {
      const own = () => [
        wall('front', [0, 0], [5, 0]),
        wall('return', [5, 0], [5, 1], { name: 'Return' }),
      ]
      const zone = ZoneNode.parse({
        id: 'zone_a',
        name: 'Stage',
        parentId: level.id,
        polygon: [
          [0, 0],
          [5, 0],
          [5, 1],
        ],
        boundaryWallIds: ['wall_return'],
      })
      await open(own(), [zone], false)
      await refused([2, 0], [2, 1], 'Stage needs this space.')
      await view!.close()
      const other = wall('other', [8, 8], [9, 8], {
        name: 'Other wall',
        metadata: { beside: 'wall_return' },
      })
      await open([...own(), other], [], false)
      await refused([2, 0], [2, 1], 'Other wall needs this space.')
      await view!.close()
      await open(own(), [], false)
      await act(async () =>
        useScene.getState().updateNode(level.id, {
          name: 'Ground',
          metadata: { beside: 'wall_return' },
        }),
      )
      await refused([2, 0], [2, 1], 'Ground needs this space.')
      await view!.close()
      await open(own(), [], false)
      const collection = { id: 'collection_a', name: 'Lights', nodeIds: [] } as const
      act(() =>
        useScene.setState({
          collections: {
            collection_a: { ...collection, nodeIds: [], controlNodeId: 'wall_return' as AnyNodeId },
          },
        }),
      )
      try {
        await refused([2, 0], [2, 1], 'Lights needs this space.')
      } finally {
        act(() => useScene.setState({ collections: {} }))
      }
    })

    test('what only names a wall whose id begins alike does not', async () => {
      await open(
        [wall('front', [0, 0], [5, 0]), wall('1', [5, 0], [5, 1]), wall('10', [8, 0], [8, 4])],
        [
          WindowNode.parse({
            id: 'window_a',
            name: 'Other window',
            parentId: 'wall_10',
            wallId: 'wall_10',
            position: [2, 1.5, 0],
          }),
        ],
        false,
      )
      await move('front', [2, 0], [2, 1])
      expect(nodes().wall_1).toBeUndefined()
      expect(nodes().window_a).toBeDefined()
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
