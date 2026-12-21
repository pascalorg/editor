import { beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import {
  type GeometryContext,
  nodeRegistry,
  registerNode,
  resolveCeilingHeight,
  worldPose,
} from '@pascal-app/core'
import {
  type AnyNode,
  CeilingNode,
  LevelNode,
  MeasurementNode,
  SlabNode,
  UnitNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { registerMeasure } from './measure'
import { resolveNodeWorldPoint } from './node-world-point'

describe('measure', () => {
  let client: Client
  let bridge: SceneBridge

  beforeEach(async () => {
    bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    registerMeasure(server, bridge)
    const [srvT, cliT] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(srvT), client.connect(cliT)])
  })

  test('computes distance between two wall midpoints', async () => {
    const level = Object.values(bridge.getNodes()).find((n) => n.type === 'level')!
    const a = WallNode.parse({ start: [0, 0], end: [2, 0] })
    const b = WallNode.parse({ start: [10, 0], end: [12, 0] })
    bridge.createNode(a, level.id)
    bridge.createNode(b, level.id)

    const result = await client.callTool({
      name: 'measure',
      arguments: { fromId: a.id, toId: b.id },
    })
    const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0]!.text)
    // Midpoint a = (1,0,0); midpoint b = (11,0,0) — distance 10.
    expect(parsed.distanceMeters).toBeCloseTo(10, 5)
    expect(parsed.units).toBe('meters')
  })

  test('computes zone area via shoelace for self-measurement', async () => {
    const level = Object.values(bridge.getNodes()).find((n) => n.type === 'level')!
    // 4x4 square centred at origin — area 16.
    const zone = ZoneNode.parse({
      name: 'Kitchen',
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
    })
    bridge.createNode(zone, level.id)

    const result = await client.callTool({
      name: 'measure',
      arguments: { fromId: zone.id, toId: zone.id },
    })
    const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0]!.text)
    expect(parsed.distanceMeters).toBe(0)
    expect(parsed.areaSqMeters).toBeCloseTo(16, 5)
    expect(parsed.areaUnits).toBe('square_meters')
  })

  test('subtracts slab holes without changing an un-holed slab area', async () => {
    const level = Object.values(bridge.getNodes()).find((n) => n.type === 'level')!
    const polygon: Array<[number, number]> = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ]
    const solid = SlabNode.parse({ polygon })
    const holed = SlabNode.parse({
      polygon,
      holes: [
        [
          [-1, -1],
          [1, -1],
          [1, 1],
          [-1, 1],
        ],
      ],
    })
    bridge.createNode(solid, level.id)
    bridge.createNode(holed, level.id)

    const solidResult = await client.callTool({
      name: 'measure',
      arguments: { fromId: solid.id, toId: solid.id },
    })
    const solidArea = JSON.parse(
      (solidResult.content as Array<{ type: string; text: string }>)[0]!.text,
    ).areaSqMeters
    const holedResult = await client.callTool({
      name: 'measure',
      arguments: { fromId: holed.id, toId: holed.id },
    })
    const holedArea = JSON.parse(
      (holedResult.content as Array<{ type: string; text: string }>)[0]!.text,
    ).areaSqMeters

    expect(solidArea).toBeCloseTo(16, 5)
    expect(holedArea).toBeCloseTo(12, 5)
  })

  // `loadJSON` casts its `nodes` into `setScene` without a schema parse, so a document
  // authored before `holes` existed reaches `measure` with the field genuinely absent —
  // the schema default never runs. Loading such a document is the real path to that
  // state; don't fabricate it by mutating the store dict `getNodes()` hands back.
  test('falls back to the outer polygon when a loaded document carries no holes field', async () => {
    const slabId = 'slab_no_holes'
    bridge.loadJSON({
      nodes: {
        [slabId]: {
          object: 'node',
          id: slabId,
          type: 'slab',
          name: 'Legacy slab',
          parentId: null,
          visible: true,
          metadata: {},
          children: [],
          polygon: [
            [-2, -2],
            [2, -2],
            [2, 2],
            [-2, 2],
          ],
        },
      },
      rootNodeIds: [slabId],
    } as unknown as Parameters<typeof bridge.loadJSON>[0])

    const result = await client.callTool({
      name: 'measure',
      arguments: { fromId: slabId, toId: slabId },
    })
    const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0]!.text)
    expect(parsed.areaSqMeters).toBeCloseTo(16, 5)
  })

  test('measures an empty unit at the root at the site origin', async () => {
    const level = Object.values(bridge.getNodes()).find((n) => n.type === 'level')!
    const wall = WallNode.parse({ start: [10, 0], end: [12, 0] })
    bridge.createNode(wall, level.id)
    const unit = UnitNode.parse({})
    bridge.createNode(unit)
    expect(bridge.getNodes()[unit.id]?.parentId).toBeNull()

    const result = await client.callTool({
      name: 'measure',
      arguments: { fromId: unit.id, toId: wall.id },
    })
    expect(result.isError).toBeFalsy()
    const parsed = JSON.parse((result.content as Array<{ type: string; text: string }>)[0]!.text)
    expect(parsed.fromPoint).toEqual([0, 0, 0])
    expect(parsed.distanceMeters).toBeCloseTo(11, 5)
  })

  test('a feature anchor reads the scene with its `children`-only links filled in', () => {
    const restore = nodeRegistry._snapshot()
    try {
      // The ceiling's centre at its height, as the ceiling definition contributes it.
      registerNode({
        kind: 'ceiling',
        schemaVersion: 1,
        schema: CeilingNode,
        capabilities: {},
        measurement: {
          features: (node: AnyNode, ctx: GeometryContext) => [
            {
              id: 'ceiling:center',
              label: 'Ceiling center',
              snapKind: 'center',
              geometry: {
                kind: 'point',
                point: [2, resolveCeilingHeight(node as CeilingNode, ctx.sceneNodes ?? {}), 2],
              },
            },
          ],
        },
      } as never)
      // A 3 m storey on a base plate raised 1 m; the plate and the height-less ceiling over it
      // are linked to the level only through `children`.
      const square: [number, number][] = [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ]
      const ceiling = CeilingNode.parse({ parentId: null, polygon: square })
      const plate = SlabNode.parse({
        parentId: null,
        polygon: square,
        plateRole: 'base',
        elevation: 1,
        floorHeight: 1,
        thickness: 0.2,
      })
      const level = LevelNode.parse({
        level: 0,
        height: 3,
        parentId: null,
        children: [plate.id, ceiling.id],
      })
      const centre = {
        kind: 'feature',
        reference: { nodeId: ceiling.id, featureId: 'ceiling:center' },
        fallback: [0, 0, 0],
      }
      const anchored = MeasurementNode.parse({
        parentId: level.id,
        measurement: { kind: 'distance', points: [centre, centre] },
      })
      const nodes = Object.fromEntries(
        [level, plate, ceiling, anchored].map((node) => [node.id, node]),
      ) as Record<string, AnyNode>
      const resolved = resolveNodeWorldPoint(anchored.id, nodes)
      expect(resolved?.approximate).toBeUndefined()
      // The ceiling clamps over the raised plate: 3.94 m above the level, not the plate-less 2.99 m.
      expect(resolved!.point[1] - worldPose(level.id, nodes)!.position[1]).toBeCloseTo(3.94, 6)
    } finally {
      restore()
    }
  })

  test('errors on unknown id', async () => {
    const result = await client.callTool({
      name: 'measure',
      arguments: { fromId: 'wall_nope', toId: 'wall_nope2' },
    })
    expect(result.isError).toBe(true)
  })
})
