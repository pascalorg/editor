import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  buildLawn,
  clearSceneHistory,
  commitTerrainField,
  createTerrainField,
  LAWN_LIMITS,
  LawnNode,
  type LawnStroke,
  PlantingNode,
  SiteNode,
  TreeNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { addSiteSurface, lawnPatchFacts } from '@pascal-app/core/agent-operations'
import { createBrushGesture } from '@pascal-app/editor'
import { type LawnBrushSettings, lawnBrushConsumer } from './brush'
import { keepLawnBuildFor, lawnGeometryKey, setLawnStrokeChunked } from './stroke-rebuild'

type Point = [number, number]
const outline: Point[] = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]
const site = SiteNode.parse({ id: 'site_brush', children: ['lawn_brush'] })
const lawn = LawnNode.parse({ id: 'lawn_brush', parentId: site.id, outline })
const settings = { radiusM: 0.5, effect: 'bare', strength: 0.75 } as const
let dragging = false
let refused: string[] = []
let counts: number[] = []
const gestures: { cancel(): boolean }[] = []

const current = () => {
  const node = useScene.getState().nodes[lawn.id]
  if (node?.type !== 'lawn') throw new Error('Expected the authored lawn')
  return node
}
const history = () => useScene.temporal.getState().pastStates.length
const overridden = () => useLiveNodeOverrides.getState().overrides.get(lawn.id)

function setScene(...nodes: AnyNode[]) {
  const map = Object.fromEntries(nodes.map((node) => [node.id, node]))
  useScene.getState().setScene(map, [site.id])
  useScene.getState().invalidateHydration()
  clearSceneHistory()
}

function brush(paint: Partial<LawnBrushSettings> = {}, siteId: string | undefined = site.id) {
  const gesture = createBrushGesture(
    lawnBrushConsumer({
      siteId,
      settings: () => ({ ...settings, ...paint }),
      onRefusal: (code) => refused.push(code),
      onPointCount: (count) => counts.push(count),
    }),
    { isCameraDragging: () => dragging },
  )
  gestures.push(gesture)
  return gesture
}

function captureTarget() {
  const held = new Set<number>()
  return {
    held,
    hasPointerCapture: (id: number) => held.has(id),
    setPointerCapture: (id: number) => void held.add(id),
    releasePointerCapture: (id: number) => void held.delete(id),
  }
}

/** Press at the first point, drag through the rest; returns the gesture, still held. */
function drag(points: Point[], paint: Partial<LawnBrushSettings> = {}) {
  const gesture = brush(paint)
  expect(gesture.down({ pointerId: 1, button: 0 }, points[0]!, captureTarget())).toBe('begin')
  for (const point of points.slice(1)) gesture.move(1, point)
  return gesture
}

beforeEach(() => {
  dragging = false
  refused = []
  counts = []
  setScene(site, lawn)
  useLiveNodeOverrides.getState().clearAll()
})
afterEach(() => {
  for (const gesture of gestures.splice(0)) gesture.cancel()
  useLiveNodeOverrides.getState().clearAll()
  clearSceneHistory()
})

test('one stroke previews without scene writes or scans, commits one undo, and replays like agent strokes', () => {
  const before = useScene.getState().nodes
  const values = Object.values
  let scans = 0
  Object.values = ((target: object) => {
    if (target === useScene.getState().nodes) scans++
    return values(target)
  }) as typeof Object.values
  let gesture: ReturnType<typeof drag>
  try {
    gesture = drag([
      [1, 1],
      [2, 1],
      [3, 2],
    ])
  } finally {
    Object.values = values
  }
  expect(scans).toBe(0)
  expect(useScene.getState().nodes).toBe(before)
  expect(history()).toBe(0)
  const strokes: LawnStroke[] = [
    {
      ...settings,
      points: [
        [1, 1],
        [2, 1],
        [3, 2],
      ],
    },
  ]
  expect(overridden()?.strokes).toEqual(strokes)
  expect(gesture.up(1)).toBe(true)
  expect(current().strokes).toEqual(strokes)
  expect(overridden()).toBeUndefined()
  expect(history()).toBe(1)
  const authored = addSiteSurface(
    { [site.id]: { ...site, children: [] } },
    { kind: 'lawn', polygon: outline, siteId: site.id, strokes },
    { activeLevelId: null },
  ).changes?.create?.[0]?.node
  const agent = LawnNode.parse(authored)
  const handBuild = buildLawn(current(), useScene.getState().nodes)
  const agentBuild = buildLawn(agent, { [site.id]: site, [agent.id]: agent })
  const bytes = (array: ArrayBufferView) =>
    new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
  for (const attribute of ['positions', 'normals', 'colors', 'indices'] as const)
    expect(bytes(agentBuild.base[attribute])).toEqual(bytes(handBuild.base[attribute]))
  expect(bytes(agentBuild.blades.rootHeight)).toEqual(bytes(handBuild.blades.rootHeight))
  expect(agentBuild.facts).toEqual(handBuild.facts)
  useScene.temporal.getState().undo()
  expect(current().strokes).toEqual([])
})

