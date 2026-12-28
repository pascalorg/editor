import { expect, test } from 'bun:test'
import { applySceneWrites } from '../../agent-operations/apply-changes'
import { settleWallIncidences, wallJoinsFor } from '../../document/operation-graph'
import { SceneDocument } from '../../document/scene-document'
import { normalizeScene, normalizeStoredFragment } from '../../ingress/normalize-scene'
import { type AnyNode, LevelNode, WallNode } from '../../schema'
import { calculateWallMiters, deriveWallLinks } from './wall-joins'
import { planWallMerge } from './wall-merge'
import { planWallDivision, planWallRectangle } from './wall-operations'
import type { WallTopologyChanges } from './wall-topology'

const local = { origin: 'local', history: 'record' } as const
const floor = 'level_joined'
function wall(id: string, start: number[], end: number[]) {
  return WallNode.parse({ id: 'wall_' + id, parentId: floor, start, end })
}
function graph(walls: WallNode[]) {
  const level = LevelNode.parse({ id: floor, children: walls.map((w) => w.id) })
  return Object.fromEntries([level, ...walls].map((n) => [n.id, n])) as Record<string, AnyNode>
}
function commit(nodes: Record<string, AnyNode>, changes: WallTopologyChanges) {
  return applySceneWrites(nodes, [
    ...changes.create.map(({ node, parentId }) => ({ op: 'create' as const, node, parentId })),
    ...changes.update.map(({ id, data }) => ({ op: 'update' as const, id, data })),
    ...changes.delete.map((id) => ({ op: 'delete' as const, id })),
  ])
}
function document(walls: WallNode[]) {
  const doc = new SceneDocument()
  doc.transact(local, (tx) => tx.createNodes(Object.values(graph(walls)).map((node) => ({ node }))))
  doc.history.clear()
  return doc
}
test('only the historical graph infers a corner, explicit separation survives motion and reload', () => {
  const a = wall('a', [0, 0], [3, 0]),
    b = wall('b', [3, 0], [3, 3])
  const old = normalizeScene(
    { nodes: graph([a, b]), rootNodeIds: [floor], familyVersions: { wall: 12 } },
    { strict: true },
  ).scene
  expect(old.nodes[a.id]).toMatchObject({
    links: [{ target: b.id, port: 'end', targetPort: 'start' }],
  })
  const detached = normalizeStoredFragment(
    [
      { ...a, parentId: null, containedIn: null },
      { ...b, parentId: null, containedIn: null },
    ],
    [a.id, b.id],
    undefined,
  )
  expect(detached.nodes.map((w) => w.links)).toEqual([[], []])
  const doc = document([a, b])
  doc.transact(local, (tx) => tx.updateNode(a.id, { end: [2, 0] }))
  expect(doc.get(b.id)).toMatchObject({ start: [3, 0], links: [] })
  doc.history.undo()
  const reloaded = normalizeScene(JSON.parse(JSON.stringify(doc.snapshot())), {
    strict: true,
  }).scene
  expect(
    calculateWallMiters([reloaded.nodes[a.id], reloaded.nodes[b.id]] as WallNode[]).junctions.size,
  ).toBe(0)
})
test('a tap and two linked ends follow the host, including undo and redo', () => {
  const host = wall('host', [0, 0], [4, 0]),
    tip = wall('tip', [4, 0], [4, 2]),
    tap = wall('tap', [1, 0], [1, 3])
  const walls = [host, tip, tap],
    rows = deriveWallLinks(walls)
  for (const w of walls) w.links = rows.get(w.id)!
  const doc = document(walls)
  doc.transact(local, (tx) => tx.updateNode(host.id, { start: [0, 1], end: [8, 1] }))
  expect(doc.get(tap.id)).toMatchObject({ start: [2, 1] })
  expect(doc.get(tip.id)).toMatchObject({ start: [8, 1] })
  doc.history.undo()
  expect(doc.get(tap.id)).toMatchObject({ start: [1, 0] })
  doc.history.redo()
  expect(doc.get(tip.id)).toMatchObject({ start: [8, 1] })
})
function joined(...walls: WallNode[]) {
  const rows = deriveWallLinks(walls)
  for (const w of walls) w.links = rows.get(w.id)!
  return document(walls)
}
test('an inner partition stays where it meets a wall that is stretched, through undo and redo', () => {
  const north = wall('north', [-5, 4], [5, 4]),
    east = wall('east', [5, 4], [5, -4]),
    south = wall('south', [5, -4], [-5, -4]),
    west = wall('west', [-5, -4], [-5, 4]),
    partition = wall('partition', [1, -4], [1, 4])
  const doc = joined(north, east, south, west, partition)
  const before = doc.get(partition.id)
  doc.transact(local, (tx) => tx.updateNode(west.id, { start: [-4.9, -4], end: [-4.9, 4] }))
  expect(doc.get(partition.id)).toBe(before)
  expect(doc.get(north.id)).toMatchObject({ start: [-4.9, 4], end: [5, 4] })
  expect(doc.get(south.id)).toMatchObject({ start: [5, -4], end: [-4.9, -4] })
  doc.history.undo()
  expect(doc.get(partition.id)).toBe(before)
  expect(doc.get(west.id)).toMatchObject({ start: [-5, -4], end: [-5, 4] })
  doc.history.redo()
  expect(doc.get(partition.id)).toMatchObject({ start: [1, -4], end: [1, 4] })
})
test('a partition the wall is shortened past follows it, and undo puts it back', () => {
  const host = wall('host', [0, 0], [4, 0]),
    tap = wall('tap', [3, 0], [3, 3])
  const doc = joined(host, tap)
  doc.transact(local, (tx) => tx.updateNode(host.id, { end: [2, 0] }))
  expect(doc.get(tap.id)).toMatchObject({ start: [1.5, 0], end: [3, 3] })
  doc.history.undo()
  expect(doc.get(tap.id)).toMatchObject({ start: [3, 0], end: [3, 3] })
})
test('a wall slid along its own line takes what ends on it along', () => {
  const host = wall('host', [0, 0], [6, 0]),
    tap = wall('tap', [3, 0], [3, 3])
  const doc = joined(host, tap)
  doc.transact(local, (tx) => tx.updateNode(host.id, { start: [-1, 0], end: [5, 0] }))
  expect(doc.get(tap.id)).toMatchObject({ start: [2, 0], end: [3, 3] })
  doc.history.undo()
  expect(doc.get(tap.id)).toMatchObject({ start: [3, 0], end: [3, 3] })
})
test('a wall met by a curved one stays put while the curve still reaches it, then follows', () => {
  const host = { ...wall('host', [0, 0], [4, 0]), curveOffset: 0.5 } as WallNode,
    tap = wall('tap', [1, 0], [1, -3])
  const doc = joined(host, tap)
  expect(doc.get(tap.id)).toMatchObject({ links: [{ target: host.id, targetPort: 'through' }] })
  doc.transact(local, (tx) => tx.updateNode(host.id, { end: [6, 0] }))
  expect(doc.get(tap.id)).toMatchObject({ start: [1, 0] })
  doc.transact(local, (tx) => tx.updateNode(host.id, { start: [0, 1], end: [6, 1] }))
  expect(doc.get(tap.id)).toMatchObject({ start: [1, 1], end: [1, -3] })
  doc.history.undo()
  expect(doc.get(tap.id)).toMatchObject({ start: [1, 0] })
})
test('division and merge retain remote taps and rejoin the seam in final child order', () => {
  const host = wall('run', [0, 0], [12, 0]),
    seam = wall('seam', [4, 0], [4, 2]),
    far = wall('far', [8, 0], [8, 2]),
    corner = wall('corner', [12, 0], [12, 2])
  const walls = [host, seam, far, corner],
    rows = deriveWallLinks(walls)
  for (const w of walls) w.links = rows.get(w.id)!
  const nodes = graph(walls)
  const split = planWallDivision(nodes, host.id, 4)
  const right = split.changes.create[0]!.node.id
  const divided = commit(nodes, split.changes)
  const joins = wallJoinsFor(
    [host, seam, far, corner]
      .map((w) => divided[w.id] as WallNode)
      .concat(divided[right] as WallNode),
  )
  expect(joins.atEnd(seam.id, 'start')?.connectedWalls.map((p) => p.wall.id)).toEqual([
    host.id,
    seam.id,
    right,
  ])
  expect(joins.taps(right)).toHaveLength(1)
  const merge = planWallMerge(divided, [host.id, right])
  const result = commit(divided, merge.changes)
  const merged = result[merge.wallId] as WallNode
  const final = wallJoinsFor([merged, ...[seam, far, corner].map((w) => result[w.id] as WallNode)])
  expect(final.taps(merged.id)).toHaveLength(2)
  expect(final.atEnd(merged.id, 'end')?.connectedWalls.map((p) => p.wall.id)).toContain(corner.id)
})
test('a later pair can detach and undo while the first wall in the level stays fixed', () => {
  const anchor = wall('fixed', [-4, 0], [-3, 0])
  const a = wall('left', [0, 0], [2, 0])
  const b = wall('right', [2, 0], [2, 2])
  const rows = deriveWallLinks([a, b])
  a.links = rows.get(a.id)!
  b.links = rows.get(b.id)!
  const doc = document([anchor, a, b])
  const corners = () =>
    calculateWallMiters([anchor, a, b].map((w) => doc.get(w.id) as WallNode)).junctions.size
  expect(corners()).toBe(1)
  doc.transact(local, (tx) => {
    tx.updateNode(a.id, { links: [] })
    tx.updateNode(b.id, { links: [] })
  })
  expect(corners()).toBe(0)
  doc.history.undo()
  expect(corners()).toBe(1)
})
test('a rectangle writes all four corners without enumerating the document', () => {
  const doc = document([])
  const nodes = doc.retainedView().nodes
  const result = planWallRectangle(nodes, { levelId: floor, start: [0, 0], end: [5, 3] })
  expect(wallJoinsFor(result.walls).junctions).toHaveLength(4)
})
test('validating a geometry edit reads only the moved junction on a large level', () => {
  const first = wall('west', [0, 0], [3, 0]),
    second = wall('east', [3, 0], [3, 3])
  const rows = deriveWallLinks([first, second])
  first.links = rows.get(first.id)!
  second.links = rows.get(second.id)!
  const old = graph([
    first,
    second,
    ...Array.from({ length: 4096 }, (_, i) => wall(String(i), [5, i], [6, i])),
  ])
  const next: Record<string, AnyNode> = {
    ...old,
    [first.id]: { ...first, end: [4, 0] },
    [second.id]: { ...second, start: [4, 0] },
  }
  const reads = new Set<string>()
  const get = (nodes: Record<string, AnyNode>) => (id: string) => {
    reads.add(id)
    return nodes[id]
  }
  settleWallIncidences(get(old), get(next), [first.id, second.id], () => {
    throw Error('unexpected rewrite')
  })
  expect([...reads].sort()).toEqual([first.id, second.id].sort())
  next[second.id] = second
  expect(() => settleWallIncidences(get(old), get(next), [first.id], () => {})).toThrow('1 mm')
})

