import {
  BatchedMesh,
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
} from 'three'
import { buildMergedChunk, getAttrSpecs, type MergeSource } from '../../engine/static-render-merge'
import { buildDynamicInstancedPool } from '../../engine/static-render-pools'
import { SCENE_LAYER } from '../layers'
import { hideFromScene, showInScene } from '../scene-visibility'

export function interleavedTriangle(): BufferGeometry {
  const buffer = new InterleavedBuffer(new Float32Array(36), 6)
  return new BufferGeometry()
    .setAttribute('position', new InterleavedBufferAttribute(buffer, 3, 0))
    .setAttribute('normal', new InterleavedBufferAttribute(buffer, 3, 3))
}

/** A storey nobody has seen, with one mesh for each way in which the viewer hides one. */
export function hiddenStorey({ scene }: { scene: Object3D }) {
  const paint = (name: string) => new MeshStandardMaterial({ name, alphaTest: 0.1 })
  const storey = new Group()
  storey.visible = false
  const mesh = new Mesh(interleavedTriangle(), paint('hidden storey'))
  mesh.receiveShadow = true
  const pane = new Mesh(new BoxGeometry(), paint('hidden pane'))
  Object.assign(pane.material, { transparent: true, side: DoubleSide, forceSinglePass: false })
  storey.add(mesh, pane)
  const instanced = new InstancedMesh(new BoxGeometry(), paint('no instances'), 2)
  for (const i of [0, 1]) instanced.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0))
  instanced.count = 0
  const batch = new BatchedMesh(1, 100, 200, paint('empty page'))
  const box = batch.addInstance(batch.addGeometry(new BoxGeometry()))
  batch.setVisibleAt(box, false)
  // The compiler takes the pages of a hidden storey off every layer, and tells nobody.
  batch.layers.mask = 0
  batch.userData.compilerPage = true
  const culled = new Mesh(new BoxGeometry(), paint('culled'))
  hideFromScene(culled, 'distance-cull')
  const standIn = new Group()
  standIn.userData.compilerStandIn = true
  const part = new Mesh(new BoxGeometry(), paint('part'))
  part.userData.compilerProxy = true
  standIn.add(part)
  for (const method of ['traverse', 'updateWorldMatrix', 'updateMatrixWorld'] as const)
    standIn[method] = () => {
      throw new Error('This makes the proxies.')
    }
  const objects = [storey, mesh, pane, instanced, batch, culled]
  for (const object of objects) object.updateMatrixWorld(true)
  storey.add(instanced)
  scene.add(storey, batch, culled)
  return {
    objects,
    standIn,
    show() {
      storey.visible = true
      instanced.count = 2
      batch.setVisibleAt(box, true)
      batch.layers.set(SCENE_LAYER)
      showInScene(culled, 'distance-cull')
    },
  }
}

/** A hidden storey with a mirrored mesh and its copy, and what the viewer bakes it into. */
export function bakedStorey(scene: Object3D) {
  const material = new MeshStandardMaterial({ alphaTest: 0.2 })
  const geometry = new BoxGeometry(1, 1, 1, 24, 24, 24)
  // Packed normals, which a merge unpacks.
  const { normal } = geometry.attributes
  geometry.setAttribute(
    'normal',
    new BufferAttribute(new Int8Array(normal!.array.map((value) => value * 127)), 3, true),
  )
  const storey = new Group()
  storey.visible = false
  const source = new Mesh(geometry, material)
  source.castShadow = source.receiveShadow = true
  source.scale.x = -1
  const copy = source.clone()
  storey.add(source, copy)
  scene.add(storey)
  storey.updateMatrixWorld(true)
  const flags = { castShadow: true, receiveShadow: true, layerMask: 1, renderOrder: 0 }
  const { matrixWorld: world } = source
  const part = {
    geometry,
    matrix: world,
    start: 0,
    count: geometry.index!.count,
    detNegative: true,
    fullGeometry: true,
  } as MergeSource
  return {
    source,
    copy,
    bake() {
      const merged = buildMergedChunk(
        { material, attrs: getAttrSpecs(geometry)!, gate: null, ...flags } as never,
        [part],
        geometry.attributes.position!.count,
        part.count,
        [null],
      )
      const { mesh: pooled } = buildDynamicInstancedPool(
        geometry,
        material,
        [source, copy].map(() => ({ levelId: null, world })),
        { ...flags, mirrored: true, clipped: false },
      )
      return [merged, pooled]
    },
  }
}
