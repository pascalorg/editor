import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  DoorNode,
  DormerNode,
  indexEntry,
  LevelNode,
  loadPlugin,
  nodeRegistry,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  StairNode,
  StairSegmentNode,
  WindowNode,
} from '@pascal-app/core'
import { frame } from '@pascal-app/core/procedural-items'
import { z } from 'zod'
import { exportSceneToIfc, type IfcMeshPart } from '../src/export'

const restore = nodeRegistry._snapshot()
afterEach(() => restore())

/** One triangle, as a renderer hands it over: world space, y up. */
const face = (x: number): IfcMeshPart => ({
  positions: new Float32Array([x, 0, 0, x + 1, 0, 0, x, 2, 0]),
  indices: new Uint32Array([0, 1, 2]),
})

test("a plugin's kind has the class it says, and a door fills the opening in it", async () => {
  const building = BuildingNode.parse({ id: 'building_a', children: ['level_a'] })
  const level = LevelNode.parse({ id: 'level_a', parentId: building.id })
  const screen = { id: 'x:screen_a', type: 'x:screen', parentId: level.id, visible: true }
  const door = DoorNode.parse({ id: 'door_a', parentId: screen.id, position: [1, 1, 0] })
  const nodes = Object.fromEntries(
    [building, level, screen, door].map((node) => [node.id, node]),
  ) as unknown as Record<string, AnyNode>
  const meshes = new Map([
    [screen.id, [face(0)]],
    [door.id, [face(1)]],
  ])
  const count = (ifc: string, entity: string) => ifc.split(`=${entity}(`).length - 1

  expect(count(exportSceneToIfc({ nodes, meshes }), 'IFCBUILDINGELEMENTPROXY')).toBe(1)

  await loadPlugin({
    id: 'x:plugin',
    apiVersion: 1,
    kinds: {
      'x:screen': {
        bimClass: 'wall',
        surfaceHost: {
          features: () => ['a'],
          evaluate: () => frame([0, 0, 0], [0, 0, 0]),
          opening: { features: () => ['a'], distance: () => 0 },
        },
      },
    },
  })
  const ifc = exportSceneToIfc({ nodes, meshes })
  for (const entity of ['IFCWALL', 'IFCDOOR', 'IFCRELVOIDSELEMENT', 'IFCRELFILLSELEMENT'])
    expect([entity, count(ifc, entity)]).toEqual([entity, 1])
})

test("a door stands in its host's own frame where no renderer gave its mesh", () => {
  registerNode({
    kind: 'x:screen',
    schemaVersion: 1,
    schema: z.object({}),
    frame: () => frame([5, 0, 0], [0, 0, 0]),
    capabilities: {},
  } as never)
  const level = LevelNode.parse({ id: 'level_a' })
  const screen = { id: 'x:screen_a', type: 'x:screen', parentId: level.id, visible: true }
  const door = DoorNode.parse({ id: 'door_a', parentId: screen.id, position: [1, 1, 0] })
  const ifc = exportSceneToIfc({
    nodes: { [level.id]: level, [screen.id]: screen, [door.id]: door } as never,
    buildGeometry: (node) =>
      (node.id === door.id
        ? {
            materialSlots: [{ slotId: 'body' }],
            parts: [{ ...face(0), partId: 'leaf', materialSlot: 'body' }],
          }
        : undefined) as never,
  })
  expect(ifc).toContain('IFCCARTESIANPOINT((6.5,')
})

const files = (elements: { id: string }[]) => {
  const building = BuildingNode.parse({ id: 'building_a', children: ['level_a'] })
  const level = LevelNode.parse({ id: 'level_a', parentId: building.id })
  const nodes = Object.fromEntries(
    [building, level, ...elements].map((node) => [node.id, node]),
  ) as unknown as Record<string, AnyNode>
  const meshes = new Map(elements.map(({ id }, i) => [id, [face(i)]]))
  return { nodes, ifc: exportSceneToIfc({ nodes, meshes }) }
}

test("a dormer's window is no second opening", () => {
  const roof = RoofNode.parse({ id: 'roof_a', parentId: 'level_a', children: ['rseg_a'] })
  const segment = RoofSegmentNode.parse({ id: 'rseg_a', parentId: roof.id })
  const dormer = DormerNode.parse({ id: 'dormer_a', parentId: segment.id })
  const window = WindowNode.parse({ id: 'window_a', parentId: dormer.id })
  const { ifc } = files([roof, segment, dormer, window])
  for (const entity of ['IFCOPENINGELEMENT', 'IFCRELVOIDSELEMENT', 'IFCRELFILLSELEMENT'])
    expect([entity, ifc.split(`=${entity}(`).length - 1]).toEqual([entity, 1])
})

test("a stair's landing is a slab in the file and in the index", () => {
  const stair = StairNode.parse({ id: 'stair_a', parentId: 'level_a', children: ['sseg_a'] })
  const landing = StairSegmentNode.parse({
    ...{ id: 'sseg_a', parentId: stair.id, segmentType: 'landing', height: 0, stepCount: 1 },
  })
  const { nodes, ifc } = files([stair, landing])
  expect(ifc).toMatch(/=IFCSLAB\(.*\.LANDING\./)
  expect(indexEntry(nodes[landing.id]!, nodes).ifcClass).toBe('IfcSlab')
})