test('every cancel path drops the preview, writes nothing and releases the pointer', () => {
  const paths: [string, (gesture: ReturnType<typeof brush>) => void][] = [
    ['escape', (g) => expect(g.cancel()).toBe(true)],
    ['blur', (g) => g.cancel()],
    ['lost capture', (g) => expect(g.lostCapture(1)).toBe(true)],
    ['pointer cancel', (g) => expect(g.pointerCancel(1)).toBe(true)],
    // A real second finger is often non-primary; ownership must still abandon.
    ['pinch', (g) => expect(g.down({ pointerId: 2, button: 0 }, [2, 2])).toBe('abandon')],
    [
      'stale',
      () =>
        useScene.getState().updateNode(lawn.id, { strokes: [{ ...settings, points: [[3, 3]] }] }),
    ],
  ]
  for (const [name, end] of paths) {
    setScene(site, lawn)
    const target = captureTarget()
    const gesture = brush()
    gesture.down({ pointerId: 1, button: 0 }, [1, 1], target)
    gesture.move(1, [2, 2])
    expect(overridden()).toBeDefined()
    end(gesture)
    expect({ name, live: gesture.state !== null }).toEqual({ name, live: false })
    expect(overridden()).toBeUndefined()
    expect(target.held.size).toBe(0)
    // A late release of the abandoned pointer commits nothing.
    expect(gesture.up(1)).toBe(false)
    // Only the intervening edit is in history; the stroke never overwrites it.
    expect(history()).toBe(name === 'stale' ? 1 : 0)
    expect(current().strokes).toEqual(name === 'stale' ? [{ ...settings, points: [[3, 3]] }] : [])
    // Escape with nothing live falls through so the tool can leave.
    expect(gesture.cancel()).toBe(false)
  }
})

test('non-owning pointers neither paint nor commit the owner’s stroke', () => {
  const gesture = drag([[1, 1]])
  expect(gesture.move(2, [3, 3])).toBe('ignore')
  expect(gesture.up(2)).toBe(false)
  expect(gesture.state).not.toBeNull()
  gesture.move(1, [2, 1])
  expect(gesture.up(1)).toBe(true)
  expect(current().strokes[0]?.points).toEqual([
    [1, 1],
    [2, 1],
  ])
})

test('a camera move mid-stroke skips samples and resumes as a new segment, never a bridge', () => {
  dragging = true
  const blocked = brush()
  expect(blocked.down({ pointerId: 1, button: 0 }, [1, 1])).toBe('ignore')
  dragging = false
  const gesture = drag([
    [1, 1],
    [1.5, 1],
  ])
  dragging = true
  expect(gesture.move(1, [3, 3])).toBe('skip')
  dragging = false
  // After the move the pointer's ground point is far away: painting resumes there.
  gesture.move(1, [3, 2])
  gesture.move(1, [3.5, 2])
  gesture.up(1)
  expect(current().strokes.map((stroke) => stroke.points)).toEqual([
    [
      [1, 1],
      [1.5, 1],
    ],
    [
      [3, 2],
      [3.5, 2],
    ],
  ])
  expect(history()).toBe(1)
})

test('a camera move with no pointer motion (a wheel zoom) also splits the stroke', () => {
  let moved = () => {}
  const gesture = createBrushGesture(
    lawnBrushConsumer({ siteId: site.id, settings: () => settings }),
    {
      isCameraDragging: () => false,
      watchCamera: (listener) => {
        moved = listener
        return () => {
          moved = () => {}
        }
      },
    },
  )
  gestures.push(gesture)
  gesture.down({ pointerId: 1, button: 0 }, [1, 1], captureTarget())
  gesture.move(1, [1.5, 1])
  moved()
  gesture.move(1, [3, 3])
  gesture.up(1)
  expect(current().strokes.map((stroke) => stroke.points)).toEqual([
    [
      [1, 1],
      [1.5, 1],
    ],
    [[3, 3]],
  ])
})

