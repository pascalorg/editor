import { expect, test } from 'bun:test'
import { DoorNode, sceneRegistry, useScene, WindowNode } from '@pascal-app/core'
import { DocumentWorkerPool, SceneDocument } from '@pascal-app/core/document'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Raycaster,
  StaticDrawUsage,
  Vector3,
} from 'three'
import { connectGeometryWorkers } from '../../lib/geometry-workers'
import { buildDoorPreviewMesh } from '../../systems/door/door-system'
import { buildWindowPreviewMesh } from '../../systems/window/window-system'
import { COMPILER_CELL_SIZE } from './cell-grid'
import { buildPageWorkerResult, type PageWorkerOutput, type PageWorkerRequest } from './page-worker'
import { RenderCompiler } from './render-compiler'
import { compiledSceneGeometry, trackCompiledGeometry } from './scene-geometry'
import type { CompilerPrimitive } from './types'

const box = new BoxGeometry(1, 1, 1)
const material = new MeshStandardMaterial()
function primitive(x: number, hash = 'box'): CompilerPrimitive {
  return {
    key: String(x),
    address: `element_box#${x}`,
    nodeId: 'element_box',
    storeyId: 'level_worker',
    material,
    matrix: new Matrix4().makeTranslation(x, 0, 0),
    geometryHash: hash,
    part: {
      partId: 'body',
      materialSlot: 'body',
      positions: box.attributes.position!.array as Float32Array,
      normals: box.attributes.normal!.array as Float32Array,
      indices: box.index!.array as Uint16Array,
      bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
    },
  }
}
function pool(document: SceneDocument) {
  return new DocumentWorkerPool<PageWorkerRequest, PageWorkerOutput>(
    document,
    () => new Worker(new URL('../../systems/geometry/legacy.worker.ts', import.meta.url)),
    2,
  )
}

test('mixed page attributes preserve authored channels and fill absent UVs and vertex colors', () => {
  const bare = primitive(0)
  const mapped = primitive(1)
  const complete = primitive(2)
  const count = bare.part.positions.length / 3
  const uvs = box.getAttribute('uv').array as Float32Array
  mapped.part = { ...mapped.part, uvs }
  complete.part = {
    ...complete.part,
    uvs,
    uvs2: new Float32Array(count * 2).fill(0.25),
    colors: new Float32Array(count * 3).fill(0.5),
  }
  const { merged } = buildPageWorkerResult({
    kind: 'merge',
    origin: [0, 0, 0],
    entries: [bare, mapped, complete].map(({ key, part, matrix }) => ({
      key,
      part,
      matrix: matrix.toArray(),
    })),
  })
  const { uv, uv2, color } = merged!.attributes
  expect(uv!.array.slice(0, 2 * count)).toEqual(new Float32Array(2 * count))
  expect(uv2!.array.slice(2 * count, 4 * count)).toEqual(uvs)
  expect(uv2!.array.slice(4 * count)).toEqual(complete.part.uvs2!)
  expect(color!.array.slice(0, 6 * count)).toEqual(new Float32Array(6 * count).fill(1))
  expect(color!.array.slice(6 * count)).toEqual(complete.part.colors!)
  expect(merged!.ranges.map(([, r]) => r.start)).toEqual([0, 36, 72])
  expect(bare.part.uvs).toBeUndefined()
})