test('a 32-way junction refuses atomically before publication or history', () => {
  const walls = Array.from({ length: 32 }, (_, i) =>
    wall('spoke_' + i, [0, 0], [Math.cos(i), Math.sin(i)]),
  )
  const doc = document(walls),
    prior = doc.snapshot()
  const rows = deriveWallLinks(walls)
  expect(() =>
    doc.transact(local, (tx) => {
      for (const w of walls) tx.updateNode(w.id, { links: rows.get(w.id)! })
    }),
  ).toThrow('64 KiB')
  expect(doc.snapshot()).toBe(prior)
  expect(doc.history.canUndo()).toBe(false)
})

test('a storey-owned wall mount follows the split piece at its station, then releases on removal', () => {
  const original = wall('run', [0, 0], [8, 0])
  const doc = document([original])
  const fixture = {
    id: 'device_a',
    object: 'node',
    type: 'fixture',
    parentId: floor,
    wallId: original.id,
    wallT: 0.75,
  } as unknown as AnyNode
  doc.transact(local, (tx) => tx.createNode(fixture))
  const left = wall('left', [0, 0], [4, 0])
  const right = wall('right', [4, 0], [8, 0])
  doc.transact(local, (tx) => {
    tx.deleteNode(original.id)
    tx.createNode(left)
    tx.createNode(right)
  })
  expect(doc.get(fixture.id)).toMatchObject({ parentId: floor, wallId: right.id, wallT: 0.5 })
  doc.transact(local, (tx) => tx.deleteNode(right.id))
  expect(doc.get(fixture.id)).not.toHaveProperty('wallId')
  doc.history.undo()
  expect(doc.get(fixture.id)).toMatchObject({ wallId: right.id, wallT: 0.5 })
  doc.history.undo()
  expect(doc.get(fixture.id)).toEqual(fixture)
})

test('a mount survives a split and rejoin in a single edit without retaining a temporary host', () => {
  const original = wall('source', [0, 0], [8, 0])
  const doc = document([original])
  const device = {
    id: 'device_switch',
    type: 'fixture',
    parentId: floor,
    wallId: original.id,
    wallT: 0.75,
  } as unknown as AnyNode
  doc.transact(local, (tx) => tx.createNode(device))
  const left = wall('kept', [0, 0], [4, 0])
  const right = wall('temporary', [4, 0], [8, 0])
  doc.transact(local, (tx) => {
    tx.deleteNode(original.id)
    tx.createNode(left)
    tx.createNode(right)
    doc.flushRelations()
    tx.updateNode(left.id, { end: original.end })
    tx.deleteNode(right.id)
  })
  expect(doc.get(device.id)).toMatchObject({ wallId: left.id, wallT: 0.75 })
  doc.history.undo()
  expect(doc.get(device.id)).toEqual(device)
})
