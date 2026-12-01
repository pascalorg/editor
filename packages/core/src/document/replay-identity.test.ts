import { expect, test } from 'bun:test'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { SceneDocument } from './scene-document'

const id = (value: string) => value as AnyNodeId
const local = { origin: 'local', history: 'record' } as const

test('edit, undo and redo share untouched nodes and nested values while restoring exact fields', () => {
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNodes([
      {
        node: {
          id: id('zone_room'),
          type: 'zone',
          parentId: null,
          polygon: [
            [0, 0],
            [4, 0],
            [4, 4],
          ],
          holes: [
            [
              [1, 1],
              [2, 1],
              [2, 2],
            ],
          ],
          metadata: {
            label: 'Before',
            nested: {
              points: [
                [1, 2],
                [3, 4],
              ],
              removed: null,
            },
          },
        } as unknown as AnyNode,
      },
      {
        node: {
          id: id('item_other'),
          type: 'item',
          parentId: null,
          position: [0, 0, 0],
        } as AnyNode,
      },
    ]),
  )
  doc.history.clear()
  const before = doc.snapshot()
  const zone = doc.get(id('zone_room')) as any
  doc.transact(local, (tx) =>
    tx.updateNode(zone.id, {
      polygon: structuredClone(zone.polygon),
      holes: structuredClone(zone.holes),
      metadata: {
        label: 'After',
        nested: {
          points: [
            [1, 2],
            [5, 6],
          ],
          added: undefined,
        },
      },
    } as Partial<AnyNode>),
  )
  const after = doc.snapshot()
  const check = () => {
    const current = doc.get(zone.id) as any
    expect(doc.get(id('item_other'))).toBe(before.nodes[id('item_other')])
    expect(current.polygon).toBe(zone.polygon)
    expect(current.holes).toBe(zone.holes)
    expect(current.metadata.nested.points[0]).toBe(zone.metadata.nested.points[0])
    expect(Object.isFrozen(current)).toBe(true)
    expect(Object.isFrozen(current.metadata.nested)).toBe(true)
    expect(Object.isFrozen(current.metadata.nested.points)).toBe(true)
    expect(Object.isFrozen(current.metadata.nested.points[0])).toBe(true)
  }
  check()
  for (let i = 0; i < 2; i++) {
    doc.history.undo()
    expect(doc.snapshot()).toStrictEqual(before)
    check()
    doc.history.redo()
    expect(doc.snapshot()).toStrictEqual(after)
    check()
  }
})

test('replay preserves a whole node when recorded fields already equal the current values', () => {
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNodes(
      ['zone_room', 'item_other'].map((value) => ({
        node: {
          id: id(value),
          type: 'item',
          parentId: null,
          metadata: { points: [[1, 2]], label: 'Before' },
        } as AnyNode,
      })),
    ),
  )
  doc.history.clear()
  doc.transact(local, (tx) => {
    tx.updateNode(id('zone_room'), { metadata: { points: [[1, 2]], label: 'After' } })
    tx.updateNode(id('item_other'), { name: 'Edited' })
  })
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(id('zone_room'), { metadata: { points: [[1, 2]], label: 'Before' } }),
  )
  const current = doc.get(id('zone_room'))
  doc.history.undo()
  expect(doc.get(id('zone_room'))).toBe(current)
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.updateNode(id('zone_room'), { metadata: { points: [[1, 2]], label: 'After' } }),
  )
  const next = doc.get(id('zone_room'))
  doc.history.redo()
  expect(doc.get(id('zone_room'))).toBe(next)
})
