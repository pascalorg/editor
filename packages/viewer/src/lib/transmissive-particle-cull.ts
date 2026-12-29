import { sceneRegistry } from '@pascal-app/core'
import {
  type ArrayCamera,
  type Camera,
  Frustum,
  FrustumArray,
  type InstancedMesh,
  type Material,
  Matrix4,
  type Object3D,
  type Scene,
  Sphere,
  Vector3,
} from 'three'
import { traverseCompiled } from '../engine/compiler/stand-in'
import { sceneContents } from '../engine/visibility-plan'
import { isLayoutObserved } from './layer-pass'
import { lod0Locked } from './visual-lod'

const MAX_DISTANCE_M = 45
const RESCAN_INTERVAL_MS = 1000

type CachedSceneEntry = {
  revision: number
  lastScanMs: number
  lastTopChildren: number
  meshes: InstancedMesh[]
}

let sceneCache = new WeakMap<Scene, CachedSceneEntry>()

const _projView = new Matrix4()
const _frustum = new Frustum()
const _frustums = new FrustumArray()
const _eye = new Vector3()
const _sphere = new Sphere()

function transmits(material: Material) {
  const mat = material as Material & { transmission?: number; transmissionNode?: unknown }
  return (mat?.transmission ?? 0) > 0 || !!mat?.transmissionNode
}

function openingGlass(material: Material) {
  return !!material?.userData.isOpeningGlass
}

function collectTransmissiveParticles(scene: Scene): InstancedMesh[] {
  const meshes: InstancedMesh[] = []
  traverseCompiled(
    scene,
    (obj) => {
      const instanced = obj as InstancedMesh
      if (!instanced.isInstancedMesh) return
      // Both frustumCulled and transmission can change without a layout event.
      meshes.push(instanced)
    },
    () => {},
  )
  return meshes
}

function getTrackedMeshes(scene: Scene) {
  if (isLayoutObserved(scene)) return sceneContents(scene).instances
  const nowMs = globalThis.performance?.now() ?? Date.now()
  const revision = sceneRegistry.revision
  const topChildren = scene.children.length
  const cached = sceneCache.get(scene)
  if (
    cached &&
    cached.revision === revision &&
    cached.lastTopChildren === topChildren &&
    nowMs - cached.lastScanMs <= RESCAN_INTERVAL_MS
  ) {
    return cached.meshes
  }
  const meshes = collectTransmissiveParticles(scene)
  sceneCache.set(scene, {
    revision,
    lastScanMs: nowMs,
    lastTopChildren: topChildren,
    meshes,
  })
  return meshes
}

const boundsVersions = new WeakMap<
  InstancedMesh,
  {
    attribute: InstancedMesh['instanceMatrix']
    geometry: InstancedMesh['geometry']
    version: number
    count: number
  }
>()

/** Bounds cover every active instance, in the coordinates of the current render pass. */
export function cullDistantTransmissiveParticles(scene: Scene, camera: Camera): Object3D[] {
  if (lod0Locked() || !('isPerspectiveCamera' in camera)) return []
  const tracked = getTrackedMeshes(scene)
  if (!(Array.isArray(tracked) ? tracked.length : tracked.size)) return []
  const array = (camera as ArrayCamera).isArrayCamera ? (camera as ArrayCamera) : null
  if (!array) camera.updateWorldMatrix(true, false)
  const frustum = array
    ? _frustums.setFromArrayCamera(array)
    : _frustum.setFromProjectionMatrix(
        _projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
        camera.coordinateSystem,
        camera.reversedDepth,
      )
  const inRange = (eye: Camera) =>
    _sphere.distanceToPoint(_eye.setFromMatrixPosition(eye.matrixWorld)) <= MAX_DISTANCE_M
  const hidden: Object3D[] = []
  for (const mesh of tracked) {
    if (!mesh.visible || mesh.frustumCulled) continue
    // A temporary visible=false would also prune the shadow pass and any child draws.
    if (mesh.castShadow || mesh.children.length || mesh.userData.slotId === 'glass') continue
    const mat = mesh.material
    if (
      Array.isArray(mat)
        ? !mat.some(transmits) || mat.some(openingGlass)
        : !transmits(mat) || openingGlass(mat)
    )
      continue
    const cached = boundsVersions.get(mesh)
    if (
      !mesh.boundingSphere ||
      cached?.attribute !== mesh.instanceMatrix ||
      cached.geometry !== mesh.geometry ||
      cached.version !== mesh.instanceMatrix.version ||
      cached.count !== mesh.count
    ) {
      mesh.computeBoundingSphere()
      boundsVersions.set(mesh, {
        attribute: mesh.instanceMatrix,
        geometry: mesh.geometry,
        version: mesh.instanceMatrix.version,
        count: mesh.count,
      })
    }
    _sphere.copy(mesh.boundingSphere!).applyMatrix4(mesh.matrixWorld)
    if (
      !frustum.intersectsSphere(_sphere) ||
      !(array ? array.cameras.some(inRange) : inRange(camera))
    ) {
      mesh.visible = false
      hidden.push(mesh)
    }
  }
  return hidden
}

/** Restores meshes temporarily hidden by {@link cullDistantTransmissiveParticles}. */
export function restoreCulledTransmissiveParticles(hidden: Object3D[]): void {
  for (let i = 0; i < hidden.length; i++) {
    hidden[i]!.visible = true
  }
}

export function resetTransmissiveParticleCullCacheForTests(): void {
  sceneCache = new WeakMap<Scene, CachedSceneEntry>()
}
