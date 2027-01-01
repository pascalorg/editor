import { sceneRegistry } from '@pascal-app/core'
import * as THREE from 'three/webgpu'
import { sceneCompilers } from '../../engine/compiler/scene-geometry'
import { CompilerStandIn, traverseCompiled } from '../../engine/compiler/stand-in'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../lib/layers'
import { isEyeVisibility } from '../../lib/scene-matrices'
import { linkedCullGates } from '../../systems/level/interior-cull/suspension'

let storeyMoves = 0

/** Compiled storeys took another height or place: no geometry changed, the building's box did. */
export function noteStoreysMoved(): void {
  storeyMoves++
}

export const storeyMoveRevision = () => storeyMoves

/** Only standalone renders need a separate list. Each world matrix already includes its ancestors. */
export function collectShadowCasters(root: THREE.Object3D, casters: THREE.Mesh[]) {
  casters.length = 0
  traverseCompiled(
    root,
    (object) => {
      const mesh = object as THREE.Mesh
      if (
        mesh.isMesh &&
        mesh.castShadow &&
        mesh.userData.shadowNeutral !== true &&
        (mesh.layers.isEnabled(SCENE_LAYER) || mesh.layers.isEnabled(SHADOW_ONLY_LAYER))
      )
        casters.push(mesh)
    },
    () => {},
  )
}

function batchSignature(mesh: THREE.Mesh) {
  const batch = mesh as THREE.Mesh & {
    isBatchedMesh?: boolean
    _matricesTexture?: THREE.Texture
    _indirectTexture?: THREE.Texture
    _visibilityChanged?: boolean
  }
  let version = mesh.userData.batchVersion ?? 0
  if (batch.isBatchedMesh) {
    version += (batch._matricesTexture?.version ?? 0) * 3
    // r187 rewrites indirect lists and clears _visibilityChanged during projection.
    // These pages publish authored visibility through the compiler / linked-level hooks.
    const data = mesh.userData
    if (!data.compilerPage && !data.linkedBatchedProxy && !data.linkedTemplate) {
      version += (batch._indirectTexture?.version ?? 0) * 5 + Number(!!batch._visibilityChanged)
    }
  }
  return version
}

function isObjectVisible(object: THREE.Object3D, cache: Map<THREE.Object3D, boolean>): boolean {
  const cached = cache.get(object)
  if (cached !== undefined) return cached
  const parent = object.parent
  const visible =
    (object.visible || isEyeVisibility(object, linkedCullGates)) &&
    (!parent || isObjectVisible(parent, cache))
  cache.set(object, visible)
  return visible
}

function objectIntersectsLamp(mesh: THREE.Mesh, lampBox: THREE.Box3) {
  if ('isSkinnedMesh' in mesh || !mesh.geometry.attributes.position) return true
  const bounds = objectWorldBox(mesh)
  return !bounds || bounds.isEmpty() || lampBox.intersectsBox(bounds)
}

function casterPoseSignature(mesh: THREE.Mesh): number {
  const geometry = mesh.geometry
  const position = geometry.attributes.position
  const version = position && ('data' in position ? position.data.version : position.version)
  let pose =
    batchSignature(mesh) +
    transformSignature(mesh) +
    Number(mesh.layers.isEnabled(SCENE_LAYER) || mesh.layers.isEnabled(SHADOW_ONLY_LAYER)) +
    mesh.geometry.id * 0.019 +
    (version ?? 0) +
    (geometry.index?.version ?? 0)
  const instances = mesh as THREE.InstancedMesh
  if (instances.isInstancedMesh) pose += instances.instanceMatrix.version + instances.count * 0.13
  const skin = mesh as THREE.SkinnedMesh
  if (skin.isSkinnedMesh) {
    for (let b = 0; b < skin.skeleton.bones.length; b++)
      pose += (b + 1) * transformSignature(skin.skeleton.bones[b]!)
  }
  const weights = mesh.morphTargetInfluences
  if (weights) for (let j = 0; j < weights.length; j++) pose += (j + 1) * weights[j]!
  return pose
}

export function casterSignature(casters: readonly THREE.Mesh[], lampBox?: THREE.Box3) {
  const visibility = new Map<THREE.Object3D, boolean>()
  let h = 0
  for (let i = 0; i < casters.length; i++) {
    const mesh = casters[i]!
    if (!mesh.castShadow || !isObjectVisible(mesh, visibility)) continue
    if (lampBox && !objectIntersectsLamp(mesh, lampBox)) continue
    h += ((i % 89) + 1) * (1 + casterPoseSignature(mesh))
  }
  return h
}

function transformSignature(object: THREE.Object3D) {
  const m = object.matrixWorld.elements
  let sum = 0
  for (let i = 0; i < 15; i++) sum += (i + 1) * m[i]!
  return sum
}

const _objectBox = new THREE.Box3()

function updateBoundsParents(object: THREE.Object3D | null) {
  if (!object) return
  updateBoundsParents(object.parent)
  if (!object.userData.compilerStandIn && !object.userData.compilerProxy)
    object.updateWorldMatrix(false, false, true)
}

