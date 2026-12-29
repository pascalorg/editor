import { describe, expect, test } from 'bun:test'
import { BuildingNode, ColumnNode, LevelNode, RoofNode, RoofSegmentNode, WallNode } from '../schema'
import { isRoofLevel } from '../services/roof-level'
import { AGENT_OPERATIONS, applySceneChanges } from './index'

function twoStoreyHouse() {
  const ground = LevelNode.parse({
    id: 'level_g',
    parentId: 'building_1',
    level: 0,
    height: 3,
    name: 'Ground floor',
  })
  const upper = LevelNode.parse({
    id: 'level_1',
    parentId: 'building_1',
    level: 1,
    height: 3,
    name: 'Floor 1',
  })
  const roof = LevelNode.parse({
    id: 'level_r',
    parentId: 'building_1',
    level: 2,
    name: 'Roof',
    metadata: { role: 'roof' },
  })
  const wall = WallNode.parse({
    id: 'wall_1',
    parentId: ground.id,
    start: [0, 0],
    end: [4, 0],
    height: 2.7,
  })
  const building = BuildingNode.parse({
    id: 'building_1',
    children: [ground.id, upper.id, roof.id],
  })
  return {
    [building.id]: building,
    [ground.id]: { ...ground, children: [wall.id] },
    [upper.id]: upper,
    [roof.id]: roof,
    [wall.id]: wall,
  }
}

