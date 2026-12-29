import { expect, test } from 'bun:test'
import {
  BatchedMesh,
  BoxGeometry,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Scene,
} from 'three'
import { bindSurfaceDepth, markSurfaceFinish, runsForeignCallback } from './surface-depth'

function finishOf(rank: number) {
  const material = new MeshStandardMaterial()
  markSurfaceFinish(material, rank)
  return material
}

const reversed = { reversedDepthBuffer: true }
const draw = (mesh: Mesh, scene: Scene, camera: PerspectiveCamera | OrthographicCamera) =>
  mesh.onBeforeRender(
    reversed as never,
    scene,
    camera,
    mesh.geometry,
    mesh.material as never,
    null as never,
  )

test('a finish takes the depth bias of the camera that draws it', () => {
  const material = finishOf(2)
  const mesh = new Mesh(new BoxGeometry(), material)
  bindSurfaceDepth(mesh, material)
  const scene = new Scene()
  draw(mesh, scene, new PerspectiveCamera())
  expect(material.polygonOffsetUnits).toBe(-96)
  draw(mesh, scene, new OrthographicCamera())
  expect(material.polygonOffsetUnits).toBe(-16)
})

test('a shadow pass inside a draw leaves the bias of that draw', () => {
  const material = finishOf(1)
  const mesh = new Mesh(new BoxGeometry(), material)
  bindSurfaceDepth(mesh, material)
  const scene = new Scene()
  draw(mesh, scene, new PerspectiveCamera())
  scene.overrideMaterial = new MeshBasicMaterial()
  draw(mesh, scene, new OrthographicCamera())
  expect(material.polygonOffsetUnits).toBe(-48)
  // Drawn with its own material all the same.
  material.allowOverride = false
  draw(mesh, scene, new OrthographicCamera())
  expect(material.polygonOffsetUnits).toBe(-8)
})

test('only the callback bound here is known, whatever it was bound over', () => {
  const finish = finishOf(1)
  const plain = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  bindSurfaceDepth(plain, plain.material)
  expect(plain.onBeforeRender).toBe(Mesh.prototype.onBeforeRender)
  expect(runsForeignCallback(plain)).toBe(false)

  const bound = new Mesh(new BoxGeometry(), [plain.material, finish])
  bindSurfaceDepth(bound, bound.material)
  bindSurfaceDepth(bound, bound.material)
  expect(runsForeignCallback(bound)).toBe(false)

  const ran: string[] = []
  const custom = new Mesh(new BoxGeometry(), finish)
  custom.onBeforeRender = () => ran.push('custom')
  expect(runsForeignCallback(custom)).toBe(true)
  bindSurfaceDepth(custom, finish)
  draw(custom, new Scene(), new PerspectiveCamera())
  expect(ran).toEqual(['custom'])
  expect(runsForeignCallback(custom)).toBe(true)

  // Three culls and sorts a batch from its callback.
  const batch = new BatchedMesh(1, 24, 36, finish)
  bindSurfaceDepth(batch, finish)
  expect(runsForeignCallback(batch)).toBe(true)
})
