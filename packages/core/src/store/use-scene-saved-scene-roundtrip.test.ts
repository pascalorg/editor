import { afterEach, describe, expect, test } from 'bun:test'
import { initSpaceDetectionSync } from '../lib/space-detection'
import { BuildingNode, type CeilingNode, LevelNode, SiteNode, WallNode } from '../schema'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { initializeWallLayout } from '../systems/wall/wall-authoring'
import { reconcileStructureOnLoad } from '../utils/reconcile-structure-on-load'
import saved from './__fixtures__/saved-lifted-floor-scene.json'
import useScene from './use-scene'

afterEach(() => {
  useScene.getState().unloadScene()
  useScene.temporal.getState().clear()
})

// A storey saved by the current editor: walls with an explicit height that equals the
// storey-plane follow height on a lifted base plate, and ceilings that stop at the wall
// faces that height gives.
test('a saved scene loads unchanged: load then serialise is the identity', () => {
  const nodes = structuredClone(saved.nodes) as unknown as Record<AnyNodeId, AnyNode>
  useScene.getState().setScene(nodes, saved.rootNodeIds as AnyNodeId[])

  const reloaded = JSON.parse(JSON.stringify(useScene.getState().nodes))
  const expected = Object.fromEntries(
    Object.entries(saved.nodes).map(([id, node]) => [
      id,
      node.type === 'slab'
        ? {
            ...node,
            children: [],
            params: {},
            containedIn: node.parentId,
            shapeSource: { kind: 'native', recipeId: 'slab' },
          }
        : node,
    ]),
  )
  initializeWallLayout(Object.values(expected))
  for (const wall of Object.values(expected))
    if (wall.type === 'wall')
      Object.assign(wall, {
        isExternal: wall.frontSide === 'exterior' || wall.backSide === 'exterior',
      })
  expect(reloaded).toEqual(expected)
  useScene.getState().setScene(reloaded, saved.rootNodeIds as AnyNodeId[])
  expect(JSON.parse(JSON.stringify(useScene.getState().nodes))).toEqual(expected)
})

/** The ceilings and rooms there are, and where. */
const drawn = () =>
  Object.values(useScene.getState().nodes)
    .filter((node) => node.type === 'ceiling' || node.type === 'zone')
    .map((node) => `${node.parentId} ${node.type} ${JSON.stringify(node.polygon)}`)
    .sort()
const ceilings = (level: string) =>
  Object.values(useScene.getState().nodes).filter(
    (node): node is CeilingNode => node.type === 'ceiling' && node.parentId === level,
  )

describe('walls whose top is tied to a storey', () => {
  const storey = { level_ground: 2.5, level_upper: 3 }
  const link = (offset: number) => ({ target: 'level_ground', feature: 'elevation', offset })
  /** What is stored of the scene: where a tied wall ends is worked out again. */
  const store = () =>
    Object.fromEntries(
      Object.values(structuredClone(useScene.getState().nodes)).map((node) => {
        if (node.type !== 'wall' || !node.top) return [node.id, node]
        const { height: _height, ...wall } = node
        const { value: _value, ...top } = node.top
        return [node.id, { ...wall, top }]
      }),
    ) as Record<AnyNodeId, AnyNode>
  const open = (nodes: Record<AnyNodeId, AnyNode>) =>
    useScene.getState().setScene(nodes, ['site_a' as AnyNodeId])

  /** Two rooms on the ground whose walls all end `top` above it. */
  const house = (top: number) => {
    const walls = (
      [
        [0, 0, 8, 0],
        [8, 0, 8, 4],
        [8, 4, 0, 4],
        [0, 4, 0, 0],
        [4, 0, 4, 4],
      ] as const
    ).map(([x1, z1, x2, z2], i) =>
      WallNode.parse({
        id: `wall_${i}`,
        parentId: 'level_ground',
        start: [x1, z1],
        end: [x2, z2],
        thickness: 0.1,
        top: link(top),
      }),
    )
    const levels = Object.entries(storey).map(([id, height], level) =>
      LevelNode.parse({ id, level, height, parentId: 'building_a' }),
    )
    open(
      Object.fromEntries(
        [
          SiteNode.parse({ id: 'site_a', children: ['building_a'] }),
          BuildingNode.parse({
            id: 'building_a',
            parentId: 'site_a',
            children: Object.keys(storey) as never,
          }),
          ...levels,
        ].map((node) => [node.id, node]),
      ),
    )
    const stop = initSpaceDetectionSync(useScene, {
      getState: () => ({ setSpaces() {}, spaces: {} }),
    } as never)
    useScene.getState().applyNodeChanges({
      create: walls.map((node) => ({ node, parentId: 'level_ground' as AnyNodeId })),
    })
    return stop
  }
  const left = (level: string) =>
    ceilings(level).map(({ polygon }) => Math.min(...polygon.map(([x]) => x)))

  for (const [top, ground, upper, why] of [
    [5.5, [0.05, 4.05], [0.05, 4.05], 'through both storeys'],
    [4, [0.05, 4.05], [0, 4], 'into the upper storey'],
    [2.5, [0.05, 4.05], [], 'at the ceiling'],
    [1.2, [0, 4], [], 'below the ceiling'],
  ] as const)
    test(`${why}: the same rooms and ceilings before and after the scene is opened`, () => {
      const stop = house(top)
      try {
        expect(left('level_ground').sort()).toEqual([...ground])
        expect(left('level_upper').sort()).toEqual([...upper])
        const before = drawn()
        open(store())
        expect(drawn()).toEqual(before)
        open(store())
        expect(drawn()).toEqual(before)
      } finally {
        stop()
      }
    })

  test('a ceiling follows walls that are tied higher or lower', () => {
    const stop = house(5.5)
    try {
      for (const [top, ground] of [
        [1.2, [0, 4]],
        [2.5, [0.05, 4.05]],
      ] as const) {
        useScene.getState().applyNodeChanges({
          update: [0, 1, 2, 3, 4].map((i) => ({
            id: `wall_${i}` as AnyNodeId,
            data: { top: link(top) },
          })),
        })
        expect(left('level_ground').sort()).toEqual([...ground])
        const before = drawn()
        open(store())
        expect(drawn()).toEqual(before)
      }
    } finally {
      stop()
    }
  })

  test('opening a scene leaves its stored walls as they are', () => {
    const stop = house(5.5)
    try {
      const stored = store()
      const { nodes, changed } = reconcileStructureOnLoad(stored)
      expect(changed).toBe(false)
      expect(nodes).toBe(stored as typeof nodes)
    } finally {
      stop()
    }
  })
})
