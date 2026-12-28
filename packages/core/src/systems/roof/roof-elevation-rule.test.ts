import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spatialGridManager } from '../../hooks/spatial-grid/spatial-grid-manager'
import { initSpatialGridSync } from '../../hooks/spatial-grid/spatial-grid-sync'
import { registerRoofPlanes, roofPlane } from '../../registry/__fixtures__/roof-planes'
import { registerEditRule } from '../../registry/edit-rules'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CeilingNode,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '../../schema'
import { coveredStoreyId } from '../../services/roof-level'
import { getLevelElevations } from '../../services/storey'
import {
  pauseSceneHistory,
  resumeSceneHistory,
  type SceneCommit,
  subscribeSceneCommits,
} from '../../store/history-control'
import useScene, { clearSceneHistory } from '../../store/use-scene'
import { planRoofElevationUpdates } from './roof-elevation'
import { roofElevationRule } from './roof-elevation-rule'
import { roofBearingTop } from './roof-plate'

type RafFn = (callback: (time: number) => void) => number
;(globalThis as unknown as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= (
  callback,
) => {
  callback(0)
  return 0
}
;(globalThis as unknown as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame ??=
  () => {}

const originalState = useScene.getState()
let unregister = () => {}
let stopGridSync = () => {}
let stopCommitSubscription = () => {}

beforeEach(() => {
  spatialGridManager.clear()
  useScene.setState({
    nodes: {},
    rootNodeIds: [],
    dirtyNodes: new Set<AnyNodeId>(),
    readOnly: false,
  })
  clearSceneHistory()
})

afterEach(() => {
  unregister()
  stopGridSync()
  stopCommitSubscription()
  spatialGridManager.clear()
  useScene.setState(originalState)
  clearSceneHistory()
})

function setup() {
  const level = LevelNode.parse({ height: 3, level: 0 })
  const upper = LevelNode.parse({ height: 3, level: 1 })
  const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0], height: 3 })
  const roof = RoofNode.parse({
    parentId: upper.id,
    support: { kind: 'walls' },
    position: [2, 0, 1],
    rotation: 0.4,
  })
  const manual = RoofNode.parse({ parentId: level.id, position: [6, 7, 8] })
  const otherWalls = [
    WallNode.parse({ parentId: level.id, start: [4, 0], end: [4, 3], height: 3 }),
    WallNode.parse({ parentId: level.id, start: [4, 3], end: [0, 3], height: 3 }),
    WallNode.parse({ parentId: level.id, start: [0, 3], end: [0, 0], height: 3 }),
  ]
  level.children = [wall.id, ...otherWalls.map((node) => node.id), manual.id]
  upper.children = [roof.id]
  useScene.setState({
    nodes: Object.fromEntries(
      [level, upper, wall, ...otherWalls, roof, manual].map((node) => [node.id, node]),
    ) as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [level.id, upper.id],
  })
  clearSceneHistory()
  unregister = registerEditRule(roofElevationRule)
  stopGridSync = initSpatialGridSync()
  return { level, upper, wall, otherWalls, roof, manual }
}

function currentRoof(id: RoofNode['id']): RoofNode {
  return useScene.getState().nodes[id] as RoofNode
}