test('modified and non-primary-button presses never paint', () => {
  for (const press of [
    { button: 2 },
    { button: 0, shiftKey: true },
    { button: 0, ctrlKey: true },
    { button: 0, metaKey: true },
  ])
    expect(brush().down({ pointerId: 1, ...press }, [1, 1])).toBe('ignore')
  expect(history()).toBe(0)
})

test('a press must land inside exactly one lawn of the site', () => {
  expect(brush().down({ pointerId: 1, button: 0 }, [9, 9])).toBe('ignore')
  const overlap = LawnNode.parse({ id: 'lawn_overlap', parentId: site.id, outline })
  setScene({ ...site, children: [lawn.id, overlap.id] } as AnyNode, lawn, overlap)
  expect(brush().down({ pointerId: 1, button: 0 }, [1, 1])).toBe('ignore')
  expect(refused).toEqual(['target', 'target'])
  expect(brush(undefined, 'site_other').down({ pointerId: 1, button: 0 }, [1, 1])).toBe('ignore')
})

test('running out of the point budget keeps the painted part of the stroke', () => {
  const saved: LawnStroke[] = [
    {
      ...settings,
      points: Array.from({ length: LAWN_LIMITS.maxStrokePoints - 2 }, () => [100, 100]),
    },
  ]
  const small: Point[] = [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ]
  setScene(site, LawnNode.parse({ ...lawn, outline: small, strokes: saved }))
  const gesture = drag([
    [0.2, 0.2],
    [0.4, 0.5],
    [0.8, 0.2],
    [0.2, 0.8],
  ])
  expect(refused).toEqual(['point-budget'])
  expect(gesture.full).toBe(true)
  // Further samples are not taken once the stroke is full.
  expect(gesture.move(1, [0.5, 0.5])).toBe('skip')
  expect(counts.at(-1)).toBe(LAWN_LIMITS.maxStrokePoints)
  expect(gesture.up(1)).toBe(true)
  expect(current().strokes).toHaveLength(2)
  expect(current().strokes[1]?.points).toEqual([
    [0.2, 0.2],
    [0.4, 0.5],
  ])
  expect(history()).toBe(1)
  useScene.temporal.getState().undo()
  expect(current().strokes).toEqual(saved)
})

test('a full lawn refuses the press without a preview or an undo entry', () => {
  setScene(
    site,
    LawnNode.parse({
      ...lawn,
      strokes: Array.from({ length: LAWN_LIMITS.maxStrokePoints }, () => ({
        ...settings,
        points: [[1, 1]],
      })),
    }),
  )
  expect(brush().down({ pointerId: 1, button: 0 }, [1, 1])).toBe('ignore')
  expect(refused).toEqual(['point-budget'])
  expect(overridden()).toBeUndefined()
  expect(history()).toBe(0)
})

test('running out of the work budget keeps what fits, and the agent path refuses the same work', () => {
  const largeOutline: Point[] = [
    [0, 0],
    [20, 0],
    [20, 30],
    [0, 30],
  ]
  const largeSite = SiteNode.parse({ ...site, polygon: { type: 'polygon', points: largeOutline } })
  const points: Point[] = Array.from({ length: 128 }, (_, index) => [1 + index / 128, 1])
  const large = LawnNode.parse({
    ...lawn,
    outline: largeOutline,
    strokes: Array.from({ length: 3 }, () => ({ ...settings, points })),
  })
  setScene(largeSite, large)
  const gesture = drag(
    Array.from({ length: 101 }, (_, index) => [2 + index / 100, index % 2 ? 2.2 : 2] as Point),
  )
  expect(refused).toContain('lawn_work_budget')
  expect(gesture.full).toBe(true)
  gesture.up(1)
  const kept = current().strokes
  expect(kept).toHaveLength(4)
  expect(kept.slice(0, 3)).toEqual(large.strokes)
  expect(kept[3]!.points.length).toBeGreaterThan(1)
  expect(kept[3]!.points.length).toBeLessThan(101)
  expect(() =>
    lawnPatchFacts(
      large,
      { strokes: [...large.strokes, { ...settings, points }] },
      useScene.getState().nodes,
    ),
  ).toThrow(/32,000,000/)
  expect(history()).toBe(1)
})

