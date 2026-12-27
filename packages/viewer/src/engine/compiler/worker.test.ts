import { expect, test } from 'bun:test'
import { DoorNode, sceneRegistry, useScene, WindowNode } from '@pascal-app/core'
import { DocumentWorkerPool, SceneDocument } from '@pascal-app/core/document'
import { familyVersionFields } from '@pascal-app/core/scene-migrations'
import {
  type BatchedMesh,
  Box3,
  BoxGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Raycaster,
  Vector3,
} from 'three'
import { connectGeometryWorkers } from '../../lib/geometry-workers'
import { buildDoorPreviewMesh } from '../../systems/door/door-system'
import { buildWindowPreviewMesh } from '../../systems/window/window-system'
import type { PageWorkerOutput, PageWorkerRequest } from './page-worker'
import { COMPILER_CELL_SIZE, RenderCompiler } from './render-compiler'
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
    ;(page.mesh as BatchedMesh).getMatrixAt(0, matrix)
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
    ;(painted as BatchedMesh).getMatrixAt(0, matrix)
    matrix.premultiply(painted.matrixWorld)
    expect(matrix.elements[12]).toBeCloseTo(1000.00001, 5)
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
    // Repeated geometry publishes a BatchedMesh page, which cannot be disposed twice.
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
