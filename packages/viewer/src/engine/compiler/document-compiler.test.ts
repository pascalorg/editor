import { expect, test } from 'bun:test'
import { ElementNode } from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial } from 'three'
import { DocumentCompiler } from './document-compiler'
import { RenderCompiler } from './render-compiler'

const box = new BoxGeometry(1, 1, 1)
const material = new MeshStandardMaterial()
const meta = { origin: 'local', history: 'record' } as const
function fixture() {
  const node = ElementNode.parse({
    id: 'element_rows',
    containedIn: null,
    bimClass: 'building-element-proxy',
    shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
    placements: {
      generator: { kind: 'explicit' },
      rows: [
        { placementId: 'a', pose: [0, 0, 0, 0, 0, 0] },
        { placementId: 'b', pose: [4, 0, 0, 0, 0, 0] },
      ],
    },
  })
  const doc = new SceneDocument()
  doc.transact(meta, (tx) => tx.createNodes([{ node }]))
  const compiler = new RenderCompiler(new Group())
  let builds = 0,
    fail = false,
    resets = 0
  const adapter = new DocumentCompiler(compiler, doc, {
    owns: (node) => node.type === 'element' && !compiler.islandNodes.has(node.id),
    preview: () => null,
    reset: () => {
      resets++
    },
    changed: () => {},
    build: (node, rows) => {
      builds++
      if (fail) throw new Error('bad builder')
      if (node.type !== 'element') throw new Error('unexpected node')
      const selected = rows ?? [...node.placements!.rows.keys()]
      return {
        dependencies: selected.map((i) => `material:mat_${i}`),
        primitives: selected.map((i) => {
          const row = node.placements!.rows[i]!
          return {
            key: `${node.id}#${row.placementId}`,
            address: `${node.id}#${row.placementId}`,
            nodeId: node.id,
            storeyId: '',
            geometryHash: 'box',
            material,
            matrix: new Matrix4().makeTranslation(row.pose[0], 0, 0),
            part: {
              partId: 'body',
              materialSlot: 'body',
              positions: box.attributes.position!.array as Float32Array,
              normals: box.attributes.normal!.array as Float32Array,
              indices: box.index!.array as Uint16Array,
              bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5] as [
                number,
                number,
                number,
                number,
                number,
                number,
              ],
            },
          }
        }),
      }
    },
  })
  adapter.flush()
  return {
    doc,
    node,
    compiler,
    adapter,
    builds: () => builds,
    resets: () => resets,
    fail: () => {
      fail = true
    },
  }
}

test('row replacement removes the previous placement address and preserves sibling material dependencies', () => {
  const f = fixture()
  try {
    f.doc.transact(meta, (tx) =>
      tx.updateNode(f.node.id, {
        'placements.rows.0': { placementId: 'renamed', pose: [2, 0, 0, 0, 0, 0] },
      }),
    )
    f.adapter.flush()
    expect(f.compiler.identity.placements.has(`${f.node.id}#a`)).toBe(false)
    expect(f.compiler.identity.placements.has(`${f.node.id}#renamed`)).toBe(true)
    expect(f.compiler.identity.placements.has(`${f.node.id}#b`)).toBe(true)
    const before = f.builds()
    f.doc.transact(meta, (tx) =>
      tx.addSceneMaterial({ id: 'mat_1', name: 'Sibling paint', material: { color: '#ff0000' } }),
    )
    f.adapter.flush()
    expect(f.builds()).toBe(before + 1)
    f.doc.history.undo()
    f.adapter.flush()
    f.doc.history.undo()
    f.adapter.flush()
    expect(f.compiler.identity.placements.has(`${f.node.id}#a`)).toBe(true)
    expect(f.compiler.identity.placements.has(`${f.node.id}#renamed`)).toBe(false)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

test('builder exceptions release compiled geometry to the island and do not retry every frame', () => {
  const f = fixture()
  try {
    f.fail()
    f.adapter.invalidateNode(f.node.id)
    expect(() => f.adapter.flush()).not.toThrow()
    const builds = f.builds()
    f.adapter.flush()
    expect(f.builds()).toBe(builds)
    expect(f.compiler.islandNodes.has(f.node.id)).toBe(true)
    expect(f.compiler.identity.nodes.has(f.node.id)).toBe(false)
    expect(f.compiler.standIns.has(f.node.id)).toBe(false)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

test('load resets island decisions, preview matrices, dependencies and registry ownership', () => {
  const f = fixture()
  try {
    const old = f.compiler.outline(f.node.id)[0]!
    f.compiler.preview(`${f.node.id}#a`, new Matrix4().makeTranslation(80, 0, 0))
    f.compiler.setIslandNode(f.node.id)
    const version = f.compiler.readOwnership()
    f.doc.load(f.doc.snapshot())
    f.adapter.flush()
    expect(f.resets()).toBe(1)
    expect(f.compiler.readOwnership()).toBeGreaterThan(version)
    expect(f.compiler.islandNodes.size).toBe(0)
    expect(old.parent).toBeNull()
    expect(old.visible).toBe(false)
    expect(f.compiler.outline(f.node.id)[0]!.matrixWorld.elements[12]).toBe(0)
    f.doc.transact(meta, (tx) => tx.deleteNodes([f.node.id]))
    f.adapter.flush()
    const before = f.builds()
    f.doc.transact(meta, (tx) =>
      tx.addSceneMaterial({ id: 'mat_1', name: 'Unused paint', material: {} }),
    )
    f.adapter.flush()
    expect(f.builds()).toBe(before)
  } finally {
    f.adapter.dispose()
    f.doc.dispose()
  }
})

for (const removed of [39, 7]) {
  test(`a full row rebuild removes row ${removed} without ghosts or missing shifted rows`, async () => {
    const f = fixture()
    try {
      const rows = Array.from({ length: 40 }, (_, i) => ({
        placementId: `row${i}`,
        pose: [i, 0, 0, 0, 0, 0],
      }))
      f.doc.transact(meta, (tx) =>
        tx.updateNode(f.node.id, { placements: { generator: { kind: 'explicit' }, rows } }),
      )
      await f.adapter.settle()
      expect(f.compiler.identity.placements.size).toBe(40)
      rows.splice(removed, 1)
      f.doc.transact(meta, (tx) =>
        tx.updateNode(f.node.id, { placements: { generator: { kind: 'explicit' }, rows } }),
      )
      await f.adapter.settle()
      expect([...f.compiler.identity.placements.keys()].sort()).toEqual(
        rows.map((row) => `${f.node.id}#${row.placementId}`).sort(),
      )
    } finally {
      f.adapter.dispose()
    }
  })
}
