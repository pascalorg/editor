import { describe, expect, test } from 'bun:test'
import { editRecord } from '../../runtime/record-edits'
import type { AnyNode } from '../../schema'
import { BuildingNode, LevelNode, SlabNode, StairNode } from '../../schema'
import { getLevelElevations } from '../../services/storey'
import useScene from '../../store/use-scene'
import { syncAutoStairOpenings } from './stair-opening-sync'

describe('stair opening previews', () => {
  test('a storey of floors at one height asks for a stair opening once, and the stack is read once', () => {
    const building = BuildingNode.parse({
      id: 'building_many',
      children: ['level_low', 'level_up'],
    })
    const low = LevelNode.parse({ id: 'level_low', level: 0, parentId: building.id })
    const up = LevelNode.parse({ id: 'level_up', level: 1, parentId: building.id })
    const stair = StairNode.parse({
      id: 'stair_many',
      parentId: low.id,
      stairType: 'straight',
      fromLevelId: low.id,
      toLevelId: up.id,
      slabOpeningMode: 'destination',
    })
    const slabs = Array.from({ length: 40 }, (_, i) =>
      SlabNode.parse({
        id: `slab_many${i}`,
        parentId: up.id,
        polygon: [
          [i * 5, 0],
          [i * 5 + 4, 0],
          [i * 5 + 4, 4],
          [i * 5, 4],
        ],
      }),
    )
    const all = [building, low, up, stair, ...slabs]
    useScene
      .getState()
      .setScene(Object.fromEntries(all.map((node) => [node.id, node])) as never, [building.id])
    const live = editRecord(useScene.document.retainedView().nodes) as Record<string, AnyNode>
    live[stair.id] = { ...stair, position: [1, 0, 1] }
    live[slabs[0]!.id] = { ...slabs[0]!, elevation: 0.2 }
    expect((live[stair.id] as StairNode).position).toEqual([1, 0, 1])
    let asked = 0
    const updates = syncAutoStairOpenings(live, () => {
      asked++
      return [
        [
          [6, 1],
          [7, 1],
          [7, 2],
          [6, 2],
        ],
      ]
    })
    // Two heights: the raised floor and the thirty-nine others.
    expect(asked).toBe(2)
    expect(updates.map(({ id }) => id as string)).toEqual(['slab_many1'])
    expect(getLevelElevations(live as never)).toBe(getLevelElevations(live as never))
  })
})
