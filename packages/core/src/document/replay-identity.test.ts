import { expect, test } from 'bun:test'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { SceneDocument } from './scene-document'

const id = (value: string) => value as AnyNodeId
const local = { origin: 'local', history: 'record' } as const
const host = { origin: 'host', history: 'ignore' } as const
type Zone = AnyNode & { polygon: number[][]; holes: number[][][]; metadata: any }
const triangle = (a: number, b: number) => [a, b, b].map((x, i) => [x, i < 2 ? a : b])
const pairs = (...v: number[]) => [v.slice(0, 2), v.slice(2)]

test('edit, undo and redo share untouched nodes and nested values while restoring exact fields', () => {
  const doc = new SceneDocument()
  const metadata = { label: 'Before', nested: { points: pairs(1, 2, 3, 4), removed: null } }
  const zone = { id: id('zone_room'), type: 'zone', parentId: null, polygon: triangle(0, 4) }
  const other = { id: id('item_other'), type: 'item', parentId: null, position: [0, 0, 0] }
  const created = [{ ...zone, holes: [triangle(1, 2)], metadata }, other] as unknown as AnyNode[]
  doc.transact(local, (tx) => tx.createNodes(created.map((node) => ({ node }))))
  doc.history.clear()
  const before = doc.snapshot()
  const original = doc.get(zone.id) as Zone
  const nested = { points: pairs(1, 2, 5, 6), added: undefined }
  const update = {
    polygon: structuredClone(original.polygon),
    holes: structuredClone(original.holes),
    metadata: { label: 'After', nested },
  }
  doc.transact(local, (tx) => tx.updateNode(zone.id, update as Partial<AnyNode>))
  const after = doc.snapshot()
  const check = () => {
    const current = doc.get(zone.id) as Zone
    expect(doc.get(other.id)).toBe(before.nodes[other.id])
    expect(current.polygon).toBe(original.polygon)
    expect(current.holes).toBe(original.holes)
    expect(current.metadata.nested.points[0]).toBe(original.metadata.nested.points[0])
    const { nested: deep } = current.metadata
    for (const value of [current, deep, deep.points, deep.points[0]])
      expect(Object.isFrozen(value)).toBe(true)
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
  const metadata = (label: string) => ({ points: [[1, 2]], label })
  const node = (value: string) =>
    ({ id: id(value), type: 'item', parentId: null, metadata: metadata('Before') }) as AnyNode
  doc.transact(local, (tx) =>
    tx.createNodes(['zone_room', 'item_other'].map((v) => ({ node: node(v) }))),
  )
  doc.history.clear()
  doc.transact(local, (tx) => {
    tx.updateNode(id('zone_room'), { metadata: metadata('After') })
    tx.updateNode(id('item_other'), { name: 'Edited' })
  })
  for (const [label, step] of [
    ['Before', () => doc.history.undo()],
    ['After', () => doc.history.redo()],
  ] as const) {
    doc.transact(host, (tx) => tx.updateNode(id('zone_room'), { metadata: metadata(label) }))
    const current = doc.get(id('zone_room'))
    step()
    expect(doc.get(id('zone_room'))).toBe(current)
  }
})
