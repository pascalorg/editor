import { describe, expect, test } from 'bun:test'
import {
  findOpenWallEnds,
  isNativeWall,
  LevelNode,
  type OpenWallEnd,
  openWallEnds,
  planJoinOpenWallEnd,
  type SceneCommit,
  subscribeSceneCommits,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  collapseMutualOpenWallEnds,
  formatOpenWallEndDistance,
  joinOpenWallEnd,
  openWallEndLabel,
  openWallEndsSummary,
  visibleOpenWallEnds,
} from './open-wall-ends'

const end = (overrides: Partial<OpenWallEnd>): OpenWallEnd => ({
  wallId: 'wall_a',
  end: 'end',
  point: [0, 0],
  reason: 'gap',
  ...overrides,
})

describe('open wall end labels', () => {
  test('name the problem with the distance a person would say', () => {
    expect(openWallEndLabel(end({ reason: 'gap', gap: 0.04 }), 'metric')).toBe('4 cm gap')
    expect(openWallEndLabel(end({ reason: 'gap', gap: 0.004 }), 'metric')).toBe('4 mm gap')
    expect(
      openWallEndLabel(
        end({
          reason: 'crosses',
          point: [0, 0],
          candidate: { wallId: 'wall_b', point: [0.12, 0], kind: 'body' },
        }),
        'metric',
      ),
    ).toBe('Overlaps by 12 cm')
    expect(openWallEndLabel(end({ reason: 'parallel', gap: 0.05 }), 'metric')).toBe(
      'Parallel, 5 cm apart',
    )
    expect(openWallEndLabel(end({ reason: 'rejected' }), 'metric')).toBe('Not joined')
    expect(openWallEndLabel(end({ reason: 'isolated' }), 'metric')).toBeNull()
  })

  test('falls back to the distance to the candidate when the gap is not given', () => {
    const label = openWallEndLabel(
      end({ reason: 'gap', candidate: { wallId: 'wall_b', point: [0, 0.03], kind: 'endpoint' } }),
      'metric',
    )
    expect(label).toBe('3 cm gap')
  })

  test('imperial distances read in inches below a foot', () => {
    expect(formatOpenWallEndDistance(0.0381, 'imperial')).toBe('1.5"')
    expect(formatOpenWallEndDistance(0.2, 'imperial')).toBe('7.9"')
    expect(formatOpenWallEndDistance(1.2, 'metric')).toBe('1.2m')
  })
})

describe('which open ends the floor plan marks', () => {
  const nearMissRoomless = end({
    wallId: 'roomless',
    candidate: { wallId: 'x', point: [0.04, 0], kind: 'endpoint' },
  })
  const nearMissInRoom = end({
    wallId: 'in_room',
    candidate: { wallId: 'x', point: [0.04, 0], kind: 'endpoint' },
  })
  const isolatedRoomless = end({ wallId: 'roomless', end: 'start', reason: 'isolated' })
  const ends = [nearMissRoomless, nearMissInRoom, isolatedRoomless]
  const roomWallIds = new Set(['in_room'])

  test('outside drawing, only near misses on walls that bound no room', () => {
    expect(visibleOpenWallEnds(ends, roomWallIds, false)).toEqual([nearMissRoomless])
  })

  test('while drawing, every near miss and the loose ends of room-less walls', () => {
    expect(visibleOpenWallEnds(ends, roomWallIds, true)).toEqual(ends)
  })

  test('a summary only when something is left to join', () => {
    expect(openWallEndsSummary(0)).toBeNull()
    expect(openWallEndsSummary(2)).toBe("2 wall ends aren't joined — rooms can't close")
  })
})

test("two ends that are each other's candidate show once, on the wall that slides straight", () => {
  // Horizontal wall_a ends at (0, 1); vertical wall_b starts 9 cm above it.
  const a = end({
    wallId: 'wall_a',
    end: 'end',
    point: [0, 1],
    candidate: { wallId: 'wall_b', point: [0, 1.09], kind: 'endpoint' },
  })
  const b = end({
    wallId: 'wall_b',
    end: 'start',
    point: [0, 1.09],
    candidate: { wallId: 'wall_a', point: [0, 1], kind: 'endpoint' },
  })
  const lone = end({
    wallId: 'wall_c',
    candidate: { wallId: 'wall_a', point: [2, 1], kind: 'body' },
  })
  const directions: Record<string, [number, number]> = {
    wall_a: [4.5, 0],
    wall_b: [0, 4.41],
    wall_c: [1, 0],
  }
  expect(collapseMutualOpenWallEnds([a, b, lone], (id) => directions[id] ?? null)).toEqual([
    b,
    lone,
  ])
})

test('Join emits one scene commit and one undo step, restoring both wall endpoints on undo', () => {
  const before = useScene.getState()
  const history = useScene.temporal.getState()
  const source = WallNode.parse({
    id: 'wall_join_source',
    parentId: 'level_join',
    start: [0, 0],
    end: [2, 0],
  })
  const target = WallNode.parse({
    id: 'wall_join_target',
    parentId: 'level_join',
    start: [2.09, 0],
    end: [2.09, 2],
  })
  const level = LevelNode.parse({ id: 'level_join', children: [source.id, target.id] })
  useScene.setState({
    nodes: { [level.id]: level, [source.id]: source, [target.id]: target },
    readOnly: false,
  })
  useScene.temporal.getState().resume()
  useScene.temporal.getState().clear()
  const commits: SceneCommit[] = []
  const unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))
  try {
    const diagnostic = {
      wallId: source.id,
      end: 'end',
      point: source.end,
      reason: 'gap',
      candidate: { wallId: target.id, point: target.start, kind: 'endpoint' },
    } satisfies OpenWallEnd
    expect(joinOpenWallEnd(diagnostic)).toBeNull()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(commits).toHaveLength(1)
    expect(commits[0]?.origin).toBe('local')
    expect(commits[0]?.current.nodes[source.id]).toMatchObject({ end: target.start })
    expect(useScene.getState().nodes[source.id]).toMatchObject({ end: target.start })
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[source.id]).toMatchObject({
      start: source.start,
      end: source.end,
    })
    expect(useScene.getState().nodes[target.id]).toEqual(target)
    commits.length = 0
    expect(joinOpenWallEnd({ ...diagnostic, point: [1, 0] })).toBe('This wall end has changed')
    expect(commits).toHaveLength(0)
    useScene.setState({ readOnly: true })
    expect(joinOpenWallEnd(diagnostic)).toBe('This scene is read-only')
    expect(useScene.getState().nodes[source.id]).toMatchObject({ end: source.end })
    expect(commits).toHaveLength(0)
  } finally {
    unsubscribe()
    useScene.setState(before)
    useScene.temporal.setState(history)
  }
})

