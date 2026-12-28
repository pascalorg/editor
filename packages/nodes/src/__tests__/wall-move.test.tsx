import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  GROUND_SUPPORT_ID,
  initializeWallLayout,
  ProceduralItemNode,
  planWallInsertion,
  subscribeSceneCommits,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  sceneLayout,
  sfxEmitter,
  useAlignmentGuides,
  useEditor,
  useFloorplanMode,
  useHandleReadout,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import { type DrawnView, openView, storey } from './drawn-views'
import { detectRooms } from './edit-checker'
import { installEditorScene, level } from './editor-scene'

// A whole wall picked up with Move, in the real plan and the real canvas: one mover, its own grip's.

type At = [number, number]
const wall = (id: string, start: At, end: At, extra: object = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: level.id, start, end, ...extra })
/** Two rooms split by a divider that slides on the outside walls. */
const rooms = () => [
  wall('south', [0, 0], [4, 0]),
  wall('east', [4, 0], [4, 4]),
  wall('north', [4, 4], [0, 4]),
  wall('west', [0, 4], [0, 0]),
  wall('divider', [2, 0], [2, 4]),
]
const nodes = () => useScene.getState().nodes as Record<string, AnyNode>
const at = (id: string) => {
  const { start, end } = nodes()[`wall_${id}`] as WallNode
  return [start, end].map((point) => point.map((v) => Math.round(v * 1e4) / 1e4 + 0))
}
const shown = (id: string) =>
  useLiveNodeOverrides.getState().get(id as AnyNodeId) as Record<string, unknown> | undefined
const ofType = <T extends AnyNode>(type: string) =>
  Object.values(nodes()).filter((node) => node.type === type) as T[]
const steps = () => useScene.temporal.getState().pastStates.length
const undo = () => act(async () => useScene.temporal.getState().undo())
const area = (polygon: At[]) =>
  Math.abs(
    polygon.reduce((sum, [x, y], i) => {
      const [nx, ny] = polygon[(i + 1) % polygon.length]!
      return sum + x * ny - nx * y
    }, 0),
  ) / 2
const outline = (node: AnyNode) =>
  (shown(node.id)?.polygon ?? (node as unknown as { polygon: At[] }).polygon) as At[]

let view: DrawnView | null = null
let commits = 0
let stops: (() => void)[] = []
beforeEach(() => {
  commits = 0
  stops = [
    subscribeSceneCommits(() => {
      commits += 1
    }),
  ]
})
afterEach(async () => {
  if (useFloorplanMode.getState().notice) useFloorplanMode.getState().dismissNotice()
  for (const stop of stops) stop()
  await view?.close()
  view = null
  useLiveNodeOverrides.getState().clearAll()
})
installEditorScene()