describe('headless core operations for update_node, add_shelf, remove_level, reorder_level', () => {
  test('add_shelf places a shelf with style defaults and refuses roof levels', () => {
    const nodes = twoStoreyHouse()
    const outcome = AGENT_OPERATIONS.add_shelf(
      nodes as never,
      { x: 2, z: 2, rotation: 90, style: 'cubby' },
      { activeLevelId: 'level_g' },
    )
    expect(outcome.result).toMatchObject({ ok: true })
    const shelf = outcome.changes?.create?.[0]?.node as {
      type: string
      style: string
      rows: number
      columns: number
    }
    expect(shelf.type).toBe('shelf')
    expect(shelf.style).toBe('cubby')
    expect(shelf.rows).toBe(3)
    expect(shelf.columns).toBe(2)

    expect(() =>
      AGENT_OPERATIONS.add_shelf(
        nodes as never,
        { x: 2, z: 2, level: 'level_r' },
        { activeLevelId: 'level_g' },
      ),
    ).toThrow(/roof/i)
  })

  test('update_node updates wall, refuses unknown fields, and seats roof onto roof level', () => {
    const rect: [number, number][] = [
      [0, 0],
      [6, 0],
      [6, 5],
      [0, 5],
    ]
    const walls = rect.map((start, i) =>
      WallNode.parse({
        id: `wall_${i}`,
        parentId: 'level_g',
        start,
        end: rect[(i + 1) % 4],
        height: 2.7,
      }),
    )
    const roof = RoofNode.parse({
      id: 'roof_main',
      parentId: 'level_g',
      position: [3, 0, 2.5],
      children: ['rseg_main'],
    })
    const segment = RoofSegmentNode.parse({
      id: 'rseg_main',
      parentId: 'roof_main',
      width: 6,
      depth: 5,
      wallHeight: 0,
      roofType: 'gable',
    })
    const ground = LevelNode.parse({
      id: 'level_g',
      parentId: 'building_h',
      level: 0,
      height: 3,
      children: [...walls.map((w) => w.id), roof.id],
    })
    const building = BuildingNode.parse({ id: 'building_h', children: [ground.id] })
    const nodes = Object.fromEntries(
      [building, ground, ...walls, roof, segment].map((n) => [n.id, n]),
    )

    const wallRes = AGENT_OPERATIONS.update_node(
      nodes as never,
      { id: 'wall_0', data: { name: 'North' } },
      { activeLevelId: 'level_g' },
    )
    expect(wallRes.result).toMatchObject({ ok: true })
    expect(applySceneChanges(nodes as never, wallRes.changes).wall_0).toMatchObject({
      name: 'North',
    })

    const pier = ColumnNode.parse({ id: 'column_pier', parentId: 'level_g', position: [1, 0, 1] })
    const withPier = { ...nodes, [pier.id]: pier }
    expect(() =>
      AGENT_OPERATIONS.update_node(
        withPier as never,
        { id: 'column_pier', data: { material: { color: '#8a8a8a' } } },
        { activeLevelId: 'level_g' },
      ),
    ).toThrow(/material\.color/i)

    const seated = AGENT_OPERATIONS.update_node(
      nodes as never,
      { id: 'roof_main', data: { position: [3, 2.7, 2.5] } },
      { activeLevelId: 'level_g' },
    )
    const after = applySceneChanges(nodes as never, seated.changes)
    const roofLevels = Object.values(after).filter((n) => isRoofLevel(n))
    expect(roofLevels).toHaveLength(1)
    expect(after.roof_main?.parentId).toBe(roofLevels[0]?.id)

    const batched = AGENT_OPERATIONS.run_batch(
      nodes as never,
      {
        calls: [{ tool: 'update_node', input: { id: 'wall_0', data: { name: 'Batched North' } } }],
      },
      { activeLevelId: 'level_g' },
    )
    expect(batched.result).toMatchObject({ status: 'applied', applied: 1, refused: 0 })
    expect(applySceneChanges(nodes as never, batched.changes).wall_0).toMatchObject({
      name: 'Batched North',
    })

    const withCurtain = applySceneChanges(
      nodes as never,
      AGENT_OPERATIONS.update_node(
        nodes as never,
        {
          id: 'wall_0',
          data: {
            wallType: 'curtain',
            curtainWall: { mullionWidth: 0.08, frameColor: '#141414', glassColor: '#87ceeb' },
          },
        },
        { activeLevelId: 'level_g' },
      ).changes,
    )
    const partialCurtain = AGENT_OPERATIONS.update_node(
      withCurtain as never,
      { id: 'wall_0', data: { curtainWall: { glassColor: '#142232', glassOpacity: 0.7 } } },
      { activeLevelId: 'level_g' },
    )
    expect(applySceneChanges(withCurtain as never, partialCurtain.changes).wall_0).toMatchObject({
      curtainWall: {
        mullionWidth: 0.08,
        frameColor: '#141414',
        glassColor: '#142232',
        glassOpacity: 0.7,
      },
    })
  })

  test('remove_level deletes a level and refuses the last remaining level', () => {
    const nodes = twoStoreyHouse()
    const outcome = AGENT_OPERATIONS.remove_level(
      nodes as never,
      { levelId: 'level_1' },
      { activeLevelId: 'level_1' },
    )
    expect(outcome.result).toMatchObject({
      ok: true,
      removedLevelId: 'level_1',
      newActiveLevelId: 'level_g',
    })
    const after = applySceneChanges(nodes as never, outcome.changes)
    expect(after.level_1).toBeUndefined()

    const single = LevelNode.parse({ id: 'level_only', parentId: 'building_only', level: 0 })
    const onlyB = BuildingNode.parse({ id: 'building_only', children: [single.id] })
    expect(() =>
      AGENT_OPERATIONS.remove_level(
        { [onlyB.id]: onlyB, [single.id]: single } as never,
        { levelId: single.id },
        { activeLevelId: single.id },
      ),
    ).toThrow()
  })

  test('reorder_level shifts levels and enforces roof level on top', () => {
    const nodes = twoStoreyHouse()
    expect(() =>
      AGENT_OPERATIONS.reorder_level(
        nodes as never,
        { levelId: 'level_r', newFloorIndex: 1 },
        { activeLevelId: 'level_g' },
      ),
    ).toThrow()

    const outcome = AGENT_OPERATIONS.reorder_level(
      nodes as never,
      { levelId: 'level_1', newFloorIndex: 0 },
      { activeLevelId: 'level_g' },
    )
    expect(outcome.result).toMatchObject({ ok: true, levelId: 'level_1', newFloorIndex: 0 })
    const after = applySceneChanges(nodes as never, outcome.changes)
    expect((after.level_1 as LevelNode).level).toBe(0)
    expect((after.level_g as LevelNode).level).toBe(1)
    expect((after.level_r as LevelNode).level).toBe(3)
  })
})
