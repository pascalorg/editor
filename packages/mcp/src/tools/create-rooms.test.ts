import { expect, test } from 'bun:test'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { AnyNode } from '@pascal-app/core/schema'
import { kitchen, living, splitRoomBatch } from '../../../../fixtures/split-room'
import { SceneBridge } from '../bridge/scene-bridge'
import { createPascalMcpServer } from '../server'

// Compare authored and derived geometry in the same frame, independent of minted ids.
function geometry(bridge: SceneBridge) {
  const nodes: Record<string, AnyNode> = bridge.getNodes()
  const shapes: string[] = []
  for (const node of Object.values(nodes)) {
    if (node.parentId) expect(nodes[node.parentId]).toBeDefined()
    const { type } = node
    if (type === 'wall') {
      shapes.push(JSON.stringify([type, node.start, node.end, node.height, node.thickness]))
    } else if (type === 'door' || type === 'window') {
      const wall = nodes[node.parentId!]
      if (wall?.type !== 'wall') throw Error('Missing opening host')
      expect(wall.children).toContain(node.id)
      shapes.push(
        JSON.stringify([
          type,
          wall.start,
          wall.end,
          node.position,
          node.rotation,
          node.width,
          node.height,
        ]),
      )
    } else if (type === 'zone' || type === 'slab' || type === 'ceiling') {
      shapes.push(JSON.stringify([type, node.polygon, node.holes]))
    }
  }
  return shapes.sort()
}

for (const policy of ['stop', 'skip'] as const) {
  test(`create_rooms splits a wall with two openings in one undo step (${policy})`, async () => {
    const bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    const server = createPascalMcpServer({ bridge })
    const [srv, cli] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'split-room', version: '1' })
    await Promise.all([server.connect(srv), client.connect(cli)])
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args })
      expect(response.isError, JSON.stringify(response.content)).toBeFalsy()
      return response.structuredContent as Record<string, unknown>
    }
    try {
      const levelId = Object.values(bridge.getNodes()).find((n) => n.type === 'level')!.id
      const before = bridge.exportJSON()
      const result = await call('create_rooms', { levelId, ...splitRoomBatch(policy) })
      expect(result).toMatchObject({
        count: 2,
        rooms: [
          { doorIds: [expect.any(String)], windowIds: [expect.any(String)] },
          { windowIds: [expect.any(String)] },
        ],
      })
      if (policy === 'skip')
        expect(result.skipped).toMatchObject([{ index: 2, code: 'room_named_by_person' }])
      for (const { wallIds } of result.rooms as { wallIds: string[] }[]) {
        expect(wallIds).toHaveLength(4)
        for (const id of wallIds)
          expect(await call('get_node', { id })).toMatchObject({ node: { id, type: 'wall' } })
      }
      expect(bridge.validateScene().valid).toBe(true)
      const batch = geometry(bridge)
      expect(await call('undo', { steps: 1 })).toMatchObject({ undone: 1 })
      expect(bridge.exportJSON()).toEqual(before)
      for (const room of [living, kitchen]) await call('create_room', { levelId, ...room })
      expect(batch).toEqual(geometry(bridge))
    } finally {
      await client.close()
      await server.close()
    }
  })

  test(`create_rooms keeps exact boundary wallIds when an intervening parallel room sits at z=4.19 (${policy})`, async () => {
    const bridge = new SceneBridge()
    bridge.setScene({}, [])
    bridge.loadDefault()
    const server = createPascalMcpServer({ bridge })
    const [srv, cli] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'split-room-parallel', version: '1' })
    await Promise.all([server.connect(srv), client.connect(cli)])
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args })
      expect(response.isError, JSON.stringify(response.content)).toBeFalsy()
      return response.structuredContent as Record<string, unknown>
    }
    try {
      const levelId = Object.values(bridge.getNodes()).find((n) => n.type === 'level')!.id
      const other = {
        name: 'Other',
        polygon: [
          [3.5, 4.19],
          [6, 4.19],
          [6, 8.19],
          [3.5, 8.19],
        ],
      }
      const rooms =
        policy === 'skip'
          ? [living, other, kitchen, { ...living, name: 'Conflicting Living' }]
          : [living, other, kitchen]
      const result = await call('create_rooms', { levelId, rooms, onRefusal: policy })
      expect(result.count).toBe(3)
      const rLiving = (result.rooms as { wallIds: string[] }[])[0]!
      const wall2 = await call('get_node', { id: rLiving.wallIds[2]! })
      expect(wall2).toMatchObject({ node: { start: [6, 4], end: [3, 4] } })
      expect(bridge.validateScene().valid).toBe(true)
    } finally {
      await client.close()
      await server.close()
    }
  })

  test(`create_rooms resolves exact boundary wall for outdoor terrace before parallel snap in WTE and WET order (${policy})`, async () => {
    const west = {
      name: 'West',
      polygon: [
        [0, 0],
        [2.8, 0],
        [2.8, 4],
        [0, 4],
      ],
    }
    const terrace = {
      name: 'Terrace',
      outdoor: true,
      polygon: [
        [0, 4.19],
        [6, 4.19],
        [6, 7.19],
        [0, 7.19],
      ],
    }
    const east = {
      name: 'East',
      polygon: [
        [3.2, 0],
        [6, 0],
        [6, 4.19],
        [3.2, 4.19],
      ],
    }
    for (const order of ['WTE', 'WET'] as const) {
      const bridge = new SceneBridge()
      bridge.setScene({}, [])
      bridge.loadDefault()
      const server = createPascalMcpServer({ bridge })
      const [srv, cli] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: `split-room-order-${order}`, version: '1' })
      await Promise.all([server.connect(srv), client.connect(cli)])
      try {
        const levelId = Object.values(bridge.getNodes()).find((n) => n.type === 'level')!.id
        const baseRooms = order === 'WTE' ? [west, terrace, east] : [west, east, terrace]
        const rooms =
          policy === 'skip' ? [...baseRooms, { ...west, name: 'Conflicting West' }] : baseRooms
        const response = await client.callTool({
          name: 'create_rooms',
          arguments: { levelId, rooms, onRefusal: policy },
        })
        expect(response.isError, JSON.stringify(response.content)).toBeFalsy()
        const result = response.structuredContent as {
          count: number
          rooms: { wallIds: string[] }[]
        }
        expect(result.count).toBe(3)
        const terraceIdx = order === 'WTE' ? 1 : 2
        const edge0Id = result.rooms[terraceIdx]!.wallIds[0]!
        const nodeRes = await client.callTool({ name: 'get_node', arguments: { id: edge0Id } })
        expect(nodeRes.isError).toBeFalsy()
        expect(nodeRes.structuredContent).toMatchObject({
          node: { id: edge0Id, start: [6, 4.19], end: [3.2, 4.19] },
        })
        expect(bridge.validateScene().valid).toBe(true)
        const before = bridge.exportJSON()
        expect(before).toBeDefined()
        await client.callTool({ name: 'undo', arguments: { steps: 1 } })
      } finally {
        await client.close()
        await server.close()
      }
    }
  })
}
