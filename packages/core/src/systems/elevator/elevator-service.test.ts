import { describe, expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, ElevatorNode, LevelNode } from '../../schema'
import { getLevelElevations } from '../../services/storey'
import useScene from '../../store/use-scene'
import { resolveElevatorLevels, resolveElevatorServiceLevelIds } from './elevator-service'

describe('resolveElevatorLevels', () => {
  test('matches offset-aware stacked level positions', () => {
    const levels = [
      LevelNode.parse({ id: 'level_0', parentId: 'building_1', level: 0, height: 2.5 }),
      LevelNode.parse({
        id: 'level_1',
        parentId: 'building_1',
        level: 1,
        baseElevation: 0.4,
        height: 3,
      }),
      LevelNode.parse({
        id: 'level_2',
        parentId: 'building_1',
        level: 2,
        baseElevation: -0.2,
        height: 2.5,
      }),
    ]
    const elevator = ElevatorNode.parse({
      id: 'elevator_1',
      parentId: 'building_1',
      fromLevelId: 'level_0',
      toLevelId: 'level_2',
    })
    const building = BuildingNode.parse({
      id: 'building_1',
      children: [...levels.map((level) => level.id), elevator.id],
    })
    const nodes = Object.fromEntries(
      [building, ...levels, elevator].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>

    const stacked = getLevelElevations(nodes)
    const resolved = resolveElevatorLevels(elevator, nodes)

    expect(resolved.entries.map((entry) => entry.baseY)).toEqual(
      levels.map((level) => stacked.get(level.id)?.baseY),
    )
    expect(resolved.shaftBaseY).toBe(stacked.get('level_0')?.baseY)
    expect(resolved.shaftTopY).toBeCloseTo(8.35)
  })

  // A negative offset large enough to sink the top level's ceiling below the
  // one beneath it must not drag the shaft top down with it — the cab travels
  // to the highest served ceiling, so a lower shaft top would clip it.
  test('a sunken top level does not pull the shaft top below the level beneath it', () => {
    const levels = [
      LevelNode.parse({ id: 'level_0', parentId: 'building_1', level: 0, height: 3 }),
      LevelNode.parse({
        id: 'level_1',
        parentId: 'building_1',
        level: 1,
        baseElevation: -2.5,
        height: 2,
      }),
    ]
    const elevator = ElevatorNode.parse({
      id: 'elevator_1',
      parentId: 'building_1',
      fromLevelId: 'level_0',
      toLevelId: 'level_1',
    })
    const building = BuildingNode.parse({
      id: 'building_1',
      children: [...levels.map((level) => level.id), elevator.id],
    })
    const nodes = Object.fromEntries(
      [building, ...levels, elevator].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>

    // The upper landing is at 0.5; its 2.35 m cab needs a further 0.3 m of headroom.
    expect(resolveElevatorLevels(elevator, nodes).shaftTopY).toBeCloseTo(3.15)
  })
})

test('the shaft cap clears a tall cab at every landing, including a thick shaft shell', () => {
  const building = BuildingNode.parse({})
  const levels = [0, 1].map((level) =>
    LevelNode.parse({ parentId: building.id, level, height: 2.5 }),
  )
  const elevator = ElevatorNode.parse({
    parentId: building.id,
    fromLevelId: levels[0]!.id,
    toLevelId: levels[1]!.id,
    cabHeight: 4,
    shaftWallThickness: 0.8,
  })
  building.children = [...levels.map((level) => level.id), elevator.id]
  const nodes = Object.fromEntries([building, ...levels, elevator].map((node) => [node.id, node]))
  const resolved = resolveElevatorLevels(elevator, nodes)
  for (const entry of resolved.entries) {
    expect(resolved.shaftTopY - elevator.shaftWallThickness).toBeGreaterThan(
      entry.baseY + elevator.cabHeight,
    )
  }
})

test('a lift left open at the top goes up to the storey added over it, a chosen range stays', () => {
  const scene = useScene.getState()
  try {
    const building = BuildingNode.parse({ id: 'building_open' })
    const ground = LevelNode.parse({ id: 'level_open_0', parentId: building.id, level: 0 })
    const lifts = [null, ground.id].map((toLevelId, index) =>
      ElevatorNode.parse({
        id: `elevator_open_${index}`,
        parentId: building.id,
        fromLevelId: ground.id,
        toLevelId,
      }),
    )
    useScene.setState({
      nodes: Object.fromEntries(
        [{ ...building, children: [ground.id] }, ground].map((node) => [node.id, node]),
      ),
      rootNodeIds: [building.id],
      readOnly: false,
    })
    for (const lift of lifts) useScene.getState().createNode(lift, building.id)
    const served = () =>
      lifts.map(({ id }) => {
        const { nodes } = useScene.getState()
        const lift = nodes[id] as ElevatorNode
        return [resolveElevatorServiceLevelIds(lift, nodes), lift.top?.target]
      })
    expect(served()).toEqual([
      [[ground.id], ground.id],
      [[ground.id], ground.id],
    ])
    const upper = LevelNode.parse({ id: 'level_open_1', level: 1 })
    useScene.getState().createNode(upper, building.id)
    expect(served()).toEqual([
      [[ground.id, upper.id], upper.id],
      [[ground.id], ground.id],
    ])
    const top = LevelNode.parse({ id: 'level_open_2', level: 2 })
    useScene.getState().createNode(top, building.id)
    expect(served()).toEqual([
      [[ground.id, upper.id, top.id], top.id],
      [[ground.id], ground.id],
    ])
  } finally {
    useScene.setState(scene)
  }
})
