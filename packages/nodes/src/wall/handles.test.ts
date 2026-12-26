import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  clearSceneHistory,
  createSceneApi,
  type ExtentHandle,
  getWallCurveFrameAt,
  initializeWallLayout,
  LevelNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  useEditor,
  useFloorplanMode,
  useHandleReadout,
  useInteractionScope,
} from '@pascal-app/editor'
import { planHandleDrag } from '../__tests__/plan-handle-drag'
import { wallDefinition } from './definition'
import { wallHandles } from './handles'

const saved = { scene: useScene.getState(), editor: useEditor.getState() }
let restoreRegistry: () => void
beforeEach(() => {
  restoreRegistry = nodeRegistry._snapshot()
  registerNode(wallDefinition as never)
  useEditor.setState({ gridSnapStep: 0.1 })
})
afterEach(() => {
  useFloorplanMode.getState().dismissNotice()
  useScene.document.transient.clearAll()
  useLiveNodeOverrides.getState().clearAll()
  useInteractionScope.getState().end()
  restoreRegistry()
  useScene.setState(saved.scene)
  useEditor.setState(saved.editor)
})

const LEVEL = 'level_main'
const wall = (id: string, start: [number, number], end: [number, number], data = {}) =>
  WallNode.parse({ id: `wall_${id}`, parentId: LEVEL, start, end, ...data })

function seed(walls: WallNode[], others: AnyNode[] = []) {
  initializeWallLayout(walls)
  const level = LevelNode.parse({ id: LEVEL, children: walls.map(({ id }) => id) })
  useScene.setState({
    nodes: Object.fromEntries([level, ...walls, ...others].map((node) => [node.id, node])),
    rootNodeIds: [LEVEL, ...others.filter((n) => !n.parentId).map((n) => n.id)],
  } as never)
  clearSceneHistory()
}
const live = (id: string) => useScene.getState().nodes[`wall_${id}` as AnyNodeId] as WallNode
const shown = (id: string) => useLiveNodeOverrides.getState().get(`wall_${id}` as AnyNodeId)
const walls = () => Object.values(useScene.getState().nodes).filter((n) => n.type === 'wall')
const steps = () => useScene.temporal.getState().pastStates.length

describe('wall bend', () => {
  test('the drag previews the bend and release writes it once', () => {
    seed([wall('a', [0, 0], [4, 0])])
    const drag = planHandleDrag('wall_a', 'curveOffset', [2, 0])
    drag.move([2, 0.5])
    expect(shown('a')?.curveOffset).toBeCloseTo(-0.5)
    expect(live('a').curveOffset).toBeUndefined()
    drag.release()
    expect(live('a').curveOffset).toBeCloseTo(-0.5)
    expect(shown('a')).toBeUndefined()
    expect(steps()).toBe(1)
  })

  test('the bend stops before it crosses the walls beside it', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [2, 3]), wall('c', [2, 3], [0, 0])])
    const drag = planHandleDrag('wall_a', 'curveOffset', [2, 0])
    drag.move([2, 2])
    const preview = shown('a')?.curveOffset as number
    expect(preview).toBeGreaterThan(-2)
    drag.release()
    expect(live('a').curveOffset).toBe(preview)
  })
})

