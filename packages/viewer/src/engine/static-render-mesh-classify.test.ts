import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  type BufferGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  type Mesh,
  MeshStandardMaterial,
  type Object3D,
  Scene,
  Vector3,
} from 'three'
import { StaticRenderScene } from './static-render-scene'

/** Triangles of a merged mesh that face the way their normals point, and that do not. */
function facing({ geometry, matrixWorld }: Mesh): [outward: number, inward: number] {
  // Three takes the front of a whole mesh from its own matrix.
  const front = matrixWorld.determinant() < 0 ? -1 : 1
  const { index } = geometry
  const { position, normal } = geometry.attributes
  const count: [number, number] = [0, 0]
  for (let i = 0; i < index!.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((corner) =>
      new Vector3().fromBufferAttribute(position!, index!.getX(i + corner)),
    ) as [Vector3, Vector3, Vector3]
    const face = b.sub(a).cross(c.sub(a)).multiplyScalar(front)
    const drawn = new Vector3().fromBufferAttribute(normal!, index!.getX(i))
    count[face.dot(drawn) > 0 ? 0 : 1]++
  }
  return count
}

/** What the static scene draws of one instanced source, whose parent and instances may mirror it. */
function drawn(geometry: BufferGeometry, parent: number, instances: number[]): Mesh[] {
  const [scene, level] = [new Scene(), new Group()]
  level.userData.kind = 'level'
  level.scale.x = parent
  const source = new InstancedMesh(geometry, new MeshStandardMaterial(), instances.length)
  for (const [i, x] of instances.entries())
    source.setMatrixAt(i, new Matrix4().makeScale(x, 1, 1).setPosition(3 * i, 0, 0))
  scene.add(level.add(source))
  const baked = StaticRenderScene.create(true)!
  const ready = baked.prepare(scene, {
    presented: true,
    hasDirtyHydration: false,
    bypass: false,
    moving: true,
    walkActive: true,
    shadowsEnabled: false,
    guard: {
      nodesRef: {},
      geometryRevision: 1,
      hasDirtyNodes: false,
      interactiveBypass: false,
      sectionActive: false,
      walkthroughMode: true,
      shadowOnlyLevels: new Set<Object3D>(),
    },
  })
  expect(ready).toBe(true)
  let meshes: Mesh[] = []
  baked.render(
    scene,
    () => {
      meshes = scene.children.filter((child): child is Mesh => 'isMesh' in child)
    },
    false,
  )
  return meshes
}

const box = new BoxGeometry()
for (const [name, geometry] of [
  ['indexed', box],
  ['unindexed', box.toNonIndexed()],
] as const)
  test(`merged instances face outward whether their parent, some of them or both are mirrored (${name})`, () => {
    for (const parent of [1, -1])
      for (const instances of [
        [1, 1],
        [-1, -1],
        [1, -1],
      ]) {
        const meshes = drawn(geometry, parent, instances)
        expect(meshes.map((mesh) => mesh.name)).toEqual(['phase6-baked-static'])
        expect([parent, instances, facing(meshes[0]!)]).toEqual([parent, instances, [24, 0]])
      }
  })
