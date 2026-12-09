import { describe, expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import {
  BASELINE_FAMILY_VERSIONS,
  newerFamily,
  normalizeScene,
  upgradeFamilies,
} from '../ingress/normalize-scene'
import { cloneNodesInto } from '../registry/subtree'
import { BuildingNode, ColumnNode, LevelNode, StructuralGridNode } from '../schema'
import { cloneSceneGraph } from '../utils/clone-scene-graph'
import { bindingEntries } from './bindings'
import { gridAxesOnLevel } from './datums'
import { authoredProjection, derivedParts } from './derived'
import { validateBindings } from './resolver'

const local = { origin: 'local', history: 'record' } as const
function fixture() {
  const building = BuildingNode.parse({ id: 'building_grid' })
  const levels = [0, 1, 2].map((level) =>
    LevelNode.parse({ id: `level_${level}`, parentId: building.id, level, height: 3 }),
  )
  const axis = StructuralGridNode.parse({
    id: 'structural-grid_b',
    parentId: building.id,
    start: [0, 3],
    end: [10, 3],
    label: 'B',
  })
  const columns = levels.map((level, i) =>
    ColumnNode.parse({
      id: `column_${i}`,
      parentId: level.id,
      position: [2, i + 0.25, 3],
      planBinding: { primary: { target: axis.id, offset: 0 }, along: 2 },
    }),
  )
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNodes([building, ...levels, axis, ...columns].map((node) => ({ node }))),
  )
  doc.history.clear()
  return { doc, building, levels, axis, columns }
}
const column = (doc: SceneDocument, id: string) => doc.get(id) as ColumnNode