describe('wall end', () => {
  test('walls at the corner come along, on this level only, and one undo takes all back', () => {
    seed(
      [wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [4, 3])],
      [
        LevelNode.parse({ id: 'level_up', children: ['wall_up'] }),
        WallNode.parse({ id: 'wall_up', parentId: 'level_up', start: [4, 0], end: [8, 0] }),
      ],
    )
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([5, 0.5])
    expect([shown('a')?.end, shown('b')?.start]).toEqual([
      [5, 0.5],
      [5, 0.5],
    ])
    expect(live('b').start).toEqual([4, 0])
    drag.release()
    expect([live('a').end, live('b').start, live('up').start]).toEqual([
      [5, 0.5],
      [5, 0.5],
      [4, 0],
    ])
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect([live('a').end, live('b').start]).toEqual([
      [4, 0],
      [4, 0],
    ])
  })

  test('only the stored peer follows when a free end coincides with the corner', () => {
    // A historical junction may differ by a fraction of a millimetre.
    seed([wall('a', [0, 0], [4, 0]), wall('b', [4.0004, 0], [4, 3])])
    useScene.document.transact({ origin: 'local', history: 'ignore' }, (tx) => {
      tx.createNode(wall('free', [4, 0], [6, 0]))
    })
    expect(live('a').end).toEqual(live('free').start)
    expect(live('a').end).not.toEqual(live('b').start)
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([5, 0.5])
    expect(shown('free')).toBeUndefined()
    expect(shown('b')?.start).toEqual([5, 0.5])
    drag.release()
    expect(live('free').start).toEqual([4, 0])
    expect(live('free').links).toEqual([])
    expect(live('b').start).toEqual([5, 0.5])
  })

  test('Alt, pressed and let go during the drag, leaves the corner and takes it again', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [4, 3])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    const note = () => useHandleReadout.getState().items.map(({ text }) => text)
    drag.move([5, 0.5])
    expect(note()).toContain('Alt to detach')
    drag.move([5.03, 0.52], true)
    // Free: no grid either.
    expect(shown('a')?.end).toEqual([expect.closeTo(5.03), expect.closeTo(0.52)])
    expect(shown('b')).toBeUndefined()
    expect(note()).toContain('Detaching corner')
    drag.move([5, 0.5])
    expect(shown('b')?.start).toEqual([5, 0.5])
    drag.move([5.03, 0.52], true)
    drag.release()
    expect(live('b').start).toEqual([4, 0])
    expect(live('a').links).toEqual([])
    expect(live('b').links).toEqual([])
    expect(live('a').end[0]).toBeCloseTo(5.03)
    expect(note()).toEqual([])
  })

  test('dropped on another wall it divides that wall and joins it, in one undo', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [6, -3], [6, 3])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([6, 0])
    drag.release()
    expect(live('a').end).toEqual([6, 0])
    expect(walls()).toHaveLength(3)
    expect(live('a').links.filter((link) => link.port === 'end')).toHaveLength(2)
    expect(steps()).toBe(1)
    useScene.temporal.getState().undo()
    expect(walls()).toHaveLength(2)
    expect(live('b').end).toEqual([6, 3])
    expect(live('a').end).toEqual([4, 0])
  })

  test('let go with Alt on another wall it joins nothing', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [6, -3], [6, 3])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([6, 0], true)
    drag.release()
    expect(walls()).toHaveLength(2)
  })

  test('Escape, a tap, and an end on the other end change nothing', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [4, 3])])
    const before = useScene.getState().nodes
    const escaped = planHandleDrag('wall_a', 'end', [4, 0])
    escaped.move([5, 1])
    escaped.escape()
    planHandleDrag('wall_a', 'end', [4, 0]).release()
    const collapsed = planHandleDrag('wall_a', 'end', [4, 0])
    collapsed.move([0, 0])
    collapsed.release()
    expect(useScene.getState().nodes).toBe(before)
    expect([shown('a'), shown('b')]).toEqual([undefined, undefined])
    expect(steps()).toBe(0)
  })

  test('a corner wall moved by someone else mid-drag keeps their edit', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [4, 3])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([5, 0.5])
    useScene.document.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
      tx.updateNodes([
        { id: 'wall_a', data: { links: [] } },
        { id: 'wall_b', data: { start: [3, 0], links: [] } },
      ]),
    )
    drag.release()
    expect(live('b').start).toEqual([3, 0])
    expect(live('a').end).toEqual([4, 0])
    // The corner wall no longer comes along, which was not shown: nothing is written, nothing stays.
    expect(shown('a')).toBeUndefined()
    expect(shown('b')).toBeUndefined()
    expect(useInteractionScope.getState().scope.kind).toBe('idle')
  })

  test('walls moved by someone else after the last step stay where they put them', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [4, 3])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([5, 0.5])
    useScene.document.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
      tx.updateNodes([
        { id: 'wall_a', data: { end: [3.5, -1], links: [] } },
        { id: 'wall_b', data: { start: [3, 0], links: [] } },
      ]),
    )
    drag.release()
    expect(live('a').end).toEqual([3.5, -1])
    expect(live('b').start).toEqual([3, 0])
    expect(steps()).toBe(0)
    expect(useFloorplanMode.getState().notice).not.toBeNull()
    expect(shown('a')).toBeUndefined()
  })

  test('the far end someone else moved is never drawn, or saved, where it was', async () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [4, 3])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([5, 0.5])
    useScene.document.transact({ origin: 'remote', history: 'ignore' }, (tx) =>
      tx.updateNode('wall_b', { end: [7, 3] }),
    )
    await new Promise((done) => setTimeout(done, 50))
    expect(shown('b')?.end ?? [7, 3]).toEqual([7, 3])
    drag.move([5, 0.5])
    expect({ ...live('b'), ...shown('b') }).toMatchObject({ start: [5, 0.5], end: [7, 3] })
    drag.release()
    expect(live('b')).toMatchObject({ start: [5, 0.5], end: [7, 3] })
  })

  test('a drag that ends leaves nothing drawn, then or later', async () => {
    for (const end of ['release', 'escape', 'unmount'] as const) {
      seed([wall('a', [0, 0], [4, 0]), wall('b', [4, 0], [4, 3])])
      const drag = planHandleDrag('wall_a', 'end', [4, 0])
      drag.move([5, 0.5])
      drag[end]()
      await new Promise((done) => setTimeout(done, 50))
      expect(live('b').start).toEqual(end === 'release' ? [5, 0.5] : [4, 0])
      expect([...useScene.document.transient.entries()]).toEqual([])
    }
  })

  test('a wall T-joined on another does not fold onto its line when dragged into its body', () => {
    // `stem` stands on the host's line at [2, 0]; its free end is dragged down into the host's
    // body, 8 cm off the line. It is not caught: it runs alongside the host.
    seed([wall('host', [0, 0], [4, 0], { thickness: 0.2 }), wall('stem', [2, 0], [2, 3])])
    useEditor.setState({ gridSnapStep: 0.01 })
    const drag = planHandleDrag('wall_stem', 'end', [2, 3])
    drag.move([2.5, 0.08])
    expect(shown('stem')?.end).toEqual([expect.closeTo(2.5), expect.closeTo(0.08)])
    drag.release()
    expect(live('stem').start).toEqual([2, 0])
    expect(walls().map(({ id }) => id as string)).toContain('wall_stem')
  })

  test('the drag reads the length and the angle to the wall it meets', () => {
    seed([wall('a', [0, 0], [4, 0]), wall('b', [0, 0], [0, 3])])
    const drag = planHandleDrag('wall_a', 'end', [4, 0])
    drag.move([5, 0])
    const texts = useHandleReadout.getState().items.map(({ text }) => text)
    expect(texts[0]).toContain('5')
    expect(texts).toContain('90°')
    drag.escape()
  })
})

