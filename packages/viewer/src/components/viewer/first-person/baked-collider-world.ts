import {
  Box3,
  BoxGeometry,
  type BufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  type InterleavedBufferAttribute,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Vector3,
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import { acceleratedRaycast, computeBoundsTree, disposeBoundsTree } from 'three-mesh-bvh'
import { BATCHED_LAYER, SCENE_LAYER } from '../../../lib/layers'
import type { GroundHole } from './ground-hole-rims'
import { cutGroundCollider } from './ground-holes'
import type { BakedGroundOpening } from './ground-openings'

// Kinds that must not block the player: room helpers, the spawn marker, the
// ceiling/roof shell (you walk under them), and door/window leaves — excluding
// the latter lets you pass any doorway whether the leaf is open or shut (the
// wall already has the opening cut into its baked geometry).
const COLLIDER_EXCLUDED_KINDS = new Set(['zone', 'spawn', 'ceiling', 'roof', 'door', 'window'])

const colliderMaterial = new MeshBasicMaterial({ visible: false })

/** `shells` are the ceilings and roofs: walked under, seen, and no obstacle but to who grows. */
export type GlbColliderWorld = { mesh: Mesh; shells: Mesh[]; minY: number; dispose: () => void }

/** Effective visibility — an invisible ancestor hides the whole subtree. */
function isEffectivelyVisible(object: Object3D) {
  let current: Object3D | null = object
  while (current) {
    if (!current.visible) return false
    current = current.parent
  }
  return true
}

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

const FALLBACK_THICKNESS = 0.08
const GROUND_MIN = 2000
/** A floor within a millimetre of the ground is the ground. */
const GROUND_TOLERANCE = 1e-3

/** Where the artifact is dug into the ground and has a floor there, below `groundY`. */
function groundHolesBelow(scene: Object3D, groundY: number): GroundHole[] {
  const holes: GroundHole[] = []
  scene.traverse((object) => {
    const openings = object.userData.groundOpenings as BakedGroundOpening[] | undefined
    if (!openings || !isEffectivelyVisible(object)) return
    for (const opening of openings) {
      const outline = opening.map((at) => new Vector3(...at).applyMatrix4(object.matrixWorld))
      if (outline.some(({ y }) => y < groundY - GROUND_TOLERANCE))
        holes.push({ ring: outline.map(({ x, z }) => [x, z]) })
    }
  })
  return holes
}

/** A thin position-only floor box whose top face sits at `topY`, open over `holes`. */
function boxFloorGeometry(
  cx: number,
  topY: number,
  cz: number,
  size: number,
  holes: readonly GroundHole[],
): BufferGeometry {
  const box = new BoxGeometry(size, FALLBACK_THICKNESS, size).toNonIndexed()
  box.applyMatrix4(new Matrix4().makeTranslation(cx, topY - FALLBACK_THICKNESS / 2, cz))
  const floor = cutGroundCollider(box, holes)
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', floor.getAttribute('position'))
  return geometry
}

// Fallback ground so the player never falls into the void: a single large
// ground plane at the lowest level (level 0). Upper levels rely on their own
// baked slabs — a slab-less upper floor lets you fall down to the ground, which
// the ground plane catches. It is open over a ramp or a pool, whose own floor is
// walked on there. (Mirrors the live walkthrough's site ground.)
function addFallbackFloors(scene: Object3D, geometries: BufferGeometry[]) {
  const sceneBounds = new Box3()
  for (const geometry of geometries) {
    geometry.computeBoundingBox()
    if (geometry.boundingBox) sceneBounds.union(geometry.boundingBox)
  }

  const center = new Vector3()
  const levelPos = new Vector3()
  let lowestLevelY = Number.POSITIVE_INFINITY

  scene.traverse((object) => {
    if ((object.userData as { kind?: string }).kind !== 'level') return
    object.updateWorldMatrix(true, false)
    object.getWorldPosition(levelPos)
    lowestLevelY = Math.min(lowestLevelY, levelPos.y)
  })

  if (sceneBounds.isEmpty()) return
  sceneBounds.getCenter(center)
  const groundY = Number.isFinite(lowestLevelY) ? lowestLevelY : sceneBounds.min.y
  const holes = groundHolesBelow(scene, groundY)
  geometries.push(boxFloorGeometry(center.x, groundY, center.z, GROUND_MIN, holes))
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

  addFallbackFloors(scene, geometries)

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