test('long straight strokes stay at two saved points while corners and reversals remain', () => {
  const path: Point[] = [[0, 1]]
  for (let index = 1; index <= 500; index++) path.push([index / 100, 1])
  const gesture = drag(path)
  expect(overridden()?.strokes).toEqual([
    {
      ...settings,
      points: [
        [0, 1],
        [5, 1],
      ],
    },
  ])
  for (const point of [
    [5, 2],
    [5, 1],
    [4, 1],
  ] satisfies Point[])
    gesture.move(1, point)
  gesture.up(1)
  expect(current().strokes[0]?.points).toEqual([
    [0, 1],
    [5, 1],
    [5, 2],
    [5, 1],
    [4, 1],
  ])
})

test('pointer jitter simplifies within brush-scale error', () => {
  const path: Point[] = [[0, 1]]
  for (let index = 1; index <= 500; index++) path.push([index / 100, 1 + (index % 2 ? 0.002 : 0)])
  drag(path).up(1)
  const points = current().strokes[0]?.points
  expect(points?.length).toBeLessThanOrEqual(8)
  expect(points?.[0]).toEqual([0, 1])
  expect(points?.at(-1)).toEqual([5, 1])
})

test('more flowers needs an explicit species and commits that choice with the stroke', () => {
  expect(brush({ effect: 'more-flowers' }).down({ pointerId: 1, button: 0 }, [1, 1])).toBe('ignore')
  expect(refused).toEqual(['flowers-required'])
  const gesture = drag([[1, 1]], {
    effect: 'more-flowers',
    flowerSpecies: 'clover',
    flowerDensity: 1,
  })
  expect(current().flowers).toEqual([])
  expect(overridden()?.flowers).toEqual([{ species: 'clover', share: 1 }])
  gesture.up(1)
  expect(current().flowers).toEqual([{ species: 'clover', share: 1 }])
  expect(current().flowerDensity).toBe(1)
  expect(history()).toBe(1)
  useScene.temporal.getState().undo()
  expect(current().flowers).toEqual([])
  expect(current().strokes).toEqual([])
})

test('nonfinite points and invalid settings neither preview nor write', () => {
  for (const point of [
    [NaN, 0],
    [Infinity, 0],
  ] satisfies Point[])
    expect(brush().down({ pointerId: 1, button: 0 }, point)).toBe('ignore')
  for (const radiusM of [NaN, Infinity, 0.01, 1001])
    expect(brush({ radiusM }).down({ pointerId: 1, button: 0 }, [1, 1])).toBe('ignore')
  const gesture = drag([[1, 1]])
  expect(gesture.move(1, [NaN, 1])).toBe('skip')
  gesture.cancel()
  expect(useLiveNodeOverrides.getState().overrides.size).toBe(0)
  expect(history()).toBe(0)
})

test('the release rechecks current ground before the one write', () => {
  const gesture = drag([[1, 1]])
  const moved = SiteNode.parse({
    ...site,
    polygon: {
      type: 'polygon',
      points: [
        [10, 10],
        [20, 10],
        [20, 20],
        [10, 20],
      ],
    },
  })
  // The site changes without touching the lawn, so the stroke is not stale.
  useScene.setState({ nodes: { ...useScene.getState().nodes, [site.id]: moved } })
  clearSceneHistory()
  expect(gesture.up(1)).toBe(true)
  expect(refused).toEqual(['lawn_empty'])
  expect(current().strokes).toEqual([])
  expect(overridden()).toBeUndefined()
  expect(history()).toBe(0)
})

test('long in-flight strokes keep both endpoints within the saved bound, and bad samples change nothing', () => {
  const path: Point[] = [[0, 0]]
  for (let i = 1; i <= 500; i++) path.push([i / 100, 1])
  const gesture = drag(path)
  expect(gesture.move(1, [NaN, 0])).toBe('skip')
  expect(gesture.move(1, [100001, 0])).toBe('skip')
  expect(gesture.up(1)).toBe(true)
  const points = current().strokes[0]?.points
  expect(points?.length).toBeLessThanOrEqual(128)
  expect(points?.[0]).toEqual([0, 0])
  expect(points?.at(-1)).toEqual([5, 1])
  expect(history()).toBe(1)
})

test('more than 64 dabs share one point budget without rewriting earlier strokes', () => {
  const saved = Array.from({ length: 65 }, () => ({ ...settings, points: [[1, 1]] as Point[] }))
  setScene(site, LawnNode.parse({ ...lawn, strokes: saved }))
  const gesture = drag([[2, 2]])
  expect(gesture.up(1)).toBe(true)
  expect(current().strokes).toHaveLength(66)
  expect(current().strokes.slice(0, -1)).toEqual(saved)
  expect(history()).toBe(1)
  useScene.temporal.getState().undo()
  expect(current().strokes).toEqual(saved)
})

