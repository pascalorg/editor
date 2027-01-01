import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  Mesh,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
} from 'three'
import type { BundleGroup, WebGPURenderer } from 'three/webgpu'
import { bindSurfaceDepth, markSurfaceFinish } from '../lib/surface-depth'
import { RenderBundles } from './render-bundles'

type Item = {
  object: Mesh
  group: Mesh['geometry']['groups'][number] | null
  material: Mesh['material'] | undefined
  groupOrder: number
  z: number
  clippingContext: { cacheKey: string }
}

/** Projects `meshes` until their recordings are warm. Returns what is recorded and what is not. */
function project(meshes: Mesh[]) {
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  scene.add(...meshes)
  scene.updateMatrixWorld()
  const recorded = new Set<Mesh>()
  const pipeline = {
    pushRenderItem() {},
    finishRenderList(_list: unknown) {},
    project(group: BundleGroup) {
      for (const child of group.children as Mesh[]) recorded.add(child)
    },
  }
  const renderer = {
    backend: { beginBundle() {}, addBundle() {}, get: () => ({}) },
    drawingPipeline: pipeline,
    opaque: true,
    sortObjects: true,
    domElement: { width: 720, height: 480 },
    contextNode: { version: 0 },
    shadowMap: { enabled: true },
    getMRT: () => null,
    getRenderTarget: () => null,
    getRenderObjectFunction: () => null,
  } as unknown as WebGPURenderer
  const bundles = RenderBundles.create(renderer)!
  let native: Mesh[] = []
  for (let i = 0; i < 5; i++) {
    recorded.clear()
    const opaque = meshes.flatMap((object): Item[] => {
      const item = { object, groupOrder: 0, z: 0, clippingContext: { cacheKey: '' } }
      return Array.isArray(object.material)
        ? object.geometry.groups.map((group) => ({
            ...item,
            group,
            material: (object.material as MeshStandardMaterial[])[group.materialIndex!],
          }))
        : [{ ...item, group: null, material: object.material }]
    })
    bundles.begin(renderer, scene, camera, false)
    try {
      pipeline.finishRenderList({ scene, camera, opaque, bundles: [], lightsArray: [] })
    } finally {
      bundles.end(true)
    }
    native = opaque.map(({ object }) => object)
  }
  return { native, recorded: [...recorded] }
}

const geometry = new BoxGeometry()
const COUNT = 8
const meshesOf = (material: MeshStandardMaterial | MeshStandardMaterial[]) =>
  Array.from({ length: COUNT }, () => new Mesh(geometry, material))
function finishOf() {
  const material = new MeshStandardMaterial()
  markSurfaceFinish(material, 1)
  return material
}
const draw = (mesh: Mesh, material: MeshStandardMaterial, camera: object) =>
  mesh.onBeforeRender(
    { reversedDepthBuffer: true } as never,
    new Scene(),
    camera as never,
    geometry,
    material,
    null as never,
  )

test('the draws of a finish are recorded, and take the bias of the camera they are recorded for', () => {
  const finish = finishOf()
  const meshes = meshesOf(finish)
  for (const mesh of meshes) bindSurfaceDepth(mesh, finish)
  const { native, recorded } = project(meshes)
  expect(native).toHaveLength(0)
  expect(recorded).toEqual(expect.arrayContaining(meshes))

  const shared = [new MeshStandardMaterial(), finish]
  const grouped = meshesOf(shared)
  const runs = new BoxGeometry()
  for (const [i, group] of runs.groups.entries()) group.materialIndex = i % 2
  for (const mesh of grouped) {
    mesh.geometry = runs
    bindSurfaceDepth(mesh, shared)
  }
  const ranges = project(grouped)
  expect(ranges.native).toHaveLength(0)
  const leaves = ranges.recorded.filter((leaf) => leaf.material === finish)
  expect(leaves).toHaveLength(COUNT * 3)
  for (const leaf of leaves) {
    draw(leaf, finish, new OrthographicCamera())
    expect(finish.polygonOffsetUnits).toBe(-8)
    draw(leaf, finish, new PerspectiveCamera())
    expect(finish.polygonOffsetUnits).toBe(-48)
  }
})

test('a finish without its callback, another offset or an unknown callback stays native', () => {
  const finish = finishOf()
  const unbound = meshesOf(finish)
  expect(project(unbound).native).toEqual(unbound)

  const offset = meshesOf(new MeshStandardMaterial({ polygonOffset: true, polygonOffsetUnits: -1 }))
  expect(project(offset).native).toEqual(offset)

  const custom = meshesOf(finish)
  for (const mesh of custom) {
    mesh.onBeforeRender = () => {}
    bindSurfaceDepth(mesh, finish)
  }
  expect(project(custom).native).toEqual(custom)
})