test('worker merged pages and cached BVHs preserve long-building picking, previews and precision', async () => {
  const document = new SceneDocument({
    ...familyVersionFields(),
    nodes: {},
    rootNodeIds: [],
    collections: {},
    materials: {},
    installedPlugins: [],
  })
  const workers = pool(document)
  const compiler = new RenderCompiler(new Group())
  compiler.workers = workers
  compiler.connectRegistry(sceneRegistry)
  trackCompiledGeometry(compiler, true)
  compiler.expectRevision(document.revision())
  try {
    await compiler.applyAsync({
      revision: document.revision(),
      upsert: [primitive(1000.00001), primitive(1002.00001)],
    })
    expect(compiler.outline('element_box')[0]!.matrixWorld.elements[12]).toBeCloseTo(1000.00001, 5)
    expect(sceneRegistry.nodes.get('element_box')!.getWorldPosition(new Vector3()).x).toBeCloseTo(
      1000.00001,
      5,
    )
    const page = [...compiler.pages.values()][0]!
    const origin = Math.floor(1000 / COMPILER_CELL_SIZE) * COMPILER_CELL_SIZE
    expect(page.cell.group.position.x).toBe(origin)
    const matrix = new Matrix4()
    expect(page.mesh).toBeInstanceOf(InstancedMesh)
    const draw = page.mesh as InstancedMesh
    expect(draw.instanceMatrix.usage).toBe(StaticDrawUsage)
    expect(draw.count).toBe(2)
    expect(draw.boundingBox!.min.x).toBeCloseTo(1000.00001 - origin - 0.5, 5)
    expect(draw.boundingBox!.max.x).toBeCloseTo(1002.00001 - origin + 0.5, 5)
    draw.getMatrixAt(0, matrix)
    expect(matrix.elements[12]).toBeCloseTo(1000.00001 - origin, 5)
    const ray = new Raycaster(new Vector3(1000.00001, 0, 5), new Vector3(0, 0, -1))
    expect(compiler.pick(ray)[0]?.object.userData.subId).toBe('element_box#1000.00001')
    compiler.preview('1000.00001', new Matrix4().makeTranslation(1004, 0, 0))
    expect(compiler.pick(ray)).toHaveLength(0)
    compiler.preview('1000.00001', null)
    await compiler.applyAsync({
      revision: document.revision(),
      remove: ['1000.00001', '1002.00001'],
      upsert: [primitive(1000.00001, 'unique-a'), primitive(1002.00001, 'unique-b')],
    })
    const merged = [...compiler.pages.values()][0]!
    expect(merged.mesh.constructor).toBe(Mesh)
    expect(merged.ranges?.size).toBe(2)
    expect(merged.mesh.geometry.attributes.position!.getX(0)).toBeLessThan(COMPILER_CELL_SIZE)
    expect(compiler.pick(ray)[0]?.object.userData.subId).toBe('element_box#1000.00001')
    const proxy = compiler.outline('element_box#1000.00001')[0]!
    const paint = new MeshStandardMaterial({ color: '#ff0000' })
    proxy.material = paint
    const painted = merged.cell.group.children.find(
      (object) => object instanceof Mesh && object.material === paint,
    )!
    painted.updateWorldMatrix(true, false)
    expect(painted.matrix.elements[12]).toBeCloseTo(1000.00001 - origin, 5)
    expect(painted.matrixWorld.elements[12]).toBeCloseTo(1000.00001, 5)
    const roots = compiledSceneGeometry(compiler.root)
    expect(roots).toHaveLength(1)
    const exportedBounds = new Box3().setFromObject(roots[0]!)
    expect(exportedBounds.min.x).toBeCloseTo(999.50001, 5)
    expect(exportedBounds.max.x).toBeCloseTo(1002.50001, 5)
    proxy.material = material
    paint.dispose()
  } finally {
    trackCompiledGeometry(compiler, false)
    compiler.clear()
    workers.dispose()
  }
})

test('door and window ghosts build synchronously with connected workers', () => {
  const service = connectGeometryWorkers(useScene.document)
  try {
    for (const mesh of [
      buildDoorPreviewMesh(DoorNode.parse({ id: 'door_ghost' })),
      buildWindowPreviewMesh(WindowNode.parse({ id: 'window_ghost' })),
    ]) {
      expect(mesh.children.length).toBeGreaterThan(0)
    }
    expect(service.pool.pending).toBe(0)
  } finally {
    service.dispose()
  }
})

test('compiler preserves picking when worker construction fails', async () => {
  const document = new SceneDocument()
  const workers = new DocumentWorkerPool<PageWorkerRequest, PageWorkerOutput>(document, () => {
    throw new Error('CSP')
  })
  const compiler = new RenderCompiler(new Group())
  compiler.workers = workers
  compiler.expectRevision(document.revision())
  try {
    expect(
      await compiler.applyAsync({ revision: document.revision(), upsert: [primitive(1000)] }),
    ).toBe(true)
    expect(compiler.outline('element_box')[0]!.matrixWorld.elements[12]).toBe(1000)
    expect(
      compiler.pick(new Raycaster(new Vector3(1000, 0, 5), new Vector3(0, 0, -1)))[0]?.object
        .userData.subId,
    ).toBe('element_box#1000')
  } finally {
    compiler.clear()
    workers.dispose()
  }
})

test('a revision superseded during uploads publishes no partial pages', async () => {
  const document = new SceneDocument()
  const workers = pool(document)
  const compiler = new RenderCompiler(new Group())
  compiler.workers = workers
  compiler.expectRevision(document.revision())
  let yielded = false
  try {
    const entries = [primitive(0, 'large'), primitive(1000, 'large')].map((entry) => {
      const positions = new Float32Array(300_000)
      positions.set(entry.part.positions)
      const normals = new Float32Array(positions.length)
      normals.set(entry.part.normals!)
      return { ...entry, part: { ...entry.part, positions, normals } }
    })
    const applied = await compiler.applyAsync(
      { revision: document.revision(), upsert: entries },
      async () => {
        yielded = true
        expect(compiler.identity.slots.size).toBe(0)
        compiler.expectRevision({ epoch: 'replacement', sequence: 0 })
      },
    )
    expect(yielded).toBe(true)
    expect(applied).toBe(false)
    expect(compiler.identity.slots.size).toBe(0)
    expect(compiler.pages.size).toBe(0)
  } finally {
    compiler.clear()
    workers.dispose()
  }
})

