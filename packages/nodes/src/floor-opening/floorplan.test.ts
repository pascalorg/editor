import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  ElevatorNode,
  FloorOpeningNode,
  type FloorplanGeometry,
  type GeometryContext,
  LevelNode,
  nodeRegistry,
  registerNode,
  type SceneApi,
  SlabNode,
  StairNode,
  storeyOutline,
  ZoneNode,
} from '@pascal-app/core'
import { collectSheetGeometry } from '@pascal-app/editor'
import { FloorplanPreview } from '@pascal-app/viewer/ui'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { levelRenderDefinition } from '../level/definition.render'
import { floorOpeningRenderDefinition } from './definition.render'
import { buildFloorOpeningFloorplan } from './floorplan'
import { openingFollowsOwner, ownedOpeningAffectedIds } from './owner-preview'
import { floorOpeningHandles } from './shape'

const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]
const opening = FloorOpeningNode.parse({
  polygon: [
    [0, 0],
    [2, 0],
    [2, 1],
    [0, 1],
  ],
})
const stair = StairNode.parse({ id: 'stair_a' })
const lift = ElevatorNode.parse({ id: 'elevator_a', position: [1, 0, 0], rotation: 0 })
const context = (selected: boolean) =>
  ({
    resolve: (id: string) => [stair, lift].find((node) => node.id === id),
    children: [],
    siblings: [],
    parent: null,
    viewState: { selected },
  }) as unknown as GeometryContext

const kinds = (geometry: FloorplanGeometry | null): string[] =>
  geometry?.kind === 'group' ? geometry.children.flatMap(kinds) : geometry ? [geometry.kind] : []

test('an opening draws as a dashed outline, selected or not: its corners are its handles', () => {
  for (const selected of [false, true])
    expect(kinds(buildFloorOpeningFloorplan(opening, context(selected)))).toEqual(['path'])
})

test('an opening is taken by its corners, its sides and the middles, whoever cut it', () => {
  for (const data of [{}, { source: 'stair', ownerId: 'stair_x' }] as const) {
    const node = FloorOpeningNode.parse({ ...opening, ...data })
    const scene = { nodes: () => ({ [node.id]: node }) } as unknown as SceneApi
    const handles = floorOpeningHandles(node, scene).filter((handle) => handle.kind === 'point')
    expect(handles.filter((handle) => handle.list)).toHaveLength(4)
    expect(handles.filter((handle) => handle.axis)).toHaveLength(4)
    expect(handles.filter((handle) => handle.role === 'add')).toHaveLength(4)
  }
})

test('what stands in an opening is picked through it, and the opening by its edge', () => {
  const owned = FloorOpeningNode.parse({
    ...opening,
    id: 'floor-opening_owned',
    source: 'stair',
    ownerId: 'stair_a',
  })
  const drawn = buildFloorOpeningFloorplan(owned, context(false))
  if (drawn?.kind !== 'group') throw new Error('no plan')
  expect(drawn.children[0]).toMatchObject({ kind: 'path', pointerEvents: 'none' })
  expect(kinds(drawn).filter((kind) => kind === 'hit-line')).toHaveLength(4)
  // One a person drew has nothing in it to pick.
  const plain = buildFloorOpeningFloorplan(opening, context(false))
  expect(plain).toMatchObject({ children: [{ kind: 'path' }] })
  expect(JSON.stringify(plain)).not.toContain('pointerEvents')
})

test('an opening follows its lift while the lift is in hand', () => {
  const owned = FloorOpeningNode.parse({
    id: 'floor-opening_owned',
    source: 'elevator',
    ownerId: lift.id,
    polygon: [
      [0, -1],
      [2, -1],
      [2, 1],
      [0, 1],
    ],
  })
  const nodes = { [lift.id]: lift, [owned.id]: owned, [opening.id]: opening } as Record<
    AnyNodeId,
    AnyNode
  >
  expect(
    ownedOpeningAffectedIds({
      nodeId: lift.id,
      node: lift,
      nodes,
      liveTransforms: new Map(),
      liveOverrides: new Map(),
    }),
  ).toEqual([owned.id])
  const at = (live?: { position: [number, number, number]; rotation: number }) => {
    const seen = openingFollowsOwner({
      nodeId: owned.id,
      nodes,
      liveTransforms: new Map(live ? [[lift.id, live]] : []),
      liveOverrides: new Map(),
    })
    return (seen[owned.id] as FloorOpeningNode).polygon
  }
  expect(at()).toBe(owned.polygon)
  const moved = at({ position: [4, 0, 5], rotation: Math.PI / 2 })
  expect(moved.reduce((sum, [x]) => sum + x, 0) / 4).toBeCloseTo(4)
  expect(moved.reduce((sum, [, z]) => sum + z, 0) / 4).toBeCloseTo(5)
})

