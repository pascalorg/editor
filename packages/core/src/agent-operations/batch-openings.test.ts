import { expect, test } from 'bun:test'
import { AGENT_TOOL_CONTRACTS, BATCHABLE_TOOLS } from '../agent-tools'
import { LevelNode } from '../schema'
import { AGENT_OPERATIONS, applySceneChanges, BATCHED_OPERATIONS } from './index'

const context = { activeLevelId: 'level_openings' }
function adjacentRooms() {
  const level = LevelNode.parse({ id: context.activeLevelId })
  const nodes = { [level.id]: level }
  const west = AGENT_OPERATIONS.create_room(
    nodes,
    {
      name: 'West',
      polygon: [
        [0, 0],
        [8, 0],
        [8, 8],
        [0, 8],
      ],
    },
    context,
  )
  const first = applySceneChanges(nodes, west.changes)
  const east = AGENT_OPERATIONS.create_room(
    first,
    {
      name: 'East',
      polygon: [
        [8, 0],
        [16, 0],
        [16, 8],
        [8, 8],
      ],
    },
    context,
  )
  const [outside, shared] = west.result.wallIds as string[]
  const [other, , , reused] = east.result.wallIds as string[]
  expect(reused).toBe(shared)
  return { nodes: applySceneChanges(first, east.changes), walls: [outside!, shared!, other!] }
}

test('one batch places twelve native openings on exterior and shared walls', () => {
  const { nodes, walls } = adjacentRooms()
  const calls = walls.flatMap((wallId) => [
    { tool: 'add_door', input: { wallId, t: 0, width: 1, height: 2 } },
    { tool: 'add_window', input: { wallId, t: 0.375, width: 1, height: 1, sillHeight: 0.75 } },
    { tool: 'add_door', input: { wallId, t: 0.625, width: 1, height: 2 } },
    { tool: 'add_window', input: { wallId, t: 1, width: 1, height: 1, sillHeight: 1 } },
  ])
  const { result, changes } = AGENT_OPERATIONS.run_batch(nodes, { calls }, context)
  expect(result).toMatchObject({ applied: 12, refused: 0 })
  expect(changes?.create).toHaveLength(12)
  const after = applySceneChanges(nodes, changes)
  const reports = result.calls as { result: Record<string, unknown> }[]
  for (const [i, { result: opening }] of reports.entries()) {
    const wallId = walls[Math.floor(i / 4)]
    const localX = [0.5, 3, 5, 7.5][i % 4]!
    const y = [1, 1.25, 1, 1.5][i % 4]!
    const door = i % 2 === 0
    expect(opening).toMatchObject({
      wallId,
      localX,
      t: calls[i]!.input.t,
      clamped: i % 4 === 0 || i % 4 === 3,
    })
    if (!door) expect(opening.sillHeight).toBe(y - 0.5)
    expect(after[opening[door ? 'doorId' : 'windowId'] as string]).toMatchObject({
      type: door ? 'door' : 'window',
      parentId: wallId,
      position: [localX, y, 0],
    })
  }
})

test('overlap stops the batch by default or skips only the conflicting opening', () => {
  const {
    nodes,
    walls: [wallId],
  } = adjacentRooms()
  const calls = [
    { tool: 'add_door', input: { wallId, t: 0.25 } },
    { tool: 'add_window', input: { wallId, t: 0.25 } },
    { tool: 'add_window', input: { wallId, t: 0.75 } },
  ]
  const before = structuredClone(nodes)
  for (const onRefusal of [undefined, 'stop'] as const) {
    expect(() => AGENT_OPERATIONS.run_batch(nodes, { calls, onRefusal }, context)).toThrow(
      expect.objectContaining({
        code: 'batch_call_refused',
        details: expect.objectContaining({ index: 1, refusal: 'opening_overlap' }),
      }),
    )
    expect(nodes).toEqual(before)
  }
  const { result, changes } = AGENT_OPERATIONS.run_batch(
    nodes,
    { calls, onRefusal: 'skip' },
    context,
  )
  expect(result).toMatchObject({
    applied: 2,
    refused: 1,
    calls: [
      { status: 'ok' },
      { index: 1, status: 'refused', code: 'opening_overlap' },
      { status: 'ok' },
    ],
  })
  expect(changes?.create?.map(({ node }) => node.type)).toEqual(['door', 'window'])
})

test.each(['add_door', 'add_window'])('%s keeps scripts and rebuilds out of batches', (tool) => {
  const {
    nodes,
    walls: [wallId],
  } = adjacentRooms()
  const calls = [
    { tool, input: { wallId, t: 0.5, code: 'export default () => {}' } },
    { tool, input: { nodeId: 'door_existing' } },
  ]
  const { result, changes } = AGENT_OPERATIONS.run_batch(
    nodes,
    { calls, onRefusal: 'skip' },
    context,
  )
  expect(result).toMatchObject({
    applied: 0,
    refused: 2,
    calls: [
      { status: 'refused', code: 'scripted_opening_not_batchable' },
      { status: 'refused', code: 'scripted_opening_not_batchable' },
    ],
  })
  expect(changes).toBeUndefined()
})

test('every advertised batch tool has an operation and a contract', () => {
  expect(Object.keys(BATCHED_OPERATIONS).sort()).toEqual([...BATCHABLE_TOOLS].sort())
  for (const name of BATCHABLE_TOOLS) {
    expect(typeof BATCHED_OPERATIONS[name]).toBe('function')
    expect(AGENT_TOOL_CONTRACTS.some((contract) => contract.name === name)).toBe(true)
  }
})
