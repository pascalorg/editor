import { beforeEach, describe, expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server'
import {
  type CeilingNode,
  DoorNode,
  ItemNode,
  type LevelNode,
  WallNode,
} from '@pascal-app/core/schema'
import { SceneBridge } from '../bridge/scene-bridge'
import { registerSharedTools } from './shared-tools'

describe('MCP mega-structure linked levels and symmetry/array tools', () => {
  let client: Client
  let bridge: SceneBridge

  beforeEach(async () => {
    bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    registerSharedTools(server, bridge)
    const [srvT, cliT] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: 'test-client', version: '0.0.0' })
    await Promise.all([server.connect(srvT), client.connect(cliT)])
  })

  test('duplicate_level(mode: linked) + detach_level_instance roundtrip with undo', async () => {
    const level = bridge.findNodes({ type: 'level' })[0]!
    const wall = WallNode.parse({ start: [0, 0], end: [10, 0] })
    const door = DoorNode.parse({
      wallId: wall.id,
      position: [2, 1.05, 0],
      side: 'front',
      hingesSide: 'left',
    })
    bridge.createNode(wall, level.id)
    bridge.createNode(door, wall.id)
    bridge.clearHistory()
    const before = bridge.exportJSON()

    const linkedRes = await client.callTool({
      name: 'duplicate_level',
      arguments: {
        levelId: level.id,
        mode: 'linked',
        count: 5,
        rotationStepDeg: 10,
        mirrorAxis: 'x',
        mirrorAlternating: true,
        namePrefix: 'Tower',
      },
    })
    expect(linkedRes.isError, JSON.stringify(linkedRes)).toBeFalsy()
    const linked = linkedRes.structuredContent as {
      createdLevelIds: string[]
      prototypeLevelId: string
      mode: string
      count: number
      topElevationM: number
    }
    expect(linked.mode).toBe('linked')
    expect(linked.count).toBe(5)
    expect(linked.createdLevelIds).toHaveLength(5)
    expect(linked.prototypeLevelId).toBe(level.id)
    expect(linked.topElevationM).toBeGreaterThan(10)

    // Detach just floor 1
    const detachRes = await client.callTool({
      name: 'detach_level_instance',
      arguments: { levelId: linked.createdLevelIds[0] },
    })
    expect(detachRes.isError, JSON.stringify(detachRes)).toBeFalsy()
    const detached = bridge.getNode(linked.createdLevelIds[0]!) as LevelNode
    const sibling = bridge.getNode(linked.createdLevelIds[1]!) as LevelNode
    expect(detached.instanceOf).toBeUndefined()
    expect(detached.children.length).toBeGreaterThan(0)
    expect(sibling.instanceOf?.prototype.target).toBe(level.id)

    // Undo detach + undo linked duplication restores exact scene
    expect(bridge.undo(2)).toBe(2)
    expect(bridge.exportJSON()).toEqual(before)
  })

  test('mirror_nodes and array_nodes execute cleanly through MCP', async () => {
    const level = bridge.findNodes({ type: 'level' })[0]!
    const wall = WallNode.parse({ start: [1, 0], end: [5, 0] })
    bridge.createNode(wall, level.id)

    const mirrorRes = await client.callTool({
      name: 'mirror_nodes',
      arguments: { ids: [wall.id], axis: 'x', axisCoord: 0 },
    })
    expect(mirrorRes.isError, JSON.stringify(mirrorRes)).toBeFalsy()
    const mirrored = mirrorRes.structuredContent as {
      copies: Array<{ copyId: string }>
      totalCreated: number
    }
    expect(mirrored.totalCreated).toBe(1)
    const mirroredWall = bridge.getNode(mirrored.copies[0]!.copyId) as WallNode
    expect(mirroredWall.start).toEqual([-1, 0])
    expect(mirroredWall.end).toEqual([-5, 0])

    const arrayRes = await client.callTool({
      name: 'array_nodes',
      arguments: { ids: [wall.id], pattern: 'linear', count: 3, step: [0, 4] },
    })
    expect(arrayRes.isError, JSON.stringify(arrayRes)).toBeFalsy()
    const arrayed = arrayRes.structuredContent as {
      copies: Array<{ copyId: string; stepIndex: number }>
      totalCreated: number
    }
    expect(arrayed.totalCreated).toBe(3)
    const lastWall = bridge.getNode(arrayed.copies[2]!.copyId) as WallNode
    expect(lastWall.start).toEqual([1, 12])
    expect(lastWall.end).toEqual([5, 12])
  })

  test('detach_level_instance with derived ceiling carrying a light orders creates before children through SceneBridge and guards prototype delete', async () => {
    const level = bridge.findNodes({ type: 'level' })[0]!
    const room = [
      WallNode.parse({ start: [0, 0], end: [4, 0], height: 2.7 }),
      WallNode.parse({ start: [4, 0], end: [4, 4], height: 2.7 }),
      WallNode.parse({ start: [4, 4], end: [0, 4], height: 2.7 }),
      WallNode.parse({ start: [0, 4], end: [0, 0], height: 2.7 }),
    ]
    for (const wall of room) bridge.createNode(wall, level.id)
    const ceiling = bridge.findNodes({ type: 'ceiling' }).find((n) => n.parentId === level.id) as
      | CeilingNode
      | undefined
    expect(ceiling).toBeDefined()
    const light = ItemNode.parse({
      position: [2, 2.7, 2],
      asset: {
        id: 'pendant-test',
        name: 'Pendant Light',
        category: 'light',
        src: '/items/pendant.glb',
        thumbnail: '',
        dimensions: [0.4, 0.4, 0.4],
        attachTo: 'ceiling',
      },
    })
    bridge.createNode(light, ceiling!.id)
    // Also ensure zone exists even if reconciliation kept it
    expect(
      bridge.findNodes({ type: 'zone' }).filter((n) => n.parentId === level.id).length,
    ).toBeGreaterThan(0)

    const dupRes = await client.callTool({
      name: 'duplicate_level',
      arguments: { levelId: level.id, mode: 'linked', count: 1 },
    })
    expect(dupRes.isError, JSON.stringify(dupRes)).toBeFalsy()
    const linkedId = (dupRes.structuredContent as { createdLevelIds: string[] }).createdLevelIds[0]!

    // Attempting to delete prototype while linked dependent survives is rejected at bridge boundary.
    expect(() => bridge.applyPatch([{ op: 'delete', id: level.id }])).toThrow(
      /surviving linked level instance/i,
    )

    // Detaching regenerates derived ceiling on linkedId and places cloned light cleanly via topological create ordering.
    const detachRes = await client.callTool({
      name: 'detach_level_instance',
      arguments: { levelId: linkedId },
    })
    expect(detachRes.isError, JSON.stringify(detachRes)).toBeFalsy()
    const detachedCeiling = bridge
      .findNodes({ type: 'ceiling' })
      .find((n) => n.parentId === linkedId) as CeilingNode | undefined
    expect(detachedCeiling).toBeDefined()
    const detachedLight = bridge
      .findNodes({ type: 'item' })
      .find((n) => n.parentId === detachedCeiling!.id)
    expect(detachedLight).toBeDefined()
  })
})