for (const mode of ['2d', '3d'] as const) {
  /** These walls with their rooms, one of them in hand, grabbed at `from`. */
  const carry = async (
    id: string,
    from: At,
    walls: AnyNode[] = rooms(),
    joined = true,
    extra: AnyNode[] = [],
    pressed = false,
  ) => {
    storey([], mode)
    stops.push(detectRooms())
    if (joined)
      initializeWallLayout(
        walls.filter(
          (node): node is WallNode => node.type === 'wall' && node.id !== 'wall_divider',
        ),
      )
    useScene.getState().applyNodeChanges({
      create: [...walls, ...extra].map((node) => ({
        node,
        parentId: (node.parentId ?? level.id) as AnyNodeId,
      })),
    })
    useScene.temporal.getState().clear()
    useEditor.getState().setSnappingMode('wall', 'grid')
    useEditor.setState({ gridSnapStep: 0.5 })
    view = await openView(mode)
    await act(async () => {
      useEditor.getState().setPlacementDragMode(pressed)
      useEditor.getState().setMovingNode(nodes()[`wall_${id}`]!)
    })
    await view.move(from)
    commits = 0
    return view
  }

  describe(`${mode} whole-wall move`, () => {
    test('carries the rooms with it, writes nothing until it is put down, and is one undo step', async () => {
      const v = await carry('divider', [2, 2])
      const before = nodes()
      await v.move([2.3, 2.6])
      await v.move([2.6, 3])
      expect(shown('wall_divider')).toMatchObject({ start: [2.5, 0], end: [2.5, 4] })
      const zones = ofType('zone')
      expect(zones).toHaveLength(2)
      expect(zones.flatMap(outline).some(([x]) => Math.abs(x - 2.5) < 1e-6)).toBe(true)
      const preview = zones.map((zone) => area(outline(zone)))
      expect(nodes()).toBe(before)
      await v.click([2.6, 3])
      expect(at('divider')).toEqual([
        [2.5, 0],
        [2.5, 4],
      ])
      expect(ofType('zone').map((zone) => area(outline(zone)))).toEqual(
        preview.map((value) => expect.closeTo(value)),
      )
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
      expect([steps(), commits]).toEqual([1, 1])
      expect(useInteractionScope.getState().scope.kind).toBe('idle')
      expect(useViewer.getState().selection.selectedIds).toEqual(['wall_divider'])
      await undo()
      expect(nodes()).toEqual(before)
    })

    test('the walls it meets stretch with it; Alt takes it alone, live and with the pointer at rest', async () => {
      const v = await carry('east', [4, 2])
      await v.move([4.5, 2])
      expect(shown('wall_south')).toMatchObject({ end: [4.5, 0] })
      expect(shown('wall_north')).toMatchObject({ start: [4.5, 4] })
      await v.key('Alt', { altKey: true })
      expect(shown('wall_south')?.end ?? [4, 0]).toEqual([4, 0])
      expect((shown('wall_east')!.start as At)[0]).toBeCloseTo(4.5, 1)
      await v.move([4.53, 2], { altKey: true })
      await v.click([4.53, 2], { altKey: true })
      expect(at('south')).toEqual([
        [0, 0],
        [4, 0],
      ])
      expect(at('east').map(([x]) => x)).toEqual([expect.closeTo(4.53, 1), expect.closeTo(4.53, 1)])
      expect(at('east').map(([, z]) => z)).toEqual([0, 4])
      expect((nodes().wall_east as WallNode).links).toEqual([])
      expect(steps()).toBe(1)
      // It let go: moving it back pulls nothing along.
      useScene.getState().updateNode('wall_east' as AnyNodeId, { start: [5, 0], end: [5, 4] })
      expect(at('north')[0]).toEqual([4, 4])
    })

    test('a wall that ends along it stays on it, and lets go with Alt', async () => {
      const walls = () => [
        wall('long', [0, 0], [6, 0]),
        wall('corner', [6, 0], [6, 5]),
        wall('tee', [3, 0], [3, 4]),
      ]
      const v = await carry('long', [1, 0], walls())
      await v.move([1, 1])
      expect(shown('wall_corner')).toMatchObject({ start: [6, 1] })
      expect(shown('wall_tee')).toMatchObject({ start: [3, 1] })
      await v.click([1, 1])
      expect(at('tee')).toEqual([
        [3, 1],
        [3, 4],
      ])
      expect(at('corner')[0]).toEqual([6, 1])
      await undo()
      expect(at('tee')[0]).toEqual([3, 0])
    })

    test('picked up with a button it comes to the pointer; pressed and dragged it keeps its hold', async () => {
      // The ray through a button above the wall meets the ground far behind it.
      let v = await carry('north', [2, 0.5])
      await v.move([2, 5])
      expect(shown('wall_north')).toMatchObject({ start: [4, 5], end: [0, 5] })
      await v.key('Escape')
      await v.close()
      v = await carry('north', [2, 3.5], rooms(), true, [], true)
      await v.move([2, 4.5])
      expect(shown('wall_north')).toMatchObject({ start: [4, 5], end: [0, 5] })
    })

    test('goes on under the pointer in the other view, however far away the pointer comes in', async () => {
      const other = mode === '2d' ? '3d' : '2d'
      let v = await carry('north', [2, 3.4])
      await v.move([2, 4.4])
      await v.close()
      useEditor.getState().setViewLayout(sceneLayout(other))
      v = view = await openView(other)
      // The pointer comes down from the view bar: far behind the house first.
      await v.move([2, -6])
      await v.move([2, 5])
      expect(shown('wall_north')).toMatchObject({ start: [4, 5], end: [0, 5] })
      await v.click([2, 5])
      expect(at('north')).toEqual([
        [4, 5],
        [0, 5],
      ])
      expect(steps()).toBe(1)
    })

    test('a turn made in one view is kept in the other', async () => {
      const other = mode === '2d' ? '3d' : '2d'
      let v = await carry('lone', [2, 1], [wall('lone', [1, 1], [3, 1])])
      await v.key('r')
      await v.key('r')
      await v.close()
      useEditor.getState().setViewLayout(sceneLayout(other))
      v = view = await openView(other)
      // It runs the other way now, so it slides across.
      await v.move([3.5, 1])
      await v.click([3.5, 1])
      const [a, b] = at('lone') as [At, At]
      expect([a[0], b[0]]).toEqual([expect.closeTo(3.5), expect.closeTo(3.5)])
      expect((a[1] + b[1]) / 2).toBeCloseTo(1)
    })

    test('R and T turn it in the hand by 45 degrees, and the turn is kept even where it stood', async () => {
      const v = await carry('lone', [2, 1], [wall('lone', [1, 1], [3, 1])])
      await v.key('r')
      const middle = () => {
        const [a, b] = [shown('wall_lone')!.start, shown('wall_lone')!.end] as At[]
        return {
          yaw: Math.atan2(-(b![1] - a![1]), b![0] - a![0]),
          at: [(a![0] + b![0]) / 2, (a![1] + b![1]) / 2],
        }
      }
      expect(middle().yaw).toBeCloseTo(Math.PI / 4)
      await v.key('t')
      await v.key('t')
      expect(middle().yaw).toBeCloseTo(-Math.PI / 4)
      await v.key('t')
      expect(middle().at.map((n) => Math.round(n * 1e6) / 1e6)).toEqual([2, 1])
      await v.click([2, 1])
      expect(at('lone')).toEqual([
        [2, 0],
        [2, 2],
      ])
      expect(steps()).toBe(1)
    })

    test('turned, it moves square to its new line', async () => {
      const v = await carry('lone', [2, 1], [wall('lone', [1, 1], [3, 1])])
      await v.key('r')
      await v.key('r')
      await v.move([3.1, 1.4])
      await v.click([3.1, 1.4])
      expect(at('lone').map(([x]) => x)).toEqual([3, 3])
      expect(
        at('lone')
          .map(([, z]) => z)
          .sort(),
      ).toEqual([0, 2])
    })

    test('openings follow the moved wall, and stay put in the walls it stretches', async () => {
      const walls = rooms().filter(({ id }) => id !== 'wall_divider')
      const door = (id: string, host: string, along: number) =>
        DoorNode.parse({
          id: `door_${id}`,
          parentId: `wall_${host}`,
          wallId: `wall_${host}`,
          position: [along, 1.05, 0],
          width: 0.9,
        })
      const v = await carry('west', [0, 2], walls, true, [
        door('own', 'west', 2),
        door('next', 'south', 3),
      ])
      const place = (id: string) => {
        const { position, parentId } = nodes()[`door_${id}`] as DoorNode
        const { start, end } = nodes()[parentId!] as WallNode
        const length = Math.hypot(end[0] - start[0], end[1] - start[1])
        return [0, 1].map((i) => start[i]! + ((end[i]! - start[i]!) * position[0]) / length)
      }
      expect(place('next')).toEqual([3, 0])
      await v.move([-1, 2])
      expect(useLiveTransforms.getState().get('door_next')?.position).toEqual([4, 1.05, 0])
      await v.click([-1, 2])
      expect(place('next').map((n) => Math.round(n * 1e6) / 1e6 + 0)).toEqual([3, 0])
      expect(at('south')).toEqual([
        [-1, 0],
        [4, 0],
      ])
      expect(place('own').map((n) => n + 0)).toEqual([-1, 2])
      expect(place('next').map((n) => Math.round(n * 1e6) / 1e6 + 0)).toEqual([3, 0])
      expect(steps()).toBe(1)
    })

    test('a corner window stays at its corner, whichever wall is carried', async () => {
      const walls = rooms().filter(({ id }) => id !== 'wall_divider')
      const side = (host: string, along: number, end: 'start' | 'end', partner: string) =>
        WindowNode.parse({
          id: `window_${host}`,
          parentId: `wall_${host}`,
          wallId: `wall_${host}`,
          position: [along, 1.5, 0],
          width: 1.2,
          corner: { end, partnerId: `window_${partner}`, post: 'none' },
        })
      for (const [id, from, to] of [
        ['west', [0, 2], [-1, 2]],
        ['south', [2, 0], [2, -1]],
      ] as [string, At, At][]) {
        const v = await carry(id, from, walls, true, [
          side('west', 3.4, 'end', 'south'),
          side('south', 0.6, 'start', 'west'),
        ])
        await v.move(to)
        await v.click(to)
        const [south, west] = ['window_south', 'window_west'].map(
          (key) => nodes()[key] as WindowNode,
        )
        const line = nodes().wall_west as WallNode
        const length = Math.hypot(line.end[0] - line.start[0], line.end[1] - line.start[1])
        expect(south!.position[0]).toBeCloseTo(0.6)
        expect(west!.position[0]).toBeCloseTo(length - 0.6)
        expect([south!.corner?.partnerId, west!.corner?.partnerId]).toEqual([
          'window_west',
          'window_south',
        ])
        await v.close()
        view = null
      }
    })

    test('a window near the corner slides out of the way, then stops the wall, which says why', async () => {
      const walls = rooms().filter(({ id }) => id !== 'wall_divider')
      const window = WindowNode.parse({
        id: 'window_near',
        parentId: 'wall_south',
        wallId: 'wall_south',
        position: [0.8, 1.5, 0],
        width: 1.2,
      })
      const v = await carry('west', [0, 2], walls, true, [window])
      const seen = () => useLiveTransforms.getState().get('window_near')?.position?.[0]
      await v.move([0.5, 2])
      expect(shown('wall_west')).toMatchObject({ start: [0.5, 4], end: [0.5, 0] })
      expect(seen()).toBeCloseTo(0.6)
      expect(usePlacementPreview.getState().reason).toBeNull()
      await v.move([3.5, 2])
      const { start } = shown('wall_west') as { start: At }
      expect(start[0]).toBeCloseTo(2.8, 3)
      expect(seen()).toBeCloseTo(0.6, 3)
      expect(usePlacementPreview.getState()).toMatchObject({
        valid: false,
        reason: 'Window needs this space.',
      })
      expect(usePlacementPreview.getState().reasonAt?.[0]).toBeCloseTo(3.5, 1)
      await v.click([3.5, 2])
      expect(at('west')[0]![0]).toBeCloseTo(2.8, 3)
      expect((nodes().window_near as WindowNode).position[0]).toBeCloseTo(0.6, 3)
      expect(at('west')[0]![0]).toBeCloseTo(start[0], 3)
      expect(usePlacementPreview.getState().reason).toBeNull()
      expect(steps()).toBe(1)
      await undo()
      expect(at('west')).toEqual([
        [0, 4],
        [0, 0],
      ])
      expect((nodes().window_near as WindowNode).position[0]).toBe(0.8)
    })

    test('a wall-hung design makes room as a window does, by its own width', async () => {
      const walls = rooms().filter(({ id }) => id !== 'wall_divider')
      const shelf = ProceduralItemNode.parse({
        id: 'procedural-item_shelf',
        parentId: 'wall_south',
        wallId: 'wall_south',
        side: 'front',
        position: [0.8, 1.5, 0],
        recipe: {
          version: 2,
          name: 'Shelf',
          description: 'A plain wall shelf.',
          mounting: { attachTo: 'wall-side', reference: 'back' },
          surfaces: [
            {
              id: 'back',
              label: 'Back',
              position: [0, 0.1, 0],
              rotation: [-Math.PI / 2, 0, 0],
              size: [1.2, 0.2],
            },
          ],
          parameters: [
            { id: 'wide', label: 'Wide', unit: 'm', min: 1, max: 2, default: 1.2, step: 0.1 },
          ],
          constraints: [],
          slots: [{ id: 'body', label: 'Body', color: '#ffffff' }],
          parts: [
            {
              id: 'board',
              label: 'Board',
              count: 1,
              shapes: [
                {
                  id: 'board',
                  primitive: 'box',
                  slot: 'body',
                  position: [0, 0.1, 0.1],
                  rotation: [0, 0, 0],
                  size: [1.2, 0.2, 0.2],
                },
              ],
            },
          ],
        },
      })
      const v = await carry('west', [0, 2], walls, true, [shelf])
      await v.move([3.5, 2])
      expect((shown('wall_west') as { start: At }).start[0]).toBeCloseTo(2.8, 3)
      expect(usePlacementPreview.getState().valid).toBe(false)
      await v.click([3.5, 2])
      expect(at('west')[0]![0]).toBeCloseTo(2.8, 3)
      expect((nodes()[shelf.id] as { position: number[] }).position[0]).toBeCloseTo(0.6, 3)
      expect(steps()).toBe(1)
    })

    test('corners stored a hair apart move as one and meet from then on', async () => {
      const v = await carry(
        'west',
        [0, 2],
        [
          wall('south', [0.0004, -0.0003], [4, 0]),
          wall('east', [4, 0], [4, 4]),
          wall('north', [4, 4], [0.0004, 4.0003]),
          wall('west', [0, 4], [0, 0]),
          wall('inner', [0.0004, 2], [2, 2]),
        ],
      )
      await v.move([-0.5, 2])
      expect(shown('wall_south')).toMatchObject({ start: [-0.5, 0] })
      await v.click([-0.5, 2])
      expect((nodes().wall_south as WallNode).start).toEqual([-0.5, 0])
      expect((nodes().wall_north as WallNode).end).toEqual([-0.5, 4])
      expect((nodes().wall_inner as WallNode).start[0]).toBeCloseTo(-0.5)
      expect(steps()).toBe(1)
    })

    test('leaves a slanted corner and joins a wall it comes near, in one drop', async () => {
      const v = await carry(
        'west',
        [0, 1.5],
        [
          wall('west', [0, 0], [0, 3]),
          wall('slanted', [0, 0], [-2, -2]),
          wall('across', [-1, 3.03], [4, 3.03]),
        ],
      )
      await v.move([0.5, 1.5])
      await v.click([0.5, 1.5])
      const west = nodes().wall_west as WallNode
      expect(west.start).toEqual([0.5, 0])
      expect(west.end[0]).toBeCloseTo(0.5)
      expect(west.end[1]).toBeCloseTo(3.03)
      expect(west.links.some(({ port }) => port === 'end')).toBe(true)
      expect(at('slanted')[0]).toEqual([0, 0])
      expect(steps()).toBe(1)
    })

    test('a short wall someone drew closes where it ends, and past it the move is refused: a wall carries on there', async () => {
      const v = await carry(
        'west',
        [0, 2],
        [
          wall('west', [0, 4], [0, 0]),
          wall('stub', [0, 0], [1, 0], { name: 'Porch wall' }),
          wall('south', [1, 0], [4, 0], { name: 'South wall' }),
          wall('north', [4, 4], [0, 4]),
          wall('east', [4, 0], [4, 4]),
        ],
      )
      const before = nodes()
      await v.move([1.5, 2])
      expect(usePlacementPreview.getState().reason).toBe('South wall needs this space.')
      await v.click([1.5, 2])
      expect(nodes()).toBe(before)
      await v.click([1, 2])
      expect(nodes().wall_stub).toBeUndefined()
      expect(at('west')).toEqual([
        [1, 4],
        [1, 0],
      ])
    })

    test('a drop the scene refuses says so, changes nothing and leaves the wall in hand', async () => {
      const v = await carry('west', [0, 2])
      const before = nodes()
      const { applyNodeChanges } = useScene.getState()
      const refuse: typeof applyNodeChanges = () => {
        throw Error('refused')
      }
      useScene.setState({ applyNodeChanges: refuse })
      try {
        await v.click([-1, 2])
      } finally {
        useScene.setState({ applyNodeChanges })
      }
      expect(useFloorplanMode.getState().notice?.message).toBe(
        'This cannot be built there, so nothing was changed.',
      )
      expect(nodes()).toBe(before)
      expect(shown('wall_west')).toMatchObject({ start: [-1, 4] })
      await v.click([-1, 2])
      expect(at('west')[0]).toEqual([-1, 4])
      expect(steps()).toBe(1)
    })

    test('lines up with a parallel outside wall off the grid, and Alt goes past it', async () => {
      const outside = { frontSide: 'exterior', backSide: 'interior', thickness: 0.15 }
      const walls = () => [
        wall('top', [0, 0.07], [2, 0.07], outside),
        wall('step', [2.5, 0.6], [4, 0.6], outside),
      ]
      const v = await carry('step', [3, 0.6], walls(), false)
      await v.move([3, 0.12])
      expect((shown('wall_step')!.start as At)[1]).toBeCloseTo(0.07)
      expect(useAlignmentGuides.getState().draft?.lines).toHaveLength(1)
      await v.click([3, 0.12])
      expect(at('step')[0]).toEqual([2.5, 0.07])
      expect(useAlignmentGuides.getState().draft).toBeNull()
    })

    test('a corner that cannot stretch is bridged: the jog is drafted, then built', async () => {
      const walls = [
        ...rooms().filter(({ id }) => id !== 'wall_divider'),
        wall('diagonal', [2, 1], [4, 0]),
      ]
      const v = await carry('east', [4, 2], walls)
      const count = ofType('wall').length
      await v.move([4.5, 2])
      const drafts = useHandleReadout.getState().drafts as WallNode[]
      expect(drafts.length).toBeGreaterThan(0)
      if (view!.plan)
        for (const { id } of drafts)
          expect(view!.plan.dom.document.querySelector(`[data-node-id="${id}"]`)).not.toBeNull()
      const zones = new Map(ofType('zone').map((zone) => [zone.id, area(outline(zone))]))
      await v.click([4.5, 2])
      expect(ofType('wall')).toHaveLength(count + drafts.length)
      for (const zone of ofType('zone'))
        expect(area(outline(zone))).toBeCloseTo(zones.get(zone.id)!)
      expect(useHandleReadout.getState().drafts).toEqual([])
      expect(steps()).toBe(1)
      await undo()
      expect(ofType('wall')).toHaveLength(count)
    })

    test.each([0, 4])('is refused where it would close a room onto a wall (x=%s)', async (x) => {
      const v = await carry('divider', [2, 2])
      const before = nodes()
      await v.move([x, 2])
      await v.click([x, 2])
      expect(usePlacementPreview.getState().reason).toContain('already')
      expect(nodes()).toBe(before)
      expect(ofType('zone')).toHaveLength(2)
      expect(steps()).toBe(0)
      await v.click([3, 2])
      expect(at('divider')[0]![0]).toBe(3)
      expect(ofType('zone')).toHaveLength(2)
      for (const { supportSlabId } of ofType<WallNode>('wall'))
        if (supportSlabId && supportSlabId !== GROUND_SUPPORT_ID)
          expect(nodes()[supportSlabId]?.type).toBe('slab')
      expect([...useScene.getState().dirtyNodes].filter((id) => !nodes()[id])).toEqual([])
      expect(steps()).toBe(1)
    })

    test('put down within reach of a wall, an end joins it', async () => {
      const v = await carry(
        'divider',
        [2, 2],
        [
          ...rooms().map((node) =>
            node.id === 'wall_divider' ? wall('divider', [2, 0.04], [2, 4]) : node,
          ),
          // Slanted, so it is no line to line up with: only the join carries the end onto it.
          wall('slanted', [3.53, -2], [2.53, 0.04]),
        ],
        false,
      )
      await v.move([2.5, 2])
      await v.click([2.5, 2])
      expect(at('divider')).toEqual([
        [2.53, 0.04],
        [2.5, 4],
      ])
      expect(steps()).toBe(1)
    })

    test("someone else's edits during the carry are their own steps, kept and followed", async () => {
      const v = await carry('east', [4, 2])
      await v.move([4.5, 2])
      await act(async () =>
        useScene.getState().updateNode('wall_north' as AnyNodeId, { end: [-1, 4] }),
      )
      const foreign = steps()
      await v.click([4.5, 2])
      expect(steps()).toBe(foreign + 1)
      expect(at('north')).toEqual([
        [4.5, 4],
        [-1, 4],
      ])
      await undo()
      expect(at('east')[1]).toEqual([4, 4])
      expect(at('north')[1]).toEqual([-1, 4])
    })

    test('a wall joined to it during the carry stays joined, its far end kept', async () => {
      const v = await carry('east', [4, 2])
      await v.move([4.5, 2])
      await act(async () => {
        const spur = planWallInsertion(nodes() as never, {
          levelId: level.id as AnyNodeId,
          start: [4, 4],
          end: [4, 6],
          joinRadius: 0.01,
          mintId: () => 'wall_spur' as AnyNodeId,
        })
        if (!spur.ok) throw Error(spur.reason)
        useScene.getState().applyNodeChanges(spur.plan.changes)
      })
      await v.click([4.5, 2])
      expect(at('east')[1]).toEqual([4.5, 4])
      const [start, end] = at('spur')
      expect(end).toEqual([4, 6])
      const touches = (points: number[][]) => points.some((p) => `${p}` === '4.5,4')
      expect(
        touches([start!]) ||
          ofType<WallNode>('wall').some(
            (w) => touches([w.start, w.end]) && [w.start, w.end].some((p) => `${p}` === `${start}`),
          ),
      ).toBe(true)
    })

    test('a joined wall taken away mid-carry loses its preview', async () => {
      const v = await carry('east', [4, 2])
      await v.move([4.5, 2])
      await act(async () =>
        useScene.getState().updateNode('wall_north' as AnyNodeId, { start: [6, 6], end: [0, 6] }),
      )
      await v.move([4.51, 2])
      expect(shown('wall_north')?.start).toBeUndefined()
      expect(at('north')[0]).toEqual([6, 6])
    })

    test('Esc puts it back with nothing written', async () => {
      const v = await carry('east', [4, 2])
      const before = nodes()
      await v.move([5, 2])
      await v.key('Escape')
      expect(nodes()).toBe(before)
      expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
      expect(useHandleReadout.getState().drafts).toEqual([])
      expect(useInteractionScope.getState().scope.kind).toBe('idle')
      expect([steps(), commits]).toEqual([0, 0])
    })

    test('clicked where it stands it writes nothing, off the grid or on it', async () => {
      const v = await carry('lone', [2, 1.13], [wall('lone', [1, 1.13], [3, 1.13])])
      await v.click([2, 1.13])
      expect(at('lone')[0]).toEqual([1, 1.13])
      expect([steps(), commits]).toEqual([0, 0])
    })

    test('pointer moves that land on the same place read and plan nothing again', async () => {
      const v = await carry('east', [4, 2])
      await v.move([4.5, 2])
      const live = shown('wall_south')
      const real = Object.values
      let scans = 0
      Object.values = ((value: object) => {
        if (value === useScene.getState().nodes) scans += 1
        return real(value)
      }) as typeof Object.values
      try {
        for (const x of [4.55, 4.6, 4.52]) await v.move([x, 2])
        expect(scans).toBe(0)
        await v.move([5, 2])
        await v.move([5.5, 2])
        expect(scans).toBe(0)
      } finally {
        Object.values = real
      }
      expect(live).toMatchObject({ end: [4.5, 0] })
      expect(shown('wall_south')).toMatchObject({ end: [5.5, 0] })
    })

    test('it ticks on each new place and sounds once when put down', async () => {
      const heard: string[] = []
      const listen = (type: PropertyKey) => heard.push(String(type))
      const v = await carry('east', [4, 2])
      sfxEmitter.on('*' as never, listen as never)
      try {
        await v.move([4.5, 2])
        await v.move([4.55, 2])
        await v.move([5, 2])
        await v.click([5, 2])
      } finally {
        sfxEmitter.off('*' as never, listen as never)
      }
      expect(heard.filter((name) => name === 'sfx:grid-snap')).toHaveLength(2)
      expect(heard.filter((name) => name === 'sfx:item-place')).toHaveLength(1)
    })
  })
}
