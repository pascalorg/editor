import { expect, test } from 'bun:test'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BatchedMesh,
  BoxGeometry,
  Group,
  Matrix4,
  MeshStandardMaterial,
  Raycaster,
  Vector3,
} from 'three'
import { RenderCompiler } from './render-compiler'
import type { CompilerPrimitive } from './types'

const revision = { epoch: 'test', sequence: 1 }
const material = new MeshStandardMaterial()
const box = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: box.attributes.position!.array as Float32Array,
  normals: box.attributes.normal!.array as Float32Array,
  indices: box.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
  castShadow: true,
}
function entry(index: number, x = index * 2): CompilerPrimitive {
  const address = `element_table#row_${index}/body`
  return {
    key: address,
    address,
    nodeId: 'element_table',
    storeyId: 'level_a',
    part,
    geometryHash: 'box',
    material,
    matrix: new Matrix4().makeTranslation(x, 0, 0),
  }
}
function compiler() {
  const compiler = new RenderCompiler(new Group())
  compiler.expectRevision(revision)
  return compiler
}

test('cell pages share geometry and preserve bidirectional semantic and GPU identity', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1), entry(2, 40)] })
  expect(c.cells.size).toBe(2)
  expect(c.pages.size).toBe(2)
  const slot = c.identity.slots.get(entry(1).key)!
  const page = c.pages.get(slot.pageId)!
  expect(page.mesh).toBeInstanceOf(BatchedMesh)
  expect(page.mesh.geometry.attributes.position!.count).toBe(part.positions.length / 3)
  expect(c.identity.fromGpu(slot.pageId, slot.instanceId)).toBe(slot)
  expect(page.mesh.userData.subIds[slot.instanceId]).toBe(entry(1).address)
  expect(c.root.children[0]!.children.length).toBe(2)
  c.clear()
  expect(c.identity.slots.size).toBe(0)
})

test('unique opaque buffers merge into material pages; transparent and mutable parts stay separate', () => {
  const c = compiler()
  const transparent = material.clone()
  transparent.transparent = true
  c.apply({
    revision,
    upsert: [
      entry(0),
      { ...entry(1), geometryHash: 'unique' },
      { ...entry(2), material: transparent },
      { ...entry(3), animated: true },
    ],
  })
  expect(c.pages.size).toBe(3)
  const page = c.pages.get(c.identity.slots.get(entry(0).key)!.pageId)!
  expect(page.mesh.geometry.attributes.position!.count).toBe((part.positions.length / 3) * 2)
  c.clear()
  transparent.dispose()
})

test('edits replace only affected pages atomically, reject stale results and restore exact undo poses', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1, 40)] })
  const sibling = c.pages.get(c.identity.slots.get(entry(1).key)!.pageId)!.mesh
  const next = { epoch: 'test', sequence: 2 }
  c.expectRevision(next)
  expect(c.apply({ revision, upsert: [entry(0, 90)] })).toBe(false)
  expect(c.identity.slots.get(entry(0).key)!.primitive.matrix.elements[12]).toBe(0)
  c.apply({ revision: next, upsert: [entry(0, 2)] })
  expect(c.stats.rebuiltPages).toBe(1)
  expect(c.pages.get(c.identity.slots.get(entry(1).key)!.pageId)!.mesh).toBe(sibling)
  c.apply({ revision: next, upsert: [entry(0)] })
  expect(c.identity.slots.get(entry(0).key)!.primitive.matrix.elements).toEqual(
    entry(0).matrix.elements,
  )
  c.apply({ revision: next, upsert: [entry(0, 90)] })
  expect(c.cells.size).toBe(2)
  expect(c.identity.fromGpu(c.identity.slots.get(entry(0).key)!.pageId, 0)?.primitive.address).toBe(
    entry(0).address,
  )
  c.clear()
})

test('move picking suppression preserves pages and restores after every drag owner releases', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1)] })
  const page = [...c.pages.values()][0]!.mesh
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  const restore = c.suppressPicking('element_table')
  const restoreSecond = c.suppressPicking('element_table')
  expect(c.pick(ray)).toEqual([])
  restore()
  restore()
  expect(c.pick(ray)).toEqual([])
  restoreSecond()
  expect(c.pick(ray)[0]!.object.userData.subId).toBe(entry(0).address)
  expect([...c.pages.values()][0]!.mesh).toBe(page)
  c.clear()
})

