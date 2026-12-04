import { expect, test } from 'bun:test'
import {
  buildWallFinishLayout,
  calculateLevelMiters,
  DoorNode,
  getOpeningWallPlacement,
  LevelNode,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { DocumentWorkerPool, SceneDocument } from '@pascal-app/core/document'
import { geometryBufferHash } from '@pascal-app/core/geometry'
import {
  type BatchedMesh,
  BoxGeometry,
  Group,
  Matrix4,
  MeshStandardMaterial,
  Raycaster,
  Vector3,
} from 'three'
import { workerBufferGeometry } from '../../lib/geometry-workers'
import {
  buildPlainDoorGeometry,
  resolveDoorGeometryDependencies,
} from '../../systems/door/door-recipe'
import type {
  LegacyWorkerOutput,
  LegacyWorkerRequest,
} from '../../systems/geometry/legacy-worker-protocol'
import { generateExtrudedWall } from '../../systems/wall/wall-geometry'
import {
  buildPlainWindowGeometry,
  resolveWindowGeometryDependencies,
} from '../../systems/window/window-recipe'
import { RenderCompiler } from './render-compiler'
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
  return new DocumentWorkerPool<LegacyWorkerRequest, LegacyWorkerOutput>(
    document,
    () => new Worker(new URL('../../systems/geometry/legacy.worker.ts', import.meta.url)),
    2,
  )
}

test('worker merged pages and cached BVHs preserve long-building picking, previews and precision', async () => {
  const document = new SceneDocument({
    nodes: {},
    rootNodeIds: [],
    collections: {},
    materials: {},
    installedPlugins: [],
  })
  const workers = pool(document)
  const compiler = new RenderCompiler(new Group())
  compiler.workers = workers
  compiler.expectRevision(document.revision())
  try {
    await compiler.applyAsync({
      revision: document.revision(),
      upsert: [primitive(1000.00001), primitive(1002.00001)],
    })
    const page = [...compiler.pages.values()][0]!
    expect(page.cell.group.position.x).toBe(992)
    const matrix = new Matrix4()
    ;(page.mesh as BatchedMesh).getMatrixAt(0, matrix)
    expect(matrix.elements[12]).toBeCloseTo(8.00001, 5)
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
    expect(merged.mesh.geometry.attributes.position!.getX(0)).toBeLessThan(32)
    expect(compiler.pick(ray)[0]?.object.userData.subId).toBe('element_box#1000.00001')
  } finally {
    compiler.clear()
    workers.dispose()
  }
})

test('legacy worker returns identical wall, opening, and collision buffers', async () => {
  const level = LevelNode.parse({ id: 'level_worker', height: 3, children: ['wall_worker'] })
  const wall = WallNode.parse({
    id: 'wall_worker',
    parentId: level.id,
    start: [0, 0],
    end: [5, 0],
    children: ['door_worker', 'window_worker'],
  })
  const door = DoorNode.parse({ id: 'door_worker', parentId: wall.id, position: [1, 1, 0] })
  const window = WindowNode.parse({ id: 'window_worker', parentId: wall.id, position: [3, 1.5, 0] })
  const nodes = { [level.id]: level, [wall.id]: wall, [door.id]: door, [window.id]: window }
  const document = new SceneDocument({
    nodes,
    rootNodeIds: [level.id],
    collections: {},
    materials: {},
    installedPlugins: [],
  })
  const workers = pool(document)
  try {
    for (const [node, builder] of [
      [door, buildPlainDoorGeometry],
      [window, buildPlainWindowGeometry],
    ] as const) {
      const result = await workers.run({ kind: 'opening', nodeId: node.id, deps: {} })
      const expected = builder({
        node: node as never,
        deps: {},
        detail: 'high',
        depsVersion: 'live',
      })
      expect(result.result?.geometryHash).toBe(expected.geometryHash)
      expect(result.result?.parts.map(geometryBufferHash)).toEqual(
        expected.parts.map(geometryBufferHash),
      )
      const prepared = await workers.run({ kind: 'prepare-opening', nodeId: node.id })
      const deps =
        node.type === 'door'
          ? resolveDoorGeometryDependencies(node, document.view().nodes)
          : resolveWindowGeometryDependencies(node, document.view().nodes)
      expect(prepared.opening?.deps).toEqual(deps)
      expect(prepared.opening?.placement).toEqual(
        getOpeningWallPlacement(wall, node, document.view().nodes),
      )
      expect(prepared.result?.geometryHash).toBe(
        builder({ node: node as never, deps, detail: 'high', depsVersion: 'live' }).geometryHash,
      )
    }
    expect((await workers.run({ kind: 'miters', nodeId: level.id })).miters).toEqual(
      calculateLevelMiters([wall]),
    )
    const support = {
      elevation: 0,
      baseElevation: 0,
      baseSegments: [{ start: 0, end: 1, elevation: 0 }],
    }
    const result = await workers.run({
      kind: 'wall',
      nodeId: wall.id,
      support,
      planeTop: 3,
      children: [door, window],
      finish: buildWallFinishLayout(wall, []),
    })
    const geometry = workerBufferGeometry(result.wall!)
    const expected = generateExtrudedWall(
      wall,
      [door, window],
      calculateLevelMiters([wall]),
      0,
      0,
      support.baseSegments,
      3,
      undefined,
      undefined,
      buildWallFinishLayout(wall, []),
      nodes,
      'deferred',
    )
    for (const [name, attribute] of Object.entries(expected.attributes))
      expect(geometry.attributes[name]!.array).toEqual(attribute.array)
    expect(geometry.index?.array).toEqual(expected.index?.array)
    expect(geometry.groups).toEqual(expected.groups)
    const collision = generateExtrudedWall(
      wall,
      [],
      calculateLevelMiters([wall]),
      0,
      0,
      support.baseSegments,
      3,
      undefined,
      undefined,
      undefined,
      nodes,
      'deferred',
    )
    for (const [name, attribute] of Object.entries(collision.attributes))
      expect(result.collision!.attributes[name]!.array).toEqual(attribute.array)
    expect(result.collision!.indices).toEqual(collision.index?.array)
    collision.dispose()
    geometry.dispose()
    expected.dispose()
  } finally {
    workers.dispose()
  }
})