const instanceBounds = new WeakMap<
  THREE.InstancedMesh,
  { version: number; count: number; geometry: THREE.BufferGeometry }
>()

function objectWorldBox(object: THREE.Object3D) {
  const mesh = object as THREE.Mesh
  if (!mesh.geometry) return
  const instances = mesh as THREE.InstancedMesh
  if (instances.isInstancedMesh) {
    // Three does not invalidate the aggregate box when instance transforms, count, or geometry change.
    const cached = instanceBounds.get(instances)
    const { instanceMatrix, count, geometry } = instances
    if (
      !instances.boundingBox ||
      cached?.version !== instanceMatrix.version ||
      cached.count !== count ||
      cached.geometry !== geometry
    ) {
      instances.computeBoundingBox()
      instanceBounds.set(instances, { version: instanceMatrix.version, count, geometry })
    }
  }
  const owner = 'boundingBox' in mesh ? (mesh as THREE.InstancedMesh) : mesh.geometry
  if (!owner.boundingBox) owner.computeBoundingBox?.()
  if (owner.boundingBox) return _objectBox.copy(owner.boundingBox).applyMatrix4(mesh.matrixWorld)
}

/** Shadow-casting meshes of a scene (skipping the effectively infinite grounds). */
function expandByShadowCasters(scene: THREE.Object3D, box: THREE.Box3) {
  const visibility = new Map<THREE.Object3D, boolean>()
  traverseCompiled(
    scene,
    (object) => {
      object.updateWorldMatrix(false, false, true)
      const candidate = object as THREE.Mesh
      if (!candidate.isMesh || !candidate.castShadow || !isObjectVisible(candidate, visibility))
        return
      const mesh = objectWorldBox(candidate)
      if (!mesh || mesh.isEmpty() || mesh.max.x - mesh.min.x > 500 || mesh.max.z - mesh.min.z > 500)
        return
      box.union(mesh)
    },
    () => {},
  )
}

// Anchor the frustum to the building across camera changes. Including the
// unbounded site plane would spread the texels over the entire lot.
const SHADOW_EXCLUDED_TYPES = ['site'] as const
/** Objects measured per step before the clock counts, so small scenes always fit in one frame. */
const MIN_OBJECTS_PER_STEP = 256

/**
 * Measures the building across frames, into a box of its own. The caller publishes the result:
 * a half-measured box would crop the sun's map. Sources mutated behind the cursor belong to a
 * later revision, which measures again.
 */
export class ShadowBoundsPass {
  readonly box = new THREE.Box3()
  /** A measurement was asked for and has not been published. */
  waiting = false
  running = false
  private refresh = false
  private registered = new Set<THREE.Object3D>()
  private roots: THREE.Object3D[] = []
  private readonly stack: THREE.Object3D[] = []

  /** `refresh` also brings world matrices up to date. */
  begin(refresh: boolean) {
    this.registered = new Set()
    for (const [id, object] of sceneRegistry.mounted)
      if (!SHADOW_EXCLUDED_TYPES.some((type) => sceneRegistry.byType[type]!.has(id)))
        this.registered.add(object)
    this.roots = [...this.registered]
    this.stack.length = 0
    this.box.makeEmpty()
    this.refresh = refresh
    this.running = this.waiting = true
  }

  advance(scene: THREE.Object3D, budgetMs: number) {
    if (!this.running) return
    const deadline = performance.now() + budgetMs
    for (let step = 1; ; step++) {
      const object = this.stack.pop()
      if (object) this.measure(object)
      else {
        const root = this.roots.pop()
        if (!root) break
        this.enter(root)
      }
      if (step >= MIN_OBJECTS_PER_STEP && step % 16 === 0 && performance.now() >= deadline) return
    }
    // Compiled nodes are not mounted: their geometry is measured by storey, off the pages.
    for (const compiler of sceneCompilers(scene, sceneRegistry))
      compiler.expandWorldBounds(this.box)
    // Baked artifacts stay out of the registry: frame their shadow casters instead.
    if (this.box.isEmpty()) expandByShadowCasters(scene, this.box)
    this.registered.clear()
    this.running = false
  }

  /** Visit only outermost registered roots. */
  private enter(root: THREE.Object3D) {
    for (let p = root.parent; p; p = p.parent) if (this.registered.has(p)) return
    if (this.refresh) updateBoundsParents(root.parent)
    this.stack.push(root)
  }

  // Parents come off the stack before their children, so each world matrix builds on a fresh one.
  // Never call the stand-in's lazy world-matrix or traversal overrides.
  private measure(object: THREE.Object3D) {
    if (object.userData.compilerProxy) return
    if (!(object instanceof CompilerStandIn)) {
      if (this.refresh) object.updateWorldMatrix(false, false, true)
      // Batch buffers may retain released slots; the source meshes own the current bounds.
      const bounds =
        object.userData.shadowBoundsSource === false ? undefined : objectWorldBox(object)
      if (bounds) this.box.union(bounds)
    }
    for (const child of object.children) this.stack.push(child)
  }
}
