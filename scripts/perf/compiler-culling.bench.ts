/** GPU-free submitted draws/triangles: bun scripts/perf/compiler-culling.bench.ts */
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  DirectionalLight,
  Frustum,
  Group,
  Matrix4,
  MeshStandardMaterial,
  OrthographicCamera,
  Vector3,
} from 'three'
import { RenderCompiler } from '../../packages/viewer/src/engine/compiler/render-compiler'
import { clampShadowToView } from '../../packages/viewer/src/lib/visible-shadow-bounds'

const geometry = new BoxGeometry(1, 1, 1)
const material = new MeshStandardMaterial()
const part: PlainMeshPart = {
  partId: 'body',
  materialSlot: 'body',
  castShadow: true,
  receiveShadow: true,
  positions: geometry.attributes.position!.array as Float32Array,
  normals: geometry.attributes.normal!.array as Float32Array,
  indices: geometry.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
}
for (const [name, count, columns] of [
  ['multi-storey-50k', 50_000, 100],
  ['long-1000m', 50_000, 500],
] as const) {
  const compiler = new RenderCompiler(new Group())
  const revision = { epoch: name, sequence: 0 }
  compiler.expectRevision(revision)
  compiler.apply({
    revision,
    upsert: Array.from({ length: count }, (_, i) => ({
      key: `element_${i}`,
      address: `element_${i}`,
      nodeId: `element_${i}`,
      storeyId: `level_${Math.floor(i / (count / 5))}`,
      part:
        i % 5 === 0
          ? {
              ...part,
              positions: part.positions.map((value, axis) =>
                axis % 3 === 0 ? value * (1 + i / count) : value,
              ),
              bounds: [-0.5 * (1 + i / count), -0.5, -0.5, 0.5 * (1 + i / count), 0.5, 0.5],
            }
          : part,
      geometryHash: i % 5 === 0 ? `box-${i}` : 'box',
      material,
      matrix: new Matrix4().makeTranslation(
        (i % columns) * 2,
        Math.floor(i / (count / 5)) * 3,
        (Math.floor(i / columns) % (count / 5 / columns)) * 2,
      ),
    })),
  })
  compiler.root.updateMatrixWorld(true)
  const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 50)
  camera.position.set(10, 10, 30)
  camera.lookAt(10, 5, 10)
  camera.updateMatrixWorld(true)
  const light = new DirectionalLight()
  light.castShadow = true
  light.shadow.mapSize.set(2048, 2048)
  const sceneBounds = new Box3(
    new Vector3(-1, -1, -1),
    new Vector3(columns * 2, 14, (count / 5 / columns) * 2),
  )
  const countPass = (eye: typeof camera, enabled: boolean, instanceCulling = true) => {
    const frustum = new Frustum().setFromProjectionMatrix(
      new Matrix4().multiplyMatrices(eye.projectionMatrix, eye.matrixWorldInverse),
    )
    let pageVisits = 0,
      draws = 0,
      triangles = 0,
      cells = 0
    for (const cell of compiler.cells.values()) {
      if (!cell.group.visible || !cell.group.parent!.visible) continue
      cells++
      for (const id of cell.pages) {
        const mesh = compiler.pages.get(id)!.mesh
        if (enabled && !frustum.intersectsObject(mesh)) continue
        pageVisits++
        if (!(mesh instanceof BatchedMesh)) {
          draws++
          triangles += (mesh.geometry.index?.count ?? mesh.geometry.attributes.position!.count) / 3
          continue
        }
        mesh.perObjectFrustumCulled = instanceCulling
        mesh.onBeforeRender({} as never, {} as never, eye, mesh.geometry, material, null as never)
        const submitted = mesh as unknown as {
          _multiDrawCount: number
          _multiDrawCounts: Int32Array
        }
        if (submitted._multiDrawCount) draws++
        for (let i = 0; i < submitted._multiDrawCount; i++)
          triangles += submitted._multiDrawCounts[i]! / 3
      }
    }
    return { cells, pageVisits, draws, triangles }
  }
  // Baseline retained native per-instance culling but submitted every page and fit all casters.
  const baselineScene = countPass(camera, false)
  light.position.set(columns, columns * 2, columns)
  light.target.position.set(columns, 0, 0)
  Object.assign(light.shadow.camera, {
    left: -columns * 3,
    right: columns * 3,
    top: columns * 3,
    bottom: -columns * 3,
    near: 0.1,
    far: columns * 8,
  })
  light.shadow.camera.updateProjectionMatrix()
  light.updateMatrixWorld(true)
  light.target.updateMatrixWorld(true)
  light.shadow.updateMatrices(light)
  const baselineShadow = countPass(light.shadow.camera, false)
  const fitStart = performance.now()
  clampShadowToView(light, camera, sceneBounds, new Vector3(-1, 2, 1).normalize())
  const fitMs = performance.now() - fitStart
  light.shadow.updateMatrices(light)
  const start = performance.now()
  const after = compiler.renderCulled(camera, [light], () => ({
    scene: countPass(camera, true),
    shadow: countPass(light.shadow.camera, true),
  }))
  const countMs = performance.now() - start
  const withoutInstanceCulling = compiler.renderCulled(camera, [light], () =>
    countPass(camera, true, false),
  )
  console.log(
    JSON.stringify({
      name,
      count,
      pages: compiler.pages.size,
      before: { scene: baselineScene, shadow: baselineShadow },
      after,
      withoutInstanceCulling,
      fitMs,
      countMs,
    }),
  )
  compiler.clear()
}
