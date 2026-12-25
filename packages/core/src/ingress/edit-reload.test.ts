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

test('a room can acquire a boundary from a wall with a retained id and reload it', () => {
  const wall = { ...nodeFixtures().get('wall'), id: 'survey-17' }
  const room = { ...nodeFixtures().get('zone'), id: 'zone_room', boundaryWallIds: [] }
  const before = { [wall.id]: wall, [room.id]: room }
  const after = { ...before, [room.id]: { ...room, boundaryWallIds: [wall.id] } }
  const edited = settleSceneEdit(before, after, [room.id]).nodes
  const saved = JSON.parse(JSON.stringify(edited))
  expect(parseStoredNode(saved[room.id], (id) => saved[id])?.boundaryWallIds).toEqual([wall.id])
  expect(() => parseStoredNode(saved[room.id], () => undefined)).toThrow()
  expect(() => parseStoredNode(saved[room.id], () => ({ ...wall, type: 'column' }))).toThrow()
  expect(() => parseStoredNode(saved[room.id], (id) => saved[id], { retained: false })).toThrow()
})
