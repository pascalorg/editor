import { describe, expect, test } from 'bun:test'
import type { AnyNode } from '../../schema'
import { BuildingNode, LevelNode, SlabNode, StairNode, StairSegmentNode } from '../../schema'
import { getLevelElevations } from '../../services/storey'
import useScene from '../../store/use-scene'
import {
  getNodesWithLiveStairOpeningInputs,
  hasLiveStairOpeningInputs,
} from './stair-opening-preview'
import { syncAutoStairOpenings } from './stair-opening-sync'

describe('stair opening previews', () => {
  test('computes auto openings from live stair transforms', () => {
    const building = BuildingNode.parse({ name: 'Building' })
    const ground = LevelNode.parse({ name: 'Ground', level: 0, parentId: building.id })
    const upper = LevelNode.parse({ name: 'Upper', level: 1, parentId: building.id })
    const slab = SlabNode.parse({
      name: 'Upper Slab',
      parentId: upper.id,
      polygon: [
        [0, 0],
        [5, 0],
        [5, 4],
        [0, 4],
      ],
    })
    const segment = StairSegmentNode.parse({
      parentId: 'stair_live',
      width: 1,
      length: 3,
      height: 2.5,
      stepCount: 12,
    })
    const stair = StairNode.parse({
      id: 'stair_live',
      name: 'Live Stair',
      parentId: ground.id,
      position: [1, 0, 0.2],
      stairType: 'straight',
      fromLevelId: ground.id,
      toLevelId: upper.id,
      slabOpeningMode: 'destination',
      children: [segment.id],
    })
    const nodes = Object.fromEntries(
      [building, ground, upper, slab, stair, { ...segment, parentId: stair.id }].map((node) => [
        node.id,
        node,
      ]),
    ) as Record<string, AnyNode>
    const liveTransforms = new Map([
      [stair.id, { position: [3, 0, 0.2] as [number, number, number], rotation: 0 }],
    ])
    const liveOverrides = new Map<string, Record<string, unknown>>()

    expect(hasLiveStairOpeningInputs(nodes, liveTransforms, liveOverrides, new Set())).toBe(true)

    const previewNodes = getNodesWithLiveStairOpeningInputs(
      nodes,
      liveTransforms,
      liveOverrides,
      new Set(),
    )
    const updates = syncAutoStairOpenings(previewNodes)
    const hole = updates.find((update) => update.id === slab.id)?.data.holes?.[0]

    expect(hole).toBeDefined()
    expect(Math.max(...hole!.map(([x]) => x))).toBeGreaterThan(3.4)
  })

  test('ignores its own live surface overrides as preview inputs', () => {
    const slab = SlabNode.parse({
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })
    const nodes = { [slab.id]: slab } as Record<string, AnyNode>
    const liveOverrides = new Map<string, Record<string, unknown>>([
      [
        slab.id,
        {
          holes: [
            [
              [1, 1],
              [2, 1],
              [2, 2],
              [1, 2],
            ],
          ],
        },
      ],
    ])

    expect(hasLiveStairOpeningInputs(nodes, new Map(), liveOverrides, new Set([slab.id]))).toBe(
      false,
    )
  })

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
    const live = getNodesWithLiveStairOpeningInputs(
      useScene.document.retainedView().nodes,
      new Map([[stair.id, { position: [1, 0, 1] as [number, number, number], rotation: 0 }]]),
      new Map([[slabs[0]!.id, { elevation: 0.2 }]]),
      new Set(),
    )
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