describe('building grid and column bindings', () => {
  test('grid upgrader keeps ids, duplicate axes, coordinates and showOnLevels; updates both parents', () => {
    const { doc, levels, axis, columns } = fixture()
    doc.transact(local, (tx) => {
      for (const col of columns) tx.deleteNode(col.id)
      tx.updateNode(axis.id, { parentId: levels[0]!.id })
      tx.createNode(
        StructuralGridNode.parse({
          ...axis,
          id: 'structural-grid_duplicate',
          parentId: levels[1]!.id,
        }),
      )
    })
    const source = { ...doc.snapshot(), familyVersions: {} }
    const before = structuredClone(source)
    const upgraded = upgradeFamilies(source)
    const normalized = normalizeScene(source, { strict: true }).scene
    expect(normalized.nodes).toEqual(upgraded.nodes)
    expect(source).toEqual(before)
    expect(BuildingNode.parse(upgraded.nodes.building_grid)).toEqual(upgraded.nodes.building_grid)
    for (const [id, index] of [
      [axis.id, 0],
      ['structural-grid_duplicate', 1],
    ] as const) {
      const grid = upgraded.nodes[id] as StructuralGridNode
      expect(grid).toEqual({
        ...(source.nodes[id] as StructuralGridNode),
        parentId: 'building_grid',
        showOnLevels: [levels[index]!.id],
      })
      expect((upgraded.nodes[levels[index]!.id] as LevelNode).children).not.toContain(id)
      expect(
        (upgraded.nodes.building_grid as BuildingNode).children.filter((child) => child === id),
      ).toHaveLength(1)
    }
    expect(gridAxesOnLevel(upgraded.nodes, levels[0]!.id).map((grid) => grid.id)).toEqual([axis.id])
    expect(gridAxesOnLevel(upgraded.nodes, levels[1]!.id).map((grid) => grid.id)).toEqual([
      'structural-grid_duplicate',
    ])
    expect(gridAxesOnLevel(upgraded.nodes, levels[2]!.id)).toEqual([])
    expect(upgradeFamilies(upgraded)).toEqual(upgraded)
    expect(newerFamily(upgraded.familyVersions, BASELINE_FAMILY_VERSIONS)).toBeDefined()
  })

  test('columns on three storeys follow one axis move with one-step undo and unchanged reload', () => {
    const { doc, axis, columns, levels } = fixture()
    const before = doc.snapshot()
    for (const level of levels) expect(gridAxesOnLevel(before.nodes, level.id)).toHaveLength(1)
    doc.transact(local, (tx) => tx.updateNode(axis.id, { start: [0, 7], end: [10, 7] }))
    for (const [i, col] of columns.entries()) {
      expect(column(doc, col.id).position).toEqual([2, i + 0.25, 7])
      expect(column(doc, col.id).planBinding?.primary.value).toBe(0)
      expect(derivedParts(column(doc, col.id))).toEqual({
        planBinding: ['primary.value'],
        position: ['x', 'z'],
      })
    }
    const moved = doc.snapshot()
    const serialized = JSON.stringify(moved)
    const loaded = new SceneDocument(normalizeScene(JSON.parse(serialized), { strict: true }).scene)
    expect(loaded.snapshot().nodes).toEqual(moved.nodes)
    expect(JSON.stringify(loaded.snapshot().nodes)).toBe(JSON.stringify(moved.nodes))
    doc.history.undo()
    expect(doc.snapshot().nodes).toEqual(before.nodes)
    expect(doc.history.canUndo()).toBe(false)
    doc.history.redo()
    expect(doc.snapshot().nodes).toEqual(moved.nodes)
  })

  test('column v2 identity upgrade and load preserve authored bindings, recomputing stale caches', () => {
    const { doc, axis, columns } = fixture()
    const snapshot = structuredClone(doc.snapshot())
    snapshot.familyVersions = { ...snapshot.familyVersions, column: 1 }
    const upgraded = upgradeFamilies(snapshot)
    for (const col of columns) expect(upgraded.nodes[col.id]).toEqual(snapshot.nodes[col.id])
    const stored = upgraded.nodes[columns[0]!.id] as ColumnNode
    stored.position = [999, 6, 999]
    stored.planBinding!.primary.value = 999
    const loaded = new SceneDocument(normalizeScene(upgraded).scene)
    expect(column(loaded, stored.id).position).toEqual([2, 6, 3])
    expect(column(loaded, stored.id).planBinding).toEqual({
      primary: { target: axis.id, offset: 0, value: 0 },
      along: 2,
    })
    expect(new SceneDocument(loaded.snapshot()).snapshot().nodes).toEqual(loaded.snapshot().nodes)
  })

  test('column rotation is path independent; delete freezes and undo restores; copies remap or freeze', () => {
    const { doc, axis, columns, levels } = fixture()
    const col = columns[0]!
    doc.transact(local, (tx) => tx.updateNode(axis.id, { end: [0, 13] }))
    expect(column(doc, col.id).position).toEqual([0, 0.25, 5])
    doc.history.undo()
    expect(column(doc, col.id).position).toEqual([2, 0.25, 3])
    const cloned = cloneSceneGraph(doc.snapshot())
    const clonedAxis = Object.values(cloned.nodes).find((node) => node.type === 'structural-grid')!
    const clonedColumn = Object.values(cloned.nodes).find(
      (node) => node.type === 'column',
    ) as ColumnNode
    expect(clonedColumn.planBinding?.primary.target).toBe(clonedAxis.id)
    const copied = cloneNodesInto(
      [column(doc, col.id)],
      { rootId: col.id, parentId: levels[1]!.id, position: [5, 1, 8] },
      (id) => doc.get(id),
    )
    const copy = copied.nodes[0] as ColumnNode
    expect(copy.planBinding).toMatchObject({ primary: { target: axis.id, offset: 5 }, along: 5 })
    const frozen = cloneNodesInto([column(doc, col.id)], { rootId: col.id, parentId: null }, (id) =>
      doc.get(id),
    )
    expect((frozen.nodes[0] as ColumnNode).planBinding).toBeUndefined()
    const authored = authoredProjection(column(doc, col.id)) as ColumnNode
    expect(authored.position).toEqual([0, 0.25, 0])
    doc.transact(local, (tx) => tx.deleteNode(axis.id))
    expect(column(doc, col.id).planBinding).toBeUndefined()
    expect(column(doc, col.id).position).toEqual([2, 0.25, 3])
    doc.history.undo()
    expect(column(doc, col.id).planBinding?.primary.target).toBe(axis.id)
  })

  test('copy filters showOnLevels to the destination building, remapping internal levels', () => {
    const { doc, axis, building, levels } = fixture()
    const other = BuildingNode.parse({ id: 'building_other' })
    const destination = LevelNode.parse({ id: 'level_other', parentId: other.id })
    doc.transact(local, (tx) => tx.createNodes([other, destination].map((node) => ({ node }))))
    const source = { ...axis, showOnLevels: [levels[0]!.id, destination.id] }
    const copy = (parentId: string, grid = source) =>
      cloneNodesInto([grid], { rootId: grid.id, parentId }, (id) => doc.get(id))
        .nodes[0] as StructuralGridNode
    expect(copy(building.id).showOnLevels).toEqual([levels[0]!.id])
    expect(copy(other.id).showOnLevels).toEqual([destination.id])
    expect(copy(other.id, { ...axis, showOnLevels: [levels[0]!.id] }).showOnLevels).toBeUndefined()
    // Hidden on every storey stays hidden after a copy, in any building.
    expect(copy(building.id, { ...axis, showOnLevels: [] }).showOnLevels).toEqual([])
    expect(copy(other.id, { ...axis, showOnLevels: [] }).showOnLevels).toEqual([])
    doc.transact(local, (tx) => tx.updateNode(axis.id, { showOnLevels: [levels[0]!.id] }))
    const all = Object.values(doc.snapshot().nodes).filter(
      (node) => node.id !== other.id && node.id !== destination.id,
    )
    const cloned = cloneNodesInto(all, { rootId: building.id }, (id) => doc.get(id))
    expect(
      (cloned.nodes.find((node) => node.type === 'structural-grid') as StructuralGridNode)
        .showOnLevels,
    ).toEqual([cloned.idMap.get(levels[0]!.id)])
    const col = column(doc, 'column_0')
    const frozen = cloneNodesInto([col], { rootId: col.id, parentId: destination.id }, (id) =>
      doc.get(id),
    ).nodes[0] as ColumnNode
    expect(frozen.parentId).toBe(destination.id)
    expect(frozen.planBinding).toBeUndefined()
    expect(frozen.position).toEqual(col.position)
  })

  test('deleting levels drops display membership and undo restores it without any bound columns', () => {
    const { doc, axis, levels, columns } = fixture()
    doc.transact(local, (tx) => {
      for (const col of columns) tx.deleteNode(col.id)
      tx.updateNode(axis.id, { showOnLevels: [levels[0]!.id, levels[1]!.id] })
    })
    doc.transact(local, (tx) => tx.deleteNode(levels[0]!.id))
    expect((doc.get(axis.id) as StructuralGridNode).showOnLevels).toEqual([levels[1]!.id])
    doc.transact(local, (tx) => tx.deleteNode(levels[1]!.id))
    expect((doc.get(axis.id) as StructuralGridNode).showOnLevels).toEqual([])
    doc.history.undo()
    expect((doc.get(axis.id) as StructuralGridNode).showOnLevels).toEqual([levels[1]!.id])
    doc.history.undo()
    expect((doc.get(axis.id) as StructuralGridNode).showOnLevels).toEqual([
      levels[0]!.id,
      levels[1]!.id,
    ])
  })

  test('columns inspect and mask only the bindings their resolver supports', () => {
    const { doc, columns } = fixture()
    const col = { ...columns[0]!, base: { target: 'missing', offset: 0 }, top: 'unparsed' }
    expect(bindingEntries(col).map((entry) => entry.path)).toEqual(['planBinding.primary'])
    expect(derivedParts(col)).toEqual({ planBinding: ['primary.value'], position: ['x', 'z'] })
    expect(() =>
      validateBindings(
        { get: (id) => doc.get(id), ids: () => [], byKind: () => [], followers: () => [] },
        col,
      ),
    ).not.toThrow()
  })

  test('columns reject missing, cross-building and nearly parallel targets; two axes solve XZ', () => {
    const { doc, axis, columns } = fixture()
    const col = columns[0]!
    const other = BuildingNode.parse({ id: 'building_other' })
    const cross = StructuralGridNode.parse({ id: 'structural-grid_cross', parentId: other.id })
    const second = StructuralGridNode.parse({
      id: 'structural-grid_second',
      parentId: axis.parentId,
      start: [5, 0],
      end: [5, 10],
    })
    doc.transact(local, (tx) => tx.createNodes([other, cross, second].map((node) => ({ node }))))
    for (const target of ['structural-grid_missing', cross.id])
      expect(() =>
        doc.transact(local, (tx) =>
          tx.updateNode(col.id, { planBinding: { primary: { target, offset: 0 }, along: 2 } }),
        ),
      ).toThrow()
    doc.transact(local, (tx) =>
      tx.updateNode(col.id, {
        planBinding: {
          primary: { target: axis.id, offset: 1 },
          secondary: { target: second.id, offset: 2 },
        },
      }),
    )
    expect(column(doc, col.id).position).toEqual([3, 0.25, 4])
    doc.transact(local, (tx) => tx.updateNode(second.id, { end: [15, 0] }))
    expect(column(doc, col.id).planBinding?.secondary).toBeUndefined()
    expect(column(doc, col.id).position).toEqual([3, 0.25, 4])
  })
})