describe('wall thickness', () => {
  test('its arrows stand on both faces of a bent wall, pointing off them', () => {
    const bent = wall('a', [0, 0], [4, 0], { curveOffset: 1, thickness: 0.2 })
    seed([bent])
    const frame = getWallCurveFrameAt(bent, 0.25)
    const arrows = wallHandles(bent, createSceneApi(useScene)).filter(
      (handle): handle is ExtentHandle<WallNode> => handle.kind === 'extent',
    )
    expect(arrows).toHaveLength(2)
    for (const [index, side] of [1, -1].entries()) {
      const scene = createSceneApi(useScene)
      const [x, , z] = arrows[index]!.placement.position(bent, scene)
      const off = (x - frame.point.x) * frame.normal.x + (z - frame.point.y) * frame.normal.y
      expect(off * side).toBeCloseTo(0.22)
      const [dx, , dz] = arrows[index]!.dragAxis!(bent, scene)
      expect((dx * frame.normal.x + dz * frame.normal.y) * side).toBeCloseTo(1)
    }
  })

  test('both faces move about the centre line, in or out, and stop at the least', () => {
    seed([wall('a', [0, 0], [4, 0], { thickness: 0.2 })])
    const out = planHandleDrag('wall_a', 'thickness', [1, 0.22])
    out.move([1, 0.32])
    expect(shown('a')?.thickness).toBeCloseTo(0.4)
    out.release()
    expect(live('a')).toMatchObject({ start: [0, 0], end: [4, 0] })
    expect(live('a').thickness).toBeCloseTo(0.4)
    const within = planHandleDrag('wall_a', 'thickness', [1, 0.32])
    within.move([1, -3])
    within.release()
    expect(live('a').thickness).toBe(0.05)
  })
})

test('no two handles of a wall share a place', () => {
  seed([wall('a', [0, 0], [4, 0])])
  const scene = createSceneApi(useScene)
  const node = live('a')
  const places = wallHandles(node, scene).flatMap((handle) =>
    'placement' in handle && handle.placement
      ? [handle.placement.position(node as never, scene)]
      : [],
  )
  expect(places.length).toBeGreaterThan(4)
  // The middle of the foot is the base arrow's (`WallMoveSideHandles`).
  places.push([2, 0, 0])
  for (const [index, place] of places.entries())
    for (const other of places.slice(index + 1))
      expect(Math.hypot(...place.map((value, axis) => value - other[axis]!))).toBeGreaterThan(0.2)
})
