import {
  type BufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  type InterleavedBufferAttribute,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh'
import { BATCHED_LAYER, SCENE_LAYER } from '../../../lib/layers'
import { bakedGroundPlates, isEffectivelyVisible } from './baked-ground'

// Kinds that must not block the player: room helpers, the spawn marker, the
// ceiling/roof shell (you walk under them), and door/window leaves — excluding
// the latter lets you pass any doorway whether the leaf is open or shut (the
// wall already has the opening cut into its baked geometry).
const COLLIDER_EXCLUDED_KINDS = new Set(['zone', 'spawn', 'ceiling', 'roof', 'door', 'window'])

const colliderMaterial = new MeshBasicMaterial({ visible: false })

/** `shells` are the ceilings and roofs: walked under, seen, and no obstacle but to who grows. */
export type GlbColliderWorld = { mesh: Mesh; shells: Mesh[]; minY: number; dispose: () => void }

function kindOf(object: Object3D): string | undefined {
  let current: Object3D | null = object
  while (current) {
    const kind = (current.userData as { kind?: string }).kind
    if (kind) return kind
    current = current.parent
  }
  return undefined
}

// Coerce any position attribute (quantized/interleaved) to a plain Float32 one
// so mergeGeometries can combine geometries that don't share an array type.
function toFloat32Position(source: BufferAttribute | InterleavedBufferAttribute) {
  const array = new Float32Array(source.count * 3)
  for (let i = 0; i < source.count; i++) {
    array[i * 3] = source.getX(i)
    array[i * 3 + 1] = source.getY(i)
    array[i * 3 + 2] = source.getZ(i)
  }
  return new Float32BufferAttribute(array, 3)
}

/** Merge the baked GLB's walkable/blocking meshes into one BVH collider. */
export function buildGlbColliderWorld(scene: Object3D): GlbColliderWorld | null {
  scene.updateWorldMatrix(true, true)
  const geometries: BufferGeometry[] = []
  const shells: Mesh[] = []

  scene.traverse((object) => {
    const mesh = object as Mesh
    if (!mesh.isMesh) return
    // Zone fills live on a separate layer (and never collide). Merged originals sit on the
    // batched layer and still collide; their batches don't (each original keeps its kind rules).
    if (mesh.userData.glbBatch || mesh.userData.walkedThrough) return
    if (!mesh.layers.isEnabled(SCENE_LAYER) && !mesh.layers.isEnabled(BATCHED_LAYER)) return
    if (!isEffectivelyVisible(mesh)) return
    let ancestor: Object3D | null = mesh
    while (ancestor && !ancestor.userData.proceduralMotion) ancestor = ancestor.parent
    if (ancestor) return
    const kind = kindOf(mesh)
    if (kind === 'ceiling' || kind === 'roof') shells.push(mesh)
    if (kind && COLLIDER_EXCLUDED_KINDS.has(kind)) return
    const position = mesh.geometry?.getAttribute('position')
    if (!position || position.count < 3) return

    const geometry = new BufferGeometry()
    const source = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry
    geometry.setAttribute('position', toFloat32Position(source.getAttribute('position')))
    if (mesh.geometry.index) source.dispose()
    geometry.applyMatrix4(mesh.matrixWorld)
    geometries.push(geometry)
  })

  if (geometries.length === 0) return null

  geometries.push(...bakedGroundPlates(scene, geometries))

  const merged = mergeGeometries(geometries, false)
  for (const geometry of geometries) geometry.dispose()
  if (!merged || merged.getAttribute('position') == null) {
    merged?.dispose()
    return null
  }
  ;(merged as any).computeBoundsTree = computeBoundsTree
  ;(merged as any).disposeBoundsTree = disposeBoundsTree
  ;(merged as any).computeBoundsTree({ targetLeafSize: 12, strategy: 0 })
  merged.computeBoundingBox()

  const mesh = new Mesh(merged, colliderMaterial)
  mesh.raycast = acceleratedRaycast
  mesh.visible = true
  mesh.userData = {
    type: 'STATIC',
    friction: 0.8,
    restitution: 0.05,
    excludeFloatHit: false,
    excludeCollisionCheck: false,
  }
  mesh.updateMatrixWorld(true)

  return {
    mesh,
    shells,
    minY: merged.boundingBox?.min.y ?? 0,
    dispose: () => {
      ;(merged as any).disposeBoundsTree?.()
      merged.dispose()
    },
  }
}
