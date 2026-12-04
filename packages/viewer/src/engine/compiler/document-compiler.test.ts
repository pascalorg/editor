import { expect, test } from 'bun:test'
import { ElementNode } from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial } from 'three'
import { type CompilerBuild, DocumentCompiler } from './document-compiler'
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

test('worker builds publish as one batch, and builds keep starting while an apply runs', async () => {
  const doc = new SceneDocument()
  const element = (id: string, x: number) =>
    ElementNode.parse({
      id,
      containedIn: null,
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
      placements: {
        generator: { kind: 'explicit' },
        rows: [{ placementId: 'a', pose: [x, 0, 0, 0, 0, 0] }],
      },
    })
  doc.transact(meta, (tx) =>
    tx.createNodes(
      ['element_a', 'element_b', 'element_c'].map((id, i) => ({ node: element(id, i) })),
    ),
  )
  const compiler = new RenderCompiler(new Group())
  // Page work is held open to observe dispatch during an apply.
  let releasePages = () => {}
  const pagesHeld = new Promise<void>((resolve) => {
    releasePages = resolve
  })
  compiler.workers = { run: async () => (await pagesHeld, {}) }
  let applies = 0
  const applyAsync = compiler.applyAsync.bind(compiler)
  compiler.applyAsync = (...args) => {
    applies++
    return applyAsync(...args)
  }
  const pending = new Map<string, (built: CompilerBuild) => void>()
  let immediate = false
  const adapter = new DocumentCompiler(compiler, doc, {
    owns: (node) => node.type === 'element',
    preview: () => null,
    changed: () => {},
    build: (node) =>
      immediate
        ? Promise.resolve(built(node.id, 0))
        : new Promise<CompilerBuild>((resolve) => {
            pending.set(node.id, resolve)
          }),
  })
  const built = (id: string, x: number): CompilerBuild => ({
    dependencies: [],
    primitives: [
      {
        key: `${id}#a`,
        address: `${id}#a`,
        nodeId: id,
        storeyId: '',
        geometryHash: 'box',
        material,
        matrix: new Matrix4().makeTranslation(x, 0, 0),
        part: {
          partId: 'body',
          materialSlot: 'body',
          positions: box.attributes.position!.array as Float32Array,
          normals: box.attributes.normal!.array as Float32Array,
          indices: box.index!.array as Uint16Array,
          bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
        },
      },
    ],
  })
  try {
    await adapter.flush()
    expect([...pending.keys()].sort()).toEqual(['element_a', 'element_b', 'element_c'])
    // A result that finishes while others are in flight waits for its batch.
    pending.get('element_a')!(built('element_a', 0))
    await Promise.resolve()
    await adapter.flush()
    expect(applies).toBe(0)
    pending.get('element_b')!(built('element_b', 1))
    pending.get('element_c')!(built('element_c', 2))
    await Promise.resolve()
    const publication = adapter.flush()
    expect(applies).toBe(1)
    // The apply waits on page work; a new node still starts building meanwhile.
    doc.transact(meta, (tx) => tx.createNodes([{ node: element('element_d', 3) }]))
    void adapter.flush()
    expect(pending.has('element_d')).toBe(true)
    releasePages()
    // The new node changed the revision, so that apply is rejected and its nodes rebuild.
    await publication
    immediate = true
    pending.get('element_d')!(built('element_d', 3))
    await adapter.settle()
    expect(compiler.identity.nodes.size).toBe(4)
  } finally {
    adapter.dispose()
  }
})
