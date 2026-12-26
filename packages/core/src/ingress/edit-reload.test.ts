import { expect, test } from 'bun:test'
import { settleSceneEdit } from '../document/operation-graph'
import { nodeFixtures } from '../schema/__fixtures__/node-fixtures'
import { parseStoredNode } from './stored-node'

test('every kind keeps accepted edits readable, including out-of-range values and clears', () => {
  const unreadable: string[] = []
  const refused: string[] = []
  for (const [kind, node] of nodeFixtures()) {
    const id = String(node.id)
    const before = { [id]: node }
    const check = (key: string, value: unknown, valid = false) => {
      const candidate = { ...node, [key]: value }
      if (value === undefined) delete candidate[key]
      let edited
      try {
        edited = settleSceneEdit(before, { [id]: candidate }, [id]).nodes[id]
      } catch {
        if (valid) refused.push(kind)
        return
      }
      const saved = JSON.parse(JSON.stringify(edited))
      try {
        if (!parseStoredNode(saved, () => saved)) unreadable.push(kind)
      } catch {
        unreadable.push(`${kind}.${key}=${String(value)}`)
      }
    }
    check('name', 'Updated', true)
    check('visible', 'invalid')
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'number') {
        check(key, -1e6)
        check(key, 1e6)
      }
      if (!['type', 'id', 'object', 'parentId', 'children'].includes(key)) check(key, undefined)
    }
  }
  expect(refused).toEqual([])
  expect(unreadable).toEqual([])
})

test('a unit can acquire a room with a retained id and reload it', () => {
  const room = { ...nodeFixtures().get('zone'), id: 'survey-17' }
  const unit = { ...nodeFixtures().get('unit'), id: 'unit_flat', members: [] }
  const before = { [unit.id]: unit, [room.id]: room }
  const after = { ...before, [unit.id]: { ...unit, members: [room.id] } }
  const edited = settleSceneEdit(before, after, [unit.id]).nodes
  const saved = JSON.parse(JSON.stringify(edited))
  expect(parseStoredNode(saved[unit.id], (id) => saved[id])?.members).toEqual([room.id])
  expect(() => parseStoredNode(saved[unit.id], () => undefined)).toThrow()
  expect(() => parseStoredNode(saved[unit.id], () => ({ ...room, type: 'column' }))).toThrow()
  expect(() => parseStoredNode(saved[unit.id], (id) => saved[id], { retained: false })).toThrow()
})

test("a room's edge is whatever bounds it, by any id", () => {
  const room = { ...nodeFixtures().get('zone'), id: 'zone_room', boundaryWallIds: ['survey-17'] }
  expect(parseStoredNode(room, () => undefined)?.boundaryWallIds).toEqual(['survey-17'])
})
