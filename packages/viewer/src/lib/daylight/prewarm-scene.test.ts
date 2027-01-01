import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  type BufferGeometry,
  InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Scene,
} from 'three'
import { ClippingGroup } from 'three/webgpu'
import { BATCHED_LAYER, OVERLAY_LAYER, SHADOW_ONLY_LAYER, scenePassLayers } from '../layers'
import { hideFromScene } from '../scene-visibility'
import { type DrawSource, drawSignature } from './prewarm-proxy'
import { DerivedDraws, meshDraws, sceneMeshes } from './prewarm-scene'
import { bakedStorey } from './prewarm-storey.fixture'

const passMask = scenePassLayers().mask
const box = (name = '') => {
  const mesh = new Mesh<BufferGeometry, MeshStandardMaterial>(
    new BoxGeometry(),
    new MeshStandardMaterial(),
  )
  mesh.name = name
  return mesh
}
const drawOf = (mesh: Mesh): DrawSource => ({
  object: mesh,
  geometry: mesh.geometry,
  material: mesh.material as MeshStandardMaterial,
  mask: mesh.layers.mask,
})
const names = (scene: Object3D) =>
  [...sceneMeshes(scene, passMask)].flatMap((entry) => (entry ? [entry.mesh.name] : []))

test('finds what the pass can come to draw, and nothing else', () => {
  const scene = new Scene()
  const overlay = box('overlay')
  overlay.layers.set(OVERLAY_LAYER)
  const replaced = box('replaced by a batch')
  hideFromScene(replaced, 'batched')
  expect(replaced.layers.isEnabled(BATCHED_LAYER)).toBe(true)
  const caster = box('only casts shadows')
  caster.userData.linkedTemplate = true
  caster.layers.set(SHADOW_ONLY_LAYER)
  const template = box('template of a storey')
  template.userData.linkedTemplate = true
  template.layers.mask = 0
  const isolated = box('isolated')
  hideFromScene(isolated, 'isolated')
  const clip = new ClippingGroup()
  clip.add(box('clipped'))
  scene.add(overlay, replaced, caster, template, isolated, clip)
  expect(names(scene)).toEqual(['template of a storey', 'isolated', 'clipped'])
  const clips = () => [...sceneMeshes(scene, passMask)].filter((entry) => entry?.clip === clip)
  expect(clips().length).toBe(1)
  clip.enabled = false
  expect(clips().length).toBe(0)
})

test('waits for the textures of a material, and leaves out what draws nothing', () => {
  const mesh = box()
  const entry = { mesh, mask: 1, clip: null }
  mesh.material.userData.pendingTextures = 1
  expect(meshDraws(entry)).toBeNull()
  mesh.material.userData.pendingTextures = 0
  expect(meshDraws(entry)?.length).toBe(1)
  mesh.material.visible = false
  expect(meshDraws(entry)).toEqual([])
})

test('foresees the merged and the pooled draw that a baked storey is made of', () => {
  const { source, copy, bake } = bakedStorey(new Scene())
  const [merged, pooled] = bake()
  const derived = new DerivedDraws()
  const signatures = (mesh: Mesh, baked = true) =>
    derived.of(drawOf(mesh), baked).map(drawSignature)
  expect(signatures(source, false)).toEqual([])
  // Nothing is pooled before there are two of it.
  expect(signatures(source)).toEqual([drawSignature(drawOf(merged!))])
  expect(signatures(source).length).toBe(1)
  expect(signatures(copy)).toEqual([merged, pooled].map((mesh) => drawSignature(drawOf(mesh!))))
  source.material.transparent = true
  expect(signatures(copy)).toEqual([])
})

test('tells the draws apart that Three compiles apart', () => {
  const mesh = box()
  const signature = (change: (mesh: Mesh<BufferGeometry, MeshStandardMaterial>) => void) => {
    const other = mesh.clone() as typeof mesh
    change(other)
    other.updateMatrixWorld(true)
    return drawSignature(drawOf(other))
  }
  const same = signature(() => {})
  expect(signature((other) => (other.geometry = new BoxGeometry(3, 2, 1, 4)))).toBe(same)
  const instanced = new InstancedMesh(mesh.geometry, mesh.material, 1)
  const others = [
    signature((other) => (other.material = mesh.material.clone())),
    signature((other) => other.scale.setX(-1)),
    signature((other) => (other.receiveShadow = true)),
    signature((other) => {
      other.geometry = mesh.geometry.clone()
      other.geometry.deleteAttribute('uv')
    }),
    drawSignature(drawOf(instanced)),
  ]
  expect(new Set([same, ...others]).size).toBe(6)
})