test('floor a high room below takes is open to below, drawn as any other opening', () => {
  const square = (x: number, width: number): [number, number][] => [
    [x, 0],
    [x + width, 0],
    [x + width, 4],
    [x, 4],
  ]
  const ground = LevelNode.parse({ id: 'level_0', level: 0, height: 3 })
  const upper = LevelNode.parse({ id: 'level_1', level: 1, height: 3 })
  const room = (id: string, parentId: string, x: number, width: number, value?: number) =>
    ZoneNode.parse({
      id,
      name: id,
      parentId,
      spaceRole: 'room',
      polygon: square(x, width),
      top: value ? { value } : undefined,
    })
  const plan = (top?: number) => {
    const nodes = Object.fromEntries(
      [
        ground,
        upper,
        room('zone_hall', ground.id, 0, 8, top),
        room('zone_bath', upper.id, 0, 3),
        SlabNode.parse({ id: 'slab_1', parentId: upper.id, polygon: square(3, 2) }),
      ].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>
    const { computeFloorplanLevelData, floorplan } = levelRenderDefinition
    const levelData = computeFloorplanLevelData!({ levelId: upper.id, siblings: [upper], nodes })
    return floorplan!(upper, { ...context(false), levelData })
  }
  expect(plan()).toBeNull()
  const drawn = plan(5)
  const symbol = buildFloorOpeningFloorplan(opening, context(false))
  if (drawn?.kind !== 'group' || symbol?.kind !== 'group') throw new Error('no plan')
  const { d, pointerEvents, ...look } = drawn.children[0] as { d: string; pointerEvents: string }
  const { d: _, ...same } = symbol.children[0] as { d: string }
  expect(look).toEqual(same)
  expect(pointerEvents).toBe('none')
  // Only where the storey has rooms or floor: the hall is wider than what stands on it.
  const xs = [...d.matchAll(/[ML] (\S+) /g)].map(([, x]) => Number(x))
  expect([Math.min(...xs), Math.max(...xs)]).toEqual([0, 5])
})

test('a storey shows of an opening what lies on it, and the whole outline in hand', () => {
  const nodes = Object.fromEntries(
    [
      LevelNode.parse({ id: 'level_0', level: 0, children: ['slab_a', 'slab_b'] }),
      SlabNode.parse({ id: 'slab_a', parentId: 'level_0', polygon: rect(-3, 0, 0.5, 1) }),
      SlabNode.parse({ id: 'slab_b', parentId: 'level_0', polygon: rect(1.5, 0, 3, 1) }),
    ].map((node) => [node.id, node]),
  ) as Record<string, AnyNode>
  const levelData = storeyOutline(nodes, 'level_0')
  const owned = FloorOpeningNode.parse({ ...opening, source: 'elevator', ownerId: 'elevator_a' })
  const draw = (selected: boolean) => {
    const drawn = buildFloorOpeningFloorplan(owned, { ...context(selected), levelData })
    if (drawn?.kind !== 'group' || drawn.children[0]?.kind !== 'path') throw new Error('no plan')
    return {
      subpaths: drawn.children[0].d.split('M').length - 1,
      lines: drawn.children.filter((child) => child.kind === 'hit-line'),
    }
  }
  expect(draw(true)).toEqual({ subpaths: 1, lines: [] })
  const { subpaths, lines } = draw(false)
  expect(subpaths).toBe(2)
  expect(lines).toHaveLength(8)
  // Nothing of it is picked in the open air between the two floors.
  for (const line of lines)
    if (line.kind === 'hit-line') expect(Math.abs(line.x1 - 1)).toBeGreaterThan(0.49)
})

test('an opening drawn on a ceiling is on the plan of the storey whose floor it opens', () => {
  const nodes = Object.fromEntries(
    [0, 1].map((level) => [
      `level_${level}`,
      LevelNode.parse({ id: `level_${level}`, parentId: 'building_a', level }),
    ]),
  ) as Record<string, AnyNode>
  nodes.building_a = BuildingNode.parse({ id: 'building_a', children: ['level_0', 'level_1'] })
  const linked = (data: object) => {
    const node = FloorOpeningNode.parse({ ...opening, parentId: 'level_0', ...data })
    return floorOpeningRenderDefinition.floorplanLinkedLevelIds?.(node, nodes)
  }
  expect(linked({ drawnOn: 'ceiling', cutsAdjacent: true })).toEqual(['level_1'])
  expect(linked({ drawnOn: 'ceiling', cutsAdjacent: false })).toEqual([])
  expect(linked({ drawnOn: 'floor', cutsAdjacent: true })).toEqual([])
})

test('the plan above cuts a linked opening to its floor, as the storey has none of its own', () => {
  const restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  registerNode(floorOpeningRenderDefinition)
  try {
    const nodes = Object.fromEntries(
      [
        BuildingNode.parse({ id: 'building_a', children: ['level_0', 'level_1'] }),
        LevelNode.parse({
          id: 'level_0',
          parentId: 'building_a',
          level: 0,
          children: ['floor-opening_a'],
        }),
        LevelNode.parse({ id: 'level_1', parentId: 'building_a', level: 1, children: ['slab_a'] }),
        SlabNode.parse({ id: 'slab_a', parentId: 'level_1', polygon: rect(-3, -1, 1, 2) }),
        FloorOpeningNode.parse({
          ...opening,
          id: 'floor-opening_a',
          parentId: 'level_0',
          drawnOn: 'ceiling',
          cutsAdjacent: true,
        }),
      ].map((node) => [node.id, node]),
    ) as Record<string, AnyNode>
    const drawing = {
      nodes,
      levelId: 'level_1',
      drawingType: 'floor-plan',
      annotationVisibility: { automaticDimensions: false },
    }
    const [entry] = collectSheetGeometry(drawing as never)
    const markup = renderToStaticMarkup(
      createElement(FloorplanPreview, {
        levelId: 'level_1',
        scene: { nodes },
        showCompass: false,
        showLevelSelector: false,
      }),
    )
    const preview = markup.match(/<path[^>]*>/g)!.filter((path) => path.includes('dasharray'))
    for (const drawn of [JSON.stringify(entry), preview.join()]) {
      const xs = [...drawn.matchAll(/[ML] ?(-?[\d.]+)[ ,]/g)].map(([, x]) => Number(x))
      expect([Math.min(...xs), Math.max(...xs)]).toEqual([0, 1])
    }
  } finally {
    restore()
  }
})

test('a sheet of a tall building reads the order of its storeys once, from a plain scene too', () => {
  const restore = nodeRegistry._snapshot()
  registerNode(floorOpeningRenderDefinition)
  try {
    let reads = 0
    const sheet = (storeys: number) => {
      const ids = Array.from({ length: storeys }, (_, level) => `level_${level}`)
      const nodes = Object.fromEntries(
        [
          BuildingNode.parse({ id: 'building_a', children: ids }),
          ...ids.map((id, level) => LevelNode.parse({ id, parentId: 'building_a', level })),
          ...ids.map((id) =>
            FloorOpeningNode.parse({
              ...opening,
              id: `floor-opening_${id}`,
              parentId: id,
              drawnOn: 'ceiling',
              cutsAdjacent: true,
            }),
          ),
        ].map((node) => [node.id, node]),
      ) as Record<string, AnyNode>
      // How often a storey no opening of this sheet is on is asked for its place.
      Object.defineProperty(nodes[ids.at(-1)!], 'level', {
        enumerable: true,
        get: () => {
          reads++
          return storeys - 1
        },
      })
      reads = 0
      const drawn = collectSheetGeometry({
        nodes,
        levelId: 'level_1',
        drawingType: 'floor-plan',
        annotationVisibility: { automaticDimensions: false },
      } as never)
      expect(drawn.map(({ id }) => id)).toContain('floor-opening_level_0')
      return reads
    }
    // Sorting reads a storey a few times more in a taller building, not once per opening.
    expect(sheet(60) - sheet(10)).toBeLessThan(25)
  } finally {
    restore()
  }
})