test('a publish that throws midway leaves no disposed page in the scene', async () => {
  const document = new SceneDocument()
  const workers = pool(document)
  const root = new Group()
  const compiler = new RenderCompiler(root)
  compiler.workers = workers
  compiler.expectRevision(document.revision())
  let throws = 1
  // Stand-ins are added during publication, after the page meshes are already live.
  root.addEventListener('childadded', ({ child }) => {
    if (child.userData.compilerStandIn && throws-- > 0) throw new Error('scene observer failed')
  })
  try {
    // The instance buffers of the published page must survive observer failure.
    const applied = await compiler.applyAsync({
      revision: document.revision(),
      upsert: [primitive(0), primitive(1)],
    })
    expect(applied).toBe(true)
    expect(compiler.identity.slots.size).toBe(2)
    for (const key of ['0', '1'])
      expect(() => compiler.preview(key, new Matrix4().makeTranslation(5, 0, 0))).not.toThrow()
  } finally {
    compiler.clear()
    workers.dispose()
  }
})

test('instance pages compact visible slots and preserve picking, ownership and borrowed shapes', () => {
  const compiler = new RenderCompiler(new Group())
  const revision = { epoch: 'instances', sequence: 0 }
  compiler.expectRevision(revision)
  const entries = [0, 2, 4, COMPILER_CELL_SIZE + 1].map((x) => ({
    ...primitive(x),
    nodeId: `n${x}`,
  }))
  compiler.apply({ revision, upsert: entries })
  const page = compiler.pages.get(compiler.identity.slots.get('0')!.pageId)!
  const mesh = page.mesh as InstancedMesh
  expect(mesh).toBeInstanceOf(InstancedMesh)
  let disposed = 0,
    shapes = 0
  mesh.addEventListener('dispose', () => disposed++)
  mesh.geometry.addEventListener('dispose', () => shapes++)
  const checkSlots = () => {
    for (let i = 0; i < mesh.count; i++) {
      const slot = compiler.identity.fromGpu(page.id, i)!
      expect(slot.instanceId).toBe(i)
      expect(mesh.userData.subIds[i]).toBe(slot.primitive.address)
      expect(mesh.userData.instanceOwners[i].nodeId).toBe(slot.primitive.nodeId)
      expect(mesh.getMatrixAt(i, new Matrix4()).elements[12]).toBe(
        slot.primitive.matrix.elements[12],
      )
    }
  }
  try {
    checkSlots()
    const before = mesh.instanceMatrix.version
    compiler.setVisibility('node', 'n0', { visible: false })
    expect(mesh.count).toBe(2)
    expect(mesh.instanceMatrix.version).toBeGreaterThan(before)
    checkSlots()
    const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
    expect(compiler.pick(ray)).toHaveLength(0)
    compiler.setVisibility('node', 'n0', { visible: true })
    expect(mesh.count).toBe(3)
    expect(compiler.pick(ray)[0]?.object.userData.subId).toBe('element_box#0')
    checkSlots()
    compiler.apply({ revision, remove: ['0', '2', '4'], upsert: [] })
    expect(disposed).toBe(1)
    expect(shapes).toBe(0)
  } finally {
    compiler.clear()
  }
  expect(disposed).toBe(1)
  expect(shapes).toBe(1)
})

test('mixed repeated geometries still share a heterogeneous page', () => {
  const compiler = new RenderCompiler(new Group())
  const revision = { epoch: 'mixed', sequence: 0 }
  compiler.expectRevision(revision)
  try {
    compiler.apply({
      revision,
      upsert: [primitive(1), primitive(2), primitive(3, 'b'), primitive(4, 'b')],
    })
    expect(compiler.pages.size).toBe(1)
    expect([...compiler.pages.values()][0]!.mesh).toBeInstanceOf(BatchedMesh)
  } finally {
    compiler.clear()
  }
})

test('reflected pages keep positive instance transforms and cell-local bounds through a preview', () => {
  const compiler = new RenderCompiler(new Group())
  const revision = { epoch: 'mirrored', sequence: 0 }
  compiler.expectRevision(revision)
  const mirror = new Matrix4().makeScale(-1, 1, 1)
  const entries = [1, 3].map((x) => primitive(COMPILER_CELL_SIZE + x))
  for (const entry of entries) entry.matrix.multiply(mirror)
  try {
    compiler.apply({ revision, upsert: entries })
    const page = [...compiler.pages.values()][0]!
    const mesh = page.mesh as InstancedMesh
    expect(mesh).toBeInstanceOf(InstancedMesh)
    expect(mesh.matrix.determinant()).toBeLessThan(0)
    const check = (x: number) => {
      const pose = mesh.getMatrixAt(0, new Matrix4())
      expect(pose.determinant()).toBeGreaterThan(0)
      expect(pose.premultiply(mesh.matrix).elements[12]).toBeCloseTo(x)
      const point = new Vector3(x + 0.5, 0.5, 0.5).applyMatrix4(mesh.matrix.clone().invert())
      expect(mesh.boundingBox!.containsPoint(point)).toBe(true)
      expect(mesh.boundingSphere!.distanceToPoint(point)).toBeLessThan(1e-10)
    }
    check(1)
    compiler.preview(
      entries[0]!.key,
      new Matrix4().makeTranslation(COMPILER_CELL_SIZE + 20, 0, 0).multiply(mirror),
    )
    check(20)
    compiler.preview(entries[0]!.key, null)
    check(1)
    expect(mesh.boundingBox!.min.x).toBeCloseTo(-3.5)
  } finally {
    compiler.clear()
  }
})