describe('roofElevationRule', () => {
  test('a wall height edit carries the roof in its own commit and undo step', () => {
    const { wall, roof, manual } = setup()
    const commits: SceneCommit[] = []
    stopCommitSubscription = subscribeSceneCommits((commit) => commits.push(commit))
    useScene.getState().updateNode(wall.id, { height: 4.2 })
    expect(currentRoof(roof.id).position[1]).toBeCloseTo(1.2)
    expect(currentRoof(roof.id).rotation).toBe(0.4)
    expect(currentRoof(manual.id).position).toEqual([6, 7, 8])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(commits).toHaveLength(1)
    expect((commits[0]!.before.nodes[roof.id] as RoofNode).position[1]).toBe(0)
    expect((commits[0]!.current.nodes[roof.id] as RoofNode).position[1]).toBeCloseTo(1.2)
    expect(new Set(commits[0]?.changedNodeIds)).toEqual(new Set([wall.id, roof.id]))
    useScene.temporal.getState().undo()
    expect(currentRoof(roof.id).position[1]).toBe(0)
    useScene.temporal.getState().redo()
    expect(currentRoof(roof.id).position[1]).toBeCloseTo(1.2)
  })

  test('does not publish previews owned by an outer history pause', () => {
    const { wall, roof } = setup()
    const commits: SceneCommit[] = []
    stopCommitSubscription = subscribeSceneCommits((commit) => commits.push(commit))
    pauseSceneHistory(useScene)
    try {
      useScene.getState().updateNode(wall.id, { height: 4 })
      expect(currentRoof(roof.id).position[1]).toBe(1)
      expect(useScene.temporal.getState().isTracking).toBe(false)
      expect(commits).toHaveLength(0)
    } finally {
      resumeSceneHistory(useScene)
    }
  })

  test('follows the floor under its walls through later edits of that floor', () => {
    const { level, wall, roof } = setup()
    const slab = SlabNode.parse({
      elevation: 0.5,
      polygon: [
        [-1, -1],
        [5, -1],
        [5, 2],
        [-1, 2],
      ],
    })
    useScene.getState().createNode(slab, level.id)
    expect(currentRoof(roof.id).position[1]).toBe(0)
    useScene.getState().updateNode(wall.id, { height: 3.2 })
    expect(currentRoof(roof.id).position[1]).toBeCloseTo(0.7)
    useScene.getState().updateNode(slab.id, { elevation: 0.9 })
    expect(currentRoof(roof.id).position[1]).toBeCloseTo(1.1)
  })

  test('keeps a custom Y edit after follow mode is disabled', () => {
    const { wall, roof } = setup()
    useScene.getState().updateNode(roof.id, { support: { kind: 'level' }, position: [2, 9, 1] })
    useScene.getState().updateNode(wall.id, { height: 5 })
    expect(currentRoof(roof.id).position[1]).toBe(9)
    expect(currentRoof(roof.id).support).toEqual({ kind: 'level' })
  })

  test('a roof above its storey at a height of its own keeps its height over that storey as the storey grows', () => {
    const { level, roof, manual } = setup()
    useScene.getState().updateNode(roof.id, { support: { kind: 'level' }, position: [2, 0, 1] })
    // the walls stay 3 m tall: the roof stays on them, 0.5 m under the risen roof level's floor
    useScene.getState().updateNode(level.id, { height: 3.5 })
    expect(currentRoof(roof.id).position).toEqual([2, -0.5, 1])
    expect(currentRoof(manual.id).position).toEqual([6, 7, 8])
    useScene.temporal.getState().undo()
    expect((useScene.getState().nodes[level.id] as LevelNode).height).toBe(3)
    expect(currentRoof(roof.id).position).toEqual([2, 0, 1])
  })

  test('undo and redo restore custom/follow mode and Y together', () => {
    const { roof } = setup()
    useScene.getState().updateNode(roof.id, { support: { kind: 'level' }, position: [2, 9, 1] })
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useScene.temporal.getState().undo()
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'walls' }, position: [2, 0, 1] })
    useScene.temporal.getState().redo()
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'level' }, position: [2, 9, 1] })
    useScene.getState().updateNode(roof.id, { support: { kind: 'walls' } })
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'walls' }, position: [2, 0, 1] })
    expect(useScene.temporal.getState().pastStates).toHaveLength(2)
    useScene.temporal.getState().undo()
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'level' }, position: [2, 9, 1] })
    useScene.temporal.getState().redo()
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'walls' }, position: [2, 0, 1] })
  })

  test('deleting all walls freezes Y and redrawing an enclosure resumes following', () => {
    const { level, wall, otherWalls, roof } = setup()
    useScene.getState().updateNode(wall.id, { height: 4 })
    const walls = [wall, ...otherWalls]
    useScene.getState().deleteNodes(walls.map((node) => node.id))
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'walls' }, position: [2, 1, 1] })
    const replacements = walls.map((node) =>
      WallNode.parse({ ...node, id: undefined, height: 2.5 }),
    )
    useScene.getState().createNodes(replacements.map((node) => ({ node, parentId: level.id })))
    expect(currentRoof(roof.id)).toMatchObject({
      support: { kind: 'walls' },
      position: [2, -0.5, 1],
    })
    useScene.temporal.getState().undo()
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'walls' }, position: [2, 1, 1] })
    useScene.temporal.getState().redo()
    expect(currentRoof(roof.id)).toMatchObject({
      support: { kind: 'walls' },
      position: [2, -0.5, 1],
    })
  })

  test('an XZ-only move resolves a different enclosure without changing mode', () => {
    const { level, wall, otherWalls, roof } = setup()
    const second = [wall, ...otherWalls].map((node) =>
      WallNode.parse({
        ...node,
        id: undefined,
        height: 5,
        start: [node.start[0] + 10, node.start[1]],
        end: [node.end[0] + 10, node.end[1]],
      }),
    )
    useScene.getState().createNodes(second.map((node) => ({ node, parentId: level.id })))
    useScene.getState().updateNode(roof.id, { position: [12, 0, 1] })
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'walls' }, position: [12, 2, 1] })
  })

  test('nothing moves without an edit', () => {
    const { roof } = setup()
    unregister()
    useScene.getState().updateNode(roof.id, { support: { kind: 'level' }, position: [2, 8, 1] })
    clearSceneHistory()
    unregister = registerEditRule(roofElevationRule)
    expect(currentRoof(roof.id)).toMatchObject({ support: { kind: 'level' }, position: [2, 8, 1] })
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test("a roof of faces follows the walls under its faces' outlines as a face moves", () => {
    // A plugin's planes (`capabilities.roofs`) find the roof's walls by their outlines.
    registerRoofPlanes()
    const { level, upper, roof } = setup()
    const tall = WallNode.parse({ parentId: level.id, start: [10, 0], end: [14, 0], height: 4.2 })
    const plane = roofPlane('roofplane_a', [-1, -1, 5, 4], 0)
    useScene.getState().createNode(tall, level.id)
    useScene.getState().updateNode(roof.id, { position: [0, 0, 0], rotation: 0 })
    useScene.getState().createNode(plane, roof.id)
    // Over the 3 m enclosure: the walls' tops are the upper level's floor.
    expect(currentRoof(roof.id).position[1]).toBeCloseTo(0)
    expect((useScene.getState().nodes[upper.id] as LevelNode).children).toContain(roof.id)

    const moved = roofPlane('roofplane_a', [9, -1, 15, 1], 0) as AnyNode & { polygon: unknown }
    useScene.getState().updateNode(plane.id, {
      polygon: moved.polygon,
      baseline: (moved as unknown as { baseline: unknown }).baseline,
    } as Partial<AnyNode>)
    // Over the 4.2 m wall alone now: 1.2 m over the upper floor.
    expect(currentRoof(roof.id).position[1]).toBeCloseTo(1.2)
  })

  /**
   * The upper storey's walls carry a roof kept on that storey; under it, apart from the house, a room
   * whose floor stands 80 cm over its reference and lifts whatever covers it.
   */
  function setupOverRaisedRoom() {
    const ring = (x: number, w: number, d: number): [number, number][] => [
      [x, 0],
      [x + w, 0],
      [x + w, d],
      [x, d],
    ]
    const room = ring(20, 4, 4)
    const zone = ZoneNode.parse({
      id: 'zone_raised',
      parentId: 'level_0',
      name: 'Raised',
      polygon: room,
      spaceRole: 'room',
    })
    const plate = SlabNode.parse({
      id: 'slab_raised',
      parentId: 'level_0',
      polygon: room,
      plateRole: 'base',
      elevation: 0.85,
      floorHeight: 0.85,
      referenceFloorElevation: 0.05,
      zoneIds: [zone.id],
    })
    const walls = (level: string, height: number) =>
      ring(0, 12, 8).map((start, i, all) =>
        WallNode.parse({
          id: `wall_${level}_${i}`,
          parentId: level,
          start,
          end: all[(i + 1) % 4]!,
          height,
        }),
      )
    const upperWalls = walls('level_1', 2.55)
    const segment = RoofSegmentNode.parse({
      id: 'rseg_1',
      parentId: 'roof_1',
      position: [6, 0, 4],
      width: 12,
      depth: 8,
    })
    const roof = RoofNode.parse({
      id: 'roof_1',
      parentId: 'level_2',
      support: { kind: 'walls' },
      position: [0, -0.15, 0],
      children: [segment.id],
    })
    const level = (n: number, height: number, children: string[]) =>
      LevelNode.parse({ id: `level_${n}`, parentId: 'building_1', level: n, height, children })
    const all = [
      BuildingNode.parse({ id: 'building_1', children: ['level_0', 'level_1', 'level_2'] }),
      level(0, 2.7, [zone.id, plate.id]),
      level(
        1,
        2.7,
        upperWalls.map(({ id }) => id),
      ),
      level(2, 1, [roof.id]),
      zone,
      plate,
      ...upperWalls,
      roof,
      segment,
    ]
    useScene.setState({
      nodes: Object.fromEntries(all.map((node) => [node.id, node])) as Record<AnyNodeId, AnyNode>,
      rootNodeIds: ['building_1'] as never,
    })
    clearSceneHistory()
    unregister = registerEditRule(roofElevationRule)
    stopGridSync = initSpatialGridSync()
    return room
  }

  test('nothing an edit can put over, under or beside a roof leaves it off its walls', () => {
    // Everything the pass this rule replaced reacted to, each checked against the complete plan.
    const room = setupOverRaisedRoom()
    const { getState } = useScene
    const owed = () => planRoofElevationUpdates(getState().nodes)
    const datum = () => getLevelElevations(getState().nodes).get('level_1')!.baseY
    expect(owed()).toEqual([])
    const over = (node: AnyNode, level: string) => () => getState().createNode(node, level as never)
    const patch = (id: string, data: object) => () => getState().updateNode(id as never, data)
    const start = datum()
    const lifted = new Set<number>()
    const edits: [string, () => void][] = [
      [
        'a ceiling over it',
        over(CeilingNode.parse({ id: 'ceiling_1', polygon: room, height: 2.5 }), 'level_1'),
      ],
      ['that ceiling gone', () => getState().deleteNode('ceiling_1' as never)],
      [
        'a room over it',
        over(
          ZoneNode.parse({ id: 'zone_up', name: 'Up', polygon: room, spaceRole: 'room' }),
          'level_1',
        ),
      ],
      ['that room moved away', patch('zone_up', { polygon: room.map(([x, z]) => [x + 30, z]) })],
      [
        'a wall over it',
        over(
          WallNode.parse({ id: 'wall_up', start: [20, 2], end: [24, 2], height: 2.5 }),
          'level_1',
        ),
      ],
      ['the floor under it raised', patch('slab_raised', { floorHeight: 1.05, elevation: 1.05 })],
      ['the room under it no longer one', patch('zone_raised', { spaceRole: null })],
      ['and again one', patch('zone_raised', { spaceRole: 'room' })],
      ['the wall over it gone', () => getState().deleteNode('wall_up' as never)],
      [
        'a floor under the walls',
        over(
          SlabNode.parse({
            id: 'slab_up',
            elevation: 0.3,
            polygon: [
              [-1, -1],
              [13, -1],
              [13, 9],
              [-1, 9],
            ],
          }),
          'level_1',
        ),
      ],
      ['a storey taller', patch('level_0', { height: 3.1 })],
      ['a level lifted', patch('level_1', { baseElevation: 0.4 })],
      ['a wall taller', patch('wall_level_1_0', { height: 3 })],
      ['the roof moved', patch('rseg_1', { position: [6, 0, 5] })],
    ]
    for (const [name, edit] of edits) {
      edit()
      lifted.add(datum())
      expect([name, owed()]).toEqual([name, []])
      const kept = getState().nodes.roof_1 as unknown as RoofNode
      useScene.temporal.getState().undo()
      expect([name, 'undone', owed()]).toEqual([name, 'undone', []])
      useScene.temporal.getState().redo()
      expect(getState().nodes['roof_1' as never]).toEqual(kept as never)
    }
    expect(lifted).toContain(start)
    expect(lifted.size).toBeGreaterThan(3)
  })

  test('a partition carries a roof only where no other wall does', () => {
    const wall = (id: string, height: number, inside: boolean) =>
      WallNode.parse({
        id,
        parentId: 'level_0',
        start: [0, 0],
        end: [4, 0],
        height,
        frontSide: 'interior',
        backSide: inside ? 'interior' : 'exterior',
      })
    const walls = [wall('wall_out', 2.5, false), wall('wall_in', 3.2, true)]
    const free = WallNode.parse({ ...walls[0]!, id: 'wall_free', height: 2.9, backSide: 'unknown' })
    const level = LevelNode.parse({
      id: 'level_0',
      level: 0,
      height: 2.7,
      children: [...walls, free].map(({ id }) => id),
    })
    const nodes = Object.fromEntries([level, ...walls, free].map((node) => [node.id, node]))
    const top = (...ids: string[]) => roofBearingTop('level_0', ids, nodes)
    expect(top('wall_out', 'wall_in')).toBeCloseTo(2.5)
    expect(top('wall_out', 'wall_in', 'wall_free')).toBeCloseTo(2.9)
    expect(top('wall_in')).toBeCloseTo(3.2)
    expect(top()).toBeUndefined()
  })

  type Ring = [number, number][]
  const box = (x: number, z: number, w: number, d: number): Ring => [
    [x, z],
    [x + w, z],
    [x + w, z + d],
    [x, z + d],
  ]
  /** A closed ring of walls, their tops as `height` gives them (none: the storey's). */
  const ringOf = (
    prefix: string,
    parentId: string,
    ring: Ring,
    height: (i: number) => { height?: number; endHeightOffset?: number },
  ) =>
    ring.map((start, i) =>
      WallNode.parse({
        id: `wall_${prefix}${i}`,
        parentId,
        start,
        end: ring[(i + 1) % ring.length]!,
        ...height(i),
      }),
    )
  type Part = { rect: [number, number, number, number]; plane?: boolean }
  /** One wall-supported roof kept on the last of `storeys`, over `part`, saved at `y`. */
  const roofedScene = (
    storeys: { height: number; walls?: WallNode[]; others?: AnyNode[]; role?: string }[],
    { rect: [x, z, w, d], plane }: Part,
    y: number,
  ) => {
    const part = plane
      ? roofPlane('roofplane_1', [x, z, x + w, z + d], 0, { parentId: 'roof_1' })
      : RoofSegmentNode.parse({
          id: 'rseg_1',
          parentId: 'roof_1',
          position: [x + w / 2, 0, z + d / 2],
          width: w,
          depth: d,
        })
    const roof = RoofNode.parse({
      id: 'roof_1',
      parentId: `level_${storeys.length - 1}`,
      support: { kind: 'walls' },
      position: [0, y, 0],
      children: [part.id],
    })
    const levels = storeys.map(({ height, walls = [], others = [], role }, level) =>
      LevelNode.parse({
        ...(role ? { metadata: { role } } : {}),
        id: `level_${level}`,
        parentId: 'building_1',
        level,
        height,
        children: [
          ...[...walls, ...others].map(({ id }) => id),
          ...(level === storeys.length - 1 ? [roof.id] : []),
        ],
      }),
    )
    const nodes = [
      BuildingNode.parse({ id: 'building_1', children: levels.map(({ id }) => id) }),
      ...levels,
      ...storeys.flatMap(({ walls = [], others = [] }) => [...walls, ...others]),
      roof,
      part,
    ]
    return Object.fromEntries(nodes.map((node) => [node.id, node])) as Record<string, AnyNode>
  }
  const open = (scene: Record<string, AnyNode>) => {
    useScene.getState().setScene(structuredClone(scene) as never, ['building_1'] as never)
    clearSceneHistory()
    unregister = registerEditRule(roofElevationRule)
  }
  const held = () => currentRoof('roof_1' as never)
  const covered = () => coveredStoreyId(useScene.getState().nodes, held())

  for (const plane of [false, true])
    test(`a roof of ${plane ? "a plugin's faces" : 'segments'} saved off its walls opens as saved, and an edit of what carries it seats it`, () => {
      registerRoofPlanes()
      const house = () =>
        roofedScene(
          [
            {
              height: 2.7,
              walls: ringOf('', 'level_0', box(0, 0, 12, 8), () => ({ height: 3.5 })),
            },
            { height: 1, walls: [] },
          ],
          { rect: [0, 0, 12, 8], plane },
          0,
        )
      const { getState } = useScene
      const edits: [string, () => void][] = [
        ['a wall of it', () => getState().updateNode('wall_1' as never, { name: 'East' })],
        ['the storey under it', () => getState().updateNode('level_0' as never, { height: 2.71 })],
        ['its own level', () => getState().updateNode('level_1' as never, { height: 1.2 })],
      ]
      for (const [name, edit] of edits) {
        unregister()
        open(house())
        expect([name, held().position[1]]).toEqual([name, 0])
        expect(useScene.temporal.getState().pastStates).toHaveLength(0)
        edit()
        expect(held().position[1]).toBeCloseTo(name.startsWith('the storey') ? 0.79 : 0.8)
        useScene.temporal.getState().undo()
        expect([name, held().position[1]]).toEqual([name, 0])
      }
    })

  test("a lower wing's roof stays on the lower walls, however high they carry it", () => {
    const upper = ringOf('up', 'level_1', box(0, 0, 4, 4), () => ({}))
    open(
      roofedScene(
        [
          { height: 2.7, walls: ringOf('', 'level_0', box(0, 0, 12, 8), () => ({ height: 4.2 })) },
          { height: 2.7, walls: upper },
        ],
        { rect: [4, 0, 8, 8] },
        0,
      ),
    )
    const { getState } = useScene
    expect(covered()).toBe('level_0')
    for (const name of ['East', 'South', 'North']) {
      getState().updateNode('wall_1' as never, { name })
      expect([name, held().position[1], covered()]).toEqual([name, 1.5, 'level_0'])
    }
    // Over the tops of the upper storey's walls beside it: 6.2 m on a storey 2.7 m tall.
    getState().updateNode('wall_1' as never, { height: 6.2 })
    expect(held().position[1]).toBeCloseTo(3.5)
    expect(covered()).toBe('level_0')
    getState().updateNode('wall_1' as never, { name: 'East' })
    expect(held().position[1]).toBeCloseTo(3.5)
    getState().updateNode('wall_1' as never, { height: 4.2 })
    expect(held().position[1]).toBeCloseTo(1.5)
    expect(covered()).toBe('level_0')
  })

  for (const role of ['roof', 'storey'])
    test(`a support level between a ${role} and the walls below changes nothing of what carries the roof`, () => {
      const eave = () =>
        getLevelElevations(useScene.getState().nodes).get('level_2')!.baseY + held().position[1]
      const scene = roofedScene(
        [
          { height: 2.7, walls: ringOf('', 'level_0', box(0, 0, 12, 8), () => ({ height: 2.7 })) },
          { height: 0.4, role: 'support' },
          role === 'roof'
            ? { height: 2.7, role }
            : { height: 2.7, walls: ringOf('up', 'level_2', box(0, 0, 4, 4), () => ({})) },
        ],
        { rect: [4, 0, 8, 8] },
        -0.4,
      )
      open(scene)
      expect(covered()).toBe('level_0')
      useScene.getState().updateNode('wall_1' as never, { height: 3.5 })
      expect(eave()).toBeCloseTo(3.5, 5)
      expect(covered()).toBe('level_0')
      unregister()
      open(scene)
      for (const [id, height] of [
        ['level_0', 3.5],
        ['level_1', 0.7],
      ] as const) {
        useScene.getState().updateNode(id as never, { height })
        expect([id, eave()]).toEqual([id, expect.closeTo(2.7, 5)])
        expect(covered()).toBe('level_0')
      }
    })

  test("a roof on its own storey's walls stays on those, however low they are", () => {
    open(
      roofedScene(
        [
          { height: 2.7, walls: ringOf('', 'level_0', box(0, 0, 12, 8), () => ({ height: 2.7 })) },
          { height: 2.7, walls: ringOf('up', 'level_1', box(0, 0, 8, 8), () => ({ height: 2.5 })) },
        ],
        { rect: [0, 0, 8, 8] },
        2.5,
      ),
    )
    expect(covered()).toBe('level_1')
    const walls = [0, 1, 2, 3].map((i) => ({ id: `wall_up${i}`, data: { height: 0.9 } }))
    useScene.getState().updateNodes(walls as never)
    expect(held().position[1]).toBeCloseTo(0.9)
    expect(covered()).toBe('level_1')
    useScene.getState().updateNode('wall_up0' as never, { height: 2.6 })
    expect(held().position[1]).toBeCloseTo(2.6)
    expect(covered()).toBe('level_1')
  })

  test('applied again, the rule changes nothing, and no roof changes storey', () => {
    registerRoofPlanes()
    let seed = 20261222
    const roll = (from: number, to: number) => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return from + (to - from) * (seed / 4294967296)
    }
    const { getState } = useScene
    let moved = 0
    const stood = new Set<string>()
    unregister = registerEditRule(roofElevationRule)
    for (let house = 0; house < 150; house++) {
      const [w, d, over] = [roll(7, 14), roll(5, 10), roll(2, 5)]
      const top = () => ({
        ...(roll(0, 1) < 0.8 ? { height: roll(1.2, 6.5) } : {}),
        ...(roll(0, 1) < 0.2 ? { endHeightOffset: roll(-0.8, 1.5) } : {}),
      })
      const floor = (level: string, ring: Ring) =>
        roll(0, 1) < 0.5
          ? [
              SlabNode.parse({
                id: `slab_${level}`,
                parentId: level,
                polygon: ring,
                elevation: roll(-0.4, 0.6),
              }),
            ]
          : []
      const lower = box(0, 0, w, d)
      const upper = box(0, 0, over, roll(0, 1) < 0.5 ? d : d / 2)
      const wing = roll(0, 1) < 0.6
      const between = house % 3 === 0
      const upperId = between ? 'level_2' : 'level_1'
      const storeys = [
        {
          height: roll(2.2, 3.4),
          walls: ringOf('', 'level_0', lower, top),
          others: floor('level_0', lower),
        },
        ...(between ? [{ height: roll(0.2, 0.6), role: 'support' }] : []),
        {
          height: roll(2.2, 3.4),
          walls: ringOf('up', upperId, upper, top),
          others: floor(upperId, upper),
        },
      ]
      useScene.setState({
        rootNodeIds: ['building_1'] as never,
        nodes: roofedScene(
          storeys,
          {
            rect: wing ? [over, 0, w - over, d] : [0, 0, over, upper[2]![1]],
            plane: roll(0, 1) < 0.5,
          },
          wing ? roll(-0.5, 1) : roll(1.8, 3),
        ) as never,
      })
      for (let step = 0; step < 4; step++) {
        const before = getState().nodes
        const storey = covered()
        const id = `wall_${roll(0, 1) < 0.5 ? 'up' : ''}${Math.floor(roll(0, 4))}`
        if (roll(0, 1) < 0.25)
          getState().updateNode((roll(0, 1) < 0.5 ? 'level_0' : upperId) as never, {
            height: roll(2.2, 3.4),
          })
        else getState().updateNode(id as never, { height: roll(1.2, 6.5), ...top() })
        const after = getState().nodes
        const at = `house ${house}, edit ${step}`
        if (after.roof_1 !== before.roof_1) moved++
        expect([at, covered()]).toEqual([at, storey])
        stood.add(storey!)
        expect([at, planRoofElevationUpdates(after)]).toEqual([at, []])
        const changed = Object.keys(after).filter(
          (key) => before[key as never] !== after[key as never],
        )
        for (const from of [before, after])
          expect([at, roofElevationRule.settle({ before: from, after, changed })]).toEqual([
            at,
            null,
          ])
      }
    }
    expect(moved).toBeGreaterThan(100)
    expect([...stood].sort()).toEqual(['level_0', 'level_1', 'level_2'])
  })

  test('ignores drift under a tenth of a millimetre and stops once unregistered', () => {
    const { wall, roof } = setup()
    useScene.getState().updateNode(wall.id, { height: 3.00001 })
    expect(currentRoof(roof.id).position[1]).toBe(0)
    useScene.getState().updateNode(wall.id, { height: 4 })
    useScene.getState().updateNode(wall.id, { height: 5 })
    expect(currentRoof(roof.id).position[1]).toBe(2)
    unregister()
    useScene.getState().updateNode(wall.id, { height: 6 })
    expect(currentRoof(roof.id).position[1]).toBe(2)
  })
})