// Far from the end, but it stands between the two: only without it do they meet as they are.
for (const [thickness, gap] of [
  [0.1, 0.04],
  [0.8, 0.25],
] as const)
  test(`a marker from before a far wall went joins nothing (${thickness} m thick)`, () => {
    const before = useScene.getState()
    const history = useScene.temporal.getState()
    const wall = (id: string, start: [number, number], end: [number, number]) =>
      WallNode.parse({ id, parentId: 'level_join', start, end, thickness })
    const walls = [
      wall('wall_a', [-12, 0], [0, 0]),
      wall('wall_b', [0, 4], [0, gap]),
      wall('wall_c', [-8, -2], [-8, 2]),
    ]
    const level = LevelNode.parse({ id: 'level_join', children: walls.map(({ id }) => id) })
    const put = (shown: WallNode[]) =>
      useScene.setState({
        nodes: Object.fromEntries([level, ...shown].map((node) => [node.id, node])),
        readOnly: false,
      })
    try {
      useScene.temporal.getState().resume()
      put(walls)
      const { ends, joined } = openWallEnds(useScene.getState().nodes, level.id)
      const marked = ends.map(joined).find(({ wallId }) => wallId === 'wall_b')!
      expect(marked.candidate).toBeDefined()
      put(walls.slice(0, 2))
      useScene.temporal.getState().clear()
      expect(joinOpenWallEnd(marked)).toBe('This wall end has changed')
      expect(useScene.getState().nodes['wall_b' as never]).toEqual(walls[1] as never)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      put(walls)
      expect(joinOpenWallEnd(marked)).toBeNull()
    } finally {
      useScene.setState(before)
      useScene.temporal.setState(history)
    }
  })

test('a gap core plans as a squared corner shows once, on the end that moves', () => {
  // Both ends name the corner (0, 1): wall_a stays put, wall_b slides 9 cm down onto it.
  const a = end({
    wallId: 'wall_a',
    end: 'end',
    point: [0, 1],
    candidate: { wallId: 'wall_b', point: [0, 1], kind: 'endpoint' },
  })
  const b = end({
    wallId: 'wall_b',
    end: 'start',
    point: [0, 1.09],
    candidate: { wallId: 'wall_a', point: [0, 1], kind: 'endpoint' },
  })
  const directions: Record<string, [number, number]> = { wall_a: [4.5, 0], wall_b: [0, 4.41] }
  expect(collapseMutualOpenWallEnds([a, b], (id) => directions[id] ?? null)).toEqual([b])
})

test.each([
  {
    name: 'target endpoint',
    a: [
      [0, 0],
      [2, 0],
    ],
    b: [
      [2.09, 0],
      [4, 0],
    ],
    marker: 'wall_a',
  },
  {
    name: 'squared corner',
    a: [
      [-4.5, 1],
      [0, 1],
    ],
    b: [
      [0, 1.09],
      [0, 5.5],
    ],
    marker: 'wall_b',
  },
])('a real $name gap can be joined from either end and shows one marker', ({ a, b, marker }) => {
  const walls = [
    WallNode.parse({
      id: 'wall_a',
      parentId: 'level_pair',
      start: a[0],
      end: a[1],
      thickness: 0.1,
    }),
    WallNode.parse({
      id: 'wall_b',
      parentId: 'level_pair',
      start: b[0],
      end: b[1],
      thickness: 0.1,
    }),
  ]
  const nodes = Object.fromEntries(walls.map((wall) => [wall.id, wall]))
  const ends = findOpenWallEnds(nodes, 'level_pair').filter((end) => end.candidate)
  expect(ends).toHaveLength(2)
  for (const diagnostic of ends) {
    const result = planJoinOpenWallEnd(nodes, diagnostic)
    expect(result.ok).toBe(true)
    if (!result.ok) continue
    const resolved =
      diagnostic.end === 'start' ? result.plan.resolvedStart : result.plan.resolvedEnd
    expect(resolved).toEqual(diagnostic.candidate!.point)
    const joined = { ...nodes }
    for (const { id, data } of result.plan.changes.update) {
      if (joined[id]) joined[id] = { ...joined[id]!, ...data } as (typeof walls)[number]
    }
    for (const id of result.plan.changes.delete) delete joined[id]
    for (const { node: wall } of result.plan.changes.create) {
      if (isNativeWall(wall)) joined[wall.id] = wall
    }
    expect(findOpenWallEnds(joined, 'level_pair').filter((end) => end.candidate)).toEqual([])
  }
  const collapsed = collapseMutualOpenWallEnds(ends, (id) => {
    const wall = nodes[id]
    return wall ? [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]] : null
  })
  expect(collapsed).toHaveLength(1)
  expect(collapsed[0]?.wallId).toBe(marker)
})
