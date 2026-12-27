import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  DoorNode,
  getWallCurveLength,
  getWallEffectiveHeightForNodes,
  LevelNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { inspectorRows, row as rowOf } from '../__tests__/inspector-rows'
import { wallTopIntent } from './intent'
import { wallParametrics } from './parametrics'

const saved = { scene: useScene.getState(), viewer: useViewer.getState() }
afterEach(() => {
  useScene.setState(saved.scene)
  useViewer.setState(saved.viewer)
})

function fixture() {
  const wall = WallNode.parse({ id: 'wall_model', start: [1, 2], end: [4, 2], children: [] })
  useScene.setState({ nodes: { [wall.id]: wall } as Record<AnyNodeId, AnyNode>, rootNodeIds: [] })
  useViewer.getState().setSelection({ selectedIds: [wall.id] })
  const rows = () => inspectorRows(wallParametrics)
  return {
    rows,
    row: (key: string) => rowOf(rows(), key),
    set: (key: string, value: unknown) => rowOf(rows(), key).set(value),
    get nodes() {
      return useScene.getState().nodes
    },
    get node() {
      return useScene.getState().nodes[wall.id] as WallNode
    },
  }
}

describe('Wall shared inspector', () => {
  test.each([0, 1, 2])(
    'resetting a bound wall on storey %i follows its own level',
    (levelIndex) => {
      const building = BuildingNode.parse({
        id: 'building_reset',
        children: ['level_reset_0', 'level_reset_1', 'level_reset_2'],
      })
      const levels = [3, 3.4, 2.8].map((height, index) =>
        LevelNode.parse({
          id: `level_reset_${index}`,
          parentId: building.id,
          level: index,
          height,
          children: index === levelIndex ? ['wall_reset'] : [],
        }),
      )
      const level = levels[levelIndex]!
      const base = [0, 3, 6.4][levelIndex]!
      let wall = WallNode.parse({
        id: 'wall_reset',
        parentId: level.id,
        start: [0, 0],
        end: [4, 0],
        height: 9.7 - base,
        top: { target: levels[2]!.id, feature: 'top', offset: 0.5, value: 9.7 - base },
      })
      const nodes = Object.fromEntries(
        [building, ...levels, wall].map((node) => [node.id, node]),
      ) as Record<AnyNodeId, AnyNode>
      const reset = wallTopIntent.resetToDefault!(wall, nodes)
      wall = { ...wall, ...reset!.patch }
      nodes[wall.id] = wall
      expect(getWallEffectiveHeightForNodes(wall, nodes, 0)).toBeCloseTo(level.height!, 6)
      expect(wall.top).toBeUndefined()
      expect(wall.height).toBeUndefined()
    },
  )

  test('the end height offset has no static max; only the lower end is floored', () => {
    const f = fixture()
    const height = getWallEffectiveHeightForNodes(f.node, f.nodes, 0)
    expect(f.row('endHeightOffset').field.max).toBeUndefined()
    expect(f.row('endHeightOffset').field.min).toBeCloseTo(-(height - 0.01))
    f.set('endHeightOffset', 2500)
    expect(f.node.endHeightOffset).toBe(2500)
  })

  test('height follows the level until set; terrain infill preserves the top mode', () => {
    const f = fixture()
    const height = getWallEffectiveHeightForNodes(f.node, f.nodes)
    f.set('bottom', 'terrain')
    expect(f.node.fillToTerrain).toBe(true)
    expect(f.node.height).toBeUndefined()
    expect(f.row('height').value).toBe(height)
    expect(f.row('height').field.hint).toBeDefined()
    f.set('height', 3.2)
    expect(f.node.height).toBe(3.2)
    expect(f.row('height').field.hint).toBeUndefined()
    f.set('bottom', 'auto')
    expect(f.node.fillToTerrain).toBeUndefined()
  })
  test('Auto elects the base again, so a wall pinned by an old draft comes back to its floor', () => {
    const f = fixture()
    f.set('bottom', 'terrain')
    useScene.setState({
      nodes: { ...f.nodes, [f.node.id]: { ...f.node, supportOffset: -0.4 } },
    } as never)
    f.set('bottom', 'auto')
    expect(f.node.supportOffset).toBeUndefined()
  })
  test('length preserves start and direction; dimensions carry their bounds', () => {
    const f = fixture()
    f.set('length', 5)
    expect(f.node.start).toEqual([1, 2])
    expect(f.node.end).toEqual([6, 2])
    expect(f.row('thickness').field.min).toBe(0.05)
    f.set('curveOffset', 999)
    expect(Math.abs(f.node.curveOffset ?? 0)).toBeLessThanOrEqual(2.5)
  })
  test('curved length edits scale the arc instead of confusing arc and chord length', () => {
    const f = fixture()
    f.set('curveOffset', 0.5)
    const previous = getWallCurveLength(f.node)
    f.set('length', previous + 0.1)
    expect(getWallCurveLength(f.node)).toBeCloseTo(previous + 0.1, 6)
    expect(f.node.start).toEqual([1, 2])
  })

  test('offers no band controls: bands became paint regions', () => {
    const f = fixture()
    expect(f.rows().filter((r) => r.key.includes('band'))).toEqual([])
  })
  for (const key of ['skirting', 'crown', 'chairRail'] as const)
    test(`${key}: every side/profile and dimension works without losing nested values`, () => {
      const f = fixture()
      f.set(`${key}/enabled`, true)
      const profiles = f.row(`${key}/profile`).field.options as string[]
      expect(profiles).toHaveLength(5)
      for (const profile of profiles) {
        f.set(`${key}/profile`, profile)
        expect(f.row(`${key}/profile`).value).toBe(profile)
      }
      for (const side of ['a', 'b', 'both']) {
        f.set(`${key}/sides`, side)
        expect(f.row(`${key}/sides`).value).toBe(side)
      }
      f.set(`${key}/height`, 0.12)
      f.set(`${key}/proud`, 0.03)
      if (key === 'chairRail') f.set(`${key}/offsetY`, 0.8)
      expect(f.node[key]).toMatchObject({ enabled: true, height: 0.12, proud: 0.03 })
      f.set(`${key}/enabled`, false)
      expect(f.node[key]?.enabled).toBe(false)
      expect(f.node[key]?.height).toBe(0.12)
      expect(f.rows().some((r) => r.key === `${key}/profile`)).toBe(false)
    })
  test('hosted openings suppress curve editing, and the inspector says so', () => {
    const f = fixture()
    expect(f.rows().some((r) => r.key === 'straight')).toBe(false)
    const door = DoorNode.parse({ id: 'door_test', parentId: f.node.id, position: [1.5, 1.05, 0] })
    useScene.setState({
      nodes: { ...f.nodes, [f.node.id]: { ...f.node, children: [door.id] }, [door.id]: door },
    } as never)
    expect(f.rows().some((r) => r.key === 'curveOffset')).toBe(false)
    expect(f.rows().some((r) => r.key === 'straight')).toBe(true)
  })
})
