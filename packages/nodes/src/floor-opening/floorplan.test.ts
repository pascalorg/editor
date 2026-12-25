import { expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  ElevatorNode,
  FloorOpeningNode,
  type FloorplanGeometry,
  type GeometryContext,
  type SceneApi,
} from '@pascal-app/core'
import { buildFloorOpeningFloorplan } from './floorplan'
import { openingFollowsOwner, ownedOpeningAffectedIds } from './owner-preview'
import { floorOpeningHandles } from './shape'

const opening = FloorOpeningNode.parse({
  polygon: [
    [0, 0],
    [2, 0],
    [2, 1],
    [0, 1],
  ],
})
const context = (selected: boolean) =>
  ({
    resolve: () => undefined,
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
  const lift = ElevatorNode.parse({ id: 'elevator_a', position: [1, 0, 0], rotation: 0 })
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