test('BVH picking and outline proxies follow transient poses without releasing or rebuilding batches', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1)] })
  const page = [...c.pages.values()][0]!.mesh
  const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
  const hit = c.pick(ray)[0]!
  expect(hit.object.userData.subId).toBe(entry(0).address)
  expect(hit.object.userData.slotId).toBe('body')
  expect(hit.distance).toBeCloseTo(4.5)
  expect(c.outline(entry(0).address)).toEqual([hit.object])
  c.preview(entry(0).key, new Matrix4().makeTranslation(80, 0, 0))
  expect(c.pick(ray)).toHaveLength(0)
  ray.ray.origin.x = 80
  expect(c.pick(ray)[0]!.object.userData.subId).toBe(entry(0).address)
  expect([...c.pages.values()][0]!.mesh).toBe(page)
  expect(c.identity.slots.size).toBe(2)
  c.preview(entry(0).key, null)
  ray.ray.origin.x = 0
  expect(c.pick(ray)[0]!.distance).toBeCloseTo(4.5)
  c.storeys.get('level_a')!.visible = false
  expect(c.pick(ray)).toHaveLength(0)
  c.clear()
})

test('10k placements and 50k elements keep edits and drag work bounded', () => {
  for (const count of [10_000, 50_000]) {
    const c = compiler()
    const entries = Array.from({ length: count }, (_, i) => ({
      ...entry(i, (i % 100) / 4),
      nodeId: count === 50_000 ? `element_${i}` : 'element_table',
    }))
    c.apply({ revision, upsert: entries })
    expect(c.pages.size).toBe(Math.ceil(count / 512))
    const edits: number[] = [],
      drags: number[] = []
    for (let i = 0; i < 25; i++) {
      let start = process.threadCpuUsage()
      c.apply({
        revision,
        upsert: [{ ...entries[0]!, matrix: new Matrix4().makeTranslation(i / 100, 0, 0) }],
      })
      const editCpu = process.threadCpuUsage(start)
      edits.push((editCpu.user + editCpu.system) / 1000)
      expect(c.stats.rebuiltPages).toBeLessThanOrEqual(1)
      start = process.threadCpuUsage()
      c.preview(entries[0]!.key, new Matrix4().makeTranslation(1, 0, 0))
      const dragCpu = process.threadCpuUsage(start)
      drags.push((dragCpu.user + dragCpu.system) / 1000)
    }
    edits.sort((a, b) => a - b)
    drags.sort((a, b) => a - b)
    console.log(
      JSON.stringify({
        count,
        pages: c.pages.size,
        editP95CpuMs: edits[23],
        dragP95CpuMs: drags[23],
      }),
    )
    expect(edits[23]!).toBeLessThan(4)
    expect(drags[23]!).toBeLessThan(1)
    c.clear()
  }
}, 30_000)

test('invalid replacement leaves live pixels and identity unchanged; valid swaps retain an outlined proxy', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0)] })
  const proxy = c.outline(entry(0).address)[0]!
  const page = [...c.pages.values()][0]!.mesh
  expect(() =>
    c.apply({
      revision,
      upsert: [{ ...entry(0), part: { ...part, normals: new Float32Array(1) } }],
    }),
  ).toThrow('Invalid compiler')
  expect([...c.pages.values()][0]!.mesh).toBe(page)
  expect(c.outline(entry(0).address)[0]).toBe(proxy)
  c.apply({ revision, upsert: [entry(0, 2)] })
  expect(c.outline(entry(0).address)[0]).toBe(proxy)
  expect(proxy.matrixWorld.elements[12]).toBe(2)
  c.clear()
})

test('unique shapes use one merged draw per material page and matrix-only updates during drag', () => {
  const c = compiler()
  c.apply({
    revision,
    upsert: Array.from({ length: 1024 }, (_, i) => ({
      ...entry(i, (i % 64) / 3),
      geometryHash: `unique-${i}`,
    })),
  })
  expect(c.pages.size).toBe(2)
  const slot = c.identity.slots.get(entry(0).key)!
  const page = c.pages.get(slot.pageId)!
  expect(page.mesh.userData.compilerMerged).toBe(true)
  expect(page.mesh).not.toBeInstanceOf(BatchedMesh)
  expect(page.mesh.geometry.getAttribute('pascalEntity').getX(part.positions.length / 3)).toBe(1)
  const original = page.mesh.geometry.index!.array.slice()
  const before = c.identity.slots.size
  c.preview(entry(0).key, new Matrix4().makeTranslation(40, 0, 0))
  const indexVersion = page.mesh.geometry.index!.version
  c.preview(entry(0).key, new Matrix4().makeTranslation(41, 0, 0))
  expect(page.mesh.geometry.index!.version).toBe(indexVersion)
  expect(c.identity.slots.size).toBe(before)
  expect(c.pages.size).toBe(2)
  c.preview(entry(0).key, null)
  expect(page.mesh.geometry.index!.array).toEqual(original)
  c.clear()
})