test('sustained near-stationary jitter finalises bounded sample windows and keeps painting', () => {
  const before = useScene.getState().nodes
  const gesture = drag([[0, 1]])
  for (let index = 0; index < 1024; index++)
    expect(gesture.move(1, [1, index % 2 ? 1.002 : 1])).not.toBe('ignore')
  expect(gesture.full).toBe(false)
  expect(useScene.getState().nodes).toBe(before)
  gesture.up(1)
  const points = current().strokes[0]?.points
  // Periodic endpoints make progress instead of keeping an unbounded raw pointer history.
  expect(points?.length).toBeGreaterThan(2)
  expect(points?.length).toBeLessThanOrEqual(16)
  expect(points?.[0]).toEqual([0, 1])
  expect(points?.at(-1)).toEqual([1, 1.002])
  expect(refused).toEqual([])
  expect(history()).toBe(1)
})

test('detailed strokes may exceed 128 points without resampling away their corners', () => {
  setScene(
    site,
    LawnNode.parse({
      ...lawn,
      outline: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
    }),
  )
  const points: Point[] = [[0.1, 0.4]]
  for (let index = 1; index <= 160; index++) points.push([0.1 + index / 200, index % 2 ? 0.6 : 0.4])
  drag(points, { effect: 'taller' }).up(1)
  expect(current().strokes[0]?.points).toEqual(points)
})

test('a saved lawn keeps its build until something the build reads changes', () => {
  const bed = PlantingNode.parse({
    id: 'planting_key',
    parentId: site.id,
    outline: [
      [1, 1],
      [2, 1],
      [2, 2],
      [1, 2],
    ],
  })
  const tree = TreeNode.parse({ id: 'tree_key', parentId: site.id, position: [3, 0, 3] })
  setScene({ ...site, children: [lawn.id, bed.id, tree.id] } as AnyNode, lawn, bed, tree)
  const { updateNode } = useScene.getState()
  const key = () => lawnGeometryKey(current())
  const saved = key()
  expect(key()).toBe(saved)
  updateNode(tree.id, { position: [3.5, 0, 3] })
  updateNode(site.id, { name: 'Renamed' })
  updateNode(lawn.id, { name: 'Front lawn' })
  expect(key()).toBe(saved)

  const seen = new Set([saved])
  const changes: (() => void)[] = [
    () =>
      updateNode(bed.id, {
        outline: [
          [1, 1],
          [3, 1],
          [3, 2],
          [1, 2],
        ],
      }),
    () => updateNode(lawn.id, { height: lawn.height * 1.5 }),
    () => updateNode(lawn.id, { strokes: [{ ...settings, points: [[1, 3]] }] }),
    () =>
      updateNode(site.id, {
        polygon: {
          type: 'polygon',
          points: [
            [0, 0],
            [3.5, 0],
            [3.5, 4],
            [0, 4],
          ],
        },
      }),
    () => updateNode(site.id, { terrain: commitTerrainField(createTerrainField()) }),
  ]
  for (const change of changes) {
    change()
    const next = key()
    expect(seen.has(next)).toBe(false)
    expect(key()).toBe(next)
    seen.add(next)
  }
  // A preview is read by the build but not by the key, so every call rebuilds, and so does its end.
  useLiveNodeOverrides.getState().set(bed.id, { outline })
  const previewed = key()
  expect(key()).not.toBe(previewed)
  useLiveNodeOverrides.getState().clearAll()
  expect(key()).not.toBe(previewed)
})

test('a cancelled stroke and an undone one rebuild the lawn the stroke repainted in place', () => {
  const key = () => lawnGeometryKey(current())
  const saved = key()
  const stroke = () => {
    const gesture = drag([
      [1, 1],
      [2, 1],
    ])
    // As the mounted lawn does while it redraws single chunks.
    setLawnStrokeChunked(lawn.id, true)
    expect(key()).toBe(lawnGeometryKey(current()))
    return gesture
  }
  stroke().cancel()
  const cancelled = key()
  expect(cancelled).not.toBe(saved)

  stroke().up(1)
  keepLawnBuildFor(lawn.id, useScene.getState().nodes)
  expect(key()).toBe(cancelled)
  useScene.temporal.getState().undo()
  expect(current().strokes).toEqual([])
  expect(key()).not.toBe(cancelled)
})
