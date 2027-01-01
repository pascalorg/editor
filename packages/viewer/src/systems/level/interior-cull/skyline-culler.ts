import { sceneRegistry, useDrawnOverrides } from '@pascal-app/core'
import * as THREE from 'three'
import { HorizonCuller, type HorizonWall } from '../../../engine/horizon-culler'
import { isIsolationActive } from '../../../lib/isolation'
import { SCENE_LAYER } from '../../../lib/layers'
import { liveTransformEdits } from '../../../lib/live-edits'
import { isLiveFrameHeld } from '../../../lib/live-frame-hold'
import type { OcclusionCuller, OcclusionStats } from '../../../lib/occlusion-culler'
import { sectionActive } from '../../../lib/section'
import { xrayActive } from '../../../lib/xray'
import useViewer from '../../../store/use-viewer'
import { hasFloorCut } from './cull-view'
import { depthTestedTarget } from './item-draws'
import { interiorCullSuspended } from './suspension'

// Read the actual paired wall triangles. A footprint AABB can fill a street,
// courtyard or an absent LOD. Reject tilted, clipped and partial faces.
function skylineWalls(mesh: THREE.Mesh) {
  const walls: HorizonWall[] = []
  const { index, attributes } = mesh.geometry
  const p = attributes.position
  if (!index || !p || index.count > 12000 || mesh.matrixWorld.determinant() <= 0) return walls
  const vertex = (i: number) =>
    new THREE.Vector3().fromBufferAttribute(p, index.getX(i)).applyMatrix4(mesh.matrixWorld)
  for (let i = 0; i + 5 < index.count; i += 6) {
    const a = vertex(i),
      upper = vertex(i + 1),
      end = vertex(i + 2),
      b = vertex(i + 5)
    if (
      a.y === b.y &&
      upper.y === end.y &&
      upper.y > a.y + 0.1 &&
      a.x === upper.x &&
      a.z === upper.z &&
      b.x === end.x &&
      b.z === end.z &&
      a.equals(vertex(i + 3)) &&
      end.equals(vertex(i + 4))
    ) {
      a.y += 0.01
      b.y += 0.01
      walls.push({ a, b, top: upper.y - 0.01 })
    }
  }
  return walls
}

function skylineDrawn(mesh: THREE.Mesh, scene: THREE.Scene) {
  const { geometry, material } = mesh
  if (
    Array.isArray(material) ||
    mesh instanceof THREE.InstancedMesh ||
    mesh instanceof THREE.BatchedMesh ||
    mesh instanceof THREE.SkinnedMesh ||
    mesh.morphTargetInfluences ||
    !mesh.layers.isEnabled(SCENE_LAYER) ||
    material.depthFunc !== THREE.LessEqualDepth ||
    material.polygonOffset ||
    geometry.drawRange.start ||
    geometry.drawRange.count < (geometry.index?.count ?? Infinity) ||
    !material.visible ||
    !material.depthWrite ||
    !material.depthTest ||
    !material.colorWrite ||
    material.side !== THREE.FrontSide ||
    material.transparent ||
    material.opacity !== 1 ||
    material.alphaHash ||
    material.alphaTest ||
    (material as THREE.MeshPhysicalMaterial).alphaMap ||
    material.stencilWrite ||
    material.clippingPlanes?.length ||
    (material as THREE.MeshPhysicalMaterial).transmission ||
    (material as THREE.MeshPhysicalMaterial).wireframe ||
    [
      'displacementMap',
      'opacityNode',
      'maskNode',
      'alphaTestNode',
      'depthNode',
      'geometryNode',
      'positionNode',
      'vertexNode',
      'fragmentNode',
      'outputNode',
      'transmissionNode',
    ].some((key) => (material as unknown as Record<string, unknown>)[key])
  )
    return false
  for (let parent: THREE.Object3D | null = mesh; parent; parent = parent.parent) {
    if (!parent.visible || 'isClippingGroup' in parent || 'isLOD' in parent) return false
    if (parent === scene) return true
  }
  return false
}

// attachOcclusionCuller scopes each answer to the beauty camera and requires
// two consecutive proofs. Never write scene layers or suppress individual
// members of a mixed draw on the strength of a single occluded placement.
export function createSkylineCuller(scene: THREE.Scene): OcclusionCuller {
  const horizon = new HorizonCuller({ bins: 128, steps: 12, maxRange: 480 })
  const stats: OcclusionStats = {
    occluders: 0,
    triangles: 0,
    projectedVertices: 0,
    tested: 0,
    culled: 0,
    ms: 0,
  }
  const culled = new Set<THREE.Mesh>()
  const eye = new THREE.Vector3()
  const bounds = new THREE.Box3()
  const front: HorizonWall[] = []
  const lastFront: HorizonWall[] = []
  const lastEye = new THREE.Vector3(NaN, NaN, NaN)
  const targets: THREE.Mesh[] = []
  const walls: THREE.Mesh[] = []
  const shapes = new WeakMap<
    THREE.Mesh,
    {
      geometry: THREE.BufferGeometry
      position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute
      index: THREE.BufferAttribute | null
      matrix: THREE.Matrix4
      walls: HorizonWall[]
    }
  >()
  let revision = -1
  const collect = (object: THREE.Object3D) => {
    if (
      object.userData.compilerStandIn ||
      object.userData.compilerProxy ||
      'isBundleGroup' in object
    )
      return
    if (object instanceof THREE.Mesh) {
      if (object.name === 'surrounding-massing-walls') walls.push(object)
      else if (
        object.frustumCulled &&
        !(object instanceof THREE.SkinnedMesh) &&
        !object.morphTargetInfluences &&
        !(object.geometry instanceof THREE.InstancedBufferGeometry)
      )
        targets.push(object)
    }
    for (const child of object.children) collect(child)
  }
  const dispose = () => {
    targets.length = walls.length = front.length = lastFront.length = 0
    culled.clear()
    revision = -1
  }
  return {
    stats,
    dispose,
    changed: () => revision !== sceneRegistry.revision,
    cull(camera) {
      const start = performance.now()
      const viewer = useViewer.getState()
      culled.clear()
      stats.occluders = stats.triangles = stats.tested = stats.culled = stats.ms = 0
      if (
        !(camera instanceof THREE.PerspectiveCamera) ||
        camera instanceof THREE.ArrayCamera ||
        !camera.layers.isEnabled(SCENE_LAYER) ||
        scene.overrideMaterial ||
        isLiveFrameHeld() ||
        interiorCullSuspended() ||
        isIsolationActive() ||
        viewer.isolatedZoneId != null ||
        viewer.wallMode !== 'up' ||
        viewer.levelMode !== 'stacked' ||
        hasFloorCut(viewer) ||
        sectionActive(viewer) ||
        xrayActive(viewer) ||
        viewer.selection.selectedIds.length ||
        viewer.hoveredId ||
        liveTransformEdits() ||
        useDrawnOverrides.getState().overrides.size
      )
        return culled
      if (revision !== sceneRegistry.revision) {
        dispose()
        revision = sceneRegistry.revision
        collect(scene)
      }
      eye.setFromMatrixPosition(camera.matrixWorld)
      const m = camera.matrixWorldInverse.elements
      front.length = 0
      for (const mesh of walls) {
        if (!skylineDrawn(mesh, scene)) continue
        const { geometry, matrixWorld } = mesh
        const p = geometry.attributes.position
        if (!p || ('data' in p ? p.data.version : p.version) || geometry.index?.version) continue
        let shape = shapes.get(mesh)
        if (
          !shape ||
          shape.geometry !== geometry ||
          shape.position !== p ||
          shape.index !== geometry.index ||
          !shape.matrix.equals(matrixWorld)
        ) {
          shape = {
            geometry,
            position: p,
            index: geometry.index,
            matrix: matrixWorld.clone(),
            walls: skylineWalls(mesh),
          }
          shapes.set(mesh, shape)
        }
        for (const wall of shape.walls) {
          const { a, b, top } = wall
          if ((eye.x - a.x) * (b.z - a.z) - (eye.z - a.z) * (b.x - a.x) <= 0) continue
          // The whole rectangle must be in front of the near plane.
          const nearZ =
            Math.max(a.x * m[2] + a.z * m[10], b.x * m[2] + b.z * m[10]) +
            Math.max(top * m[6], a.y * m[6]) +
            m[14]
          if (nearZ < -camera.near - 0.02) front.push(wall)
        }
      }
      if (!front.length) return culled
      stats.occluders = front.length
      stats.triangles = 2 * front.length
      // A wall object identifies an immutable pair of world-space triangles.
      // Recheck its visibility and near plane even for a stationary camera.
      if (
        !eye.equals(lastEye) ||
        front.length !== lastFront.length ||
        front.some((wall, i) => wall !== lastFront[i])
      ) {
        horizon.stampOpaqueOccluders(eye, [], front)
        lastEye.copy(eye)
        lastFront.length = 0
        for (const wall of front) lastFront.push(wall)
      }
      for (const mesh of targets) {
        if (!mesh.visible || !mesh.layers.isEnabled(SCENE_LAYER) || !mesh.frustumCulled) continue
        const { geometry, material } = mesh
        if (Array.isArray(material) || mesh.morphTargetInfluences || !depthTestedTarget(material))
          continue
        const p = geometry.attributes.position
        if (!p || ('data' in p ? p.data.version : p.version)) continue
        // Mutable instance pools need maintained aggregate bounds. Uncertified
        // foliage wind, skinning, procedural vertices and partial pages stay live.
        const batch = mesh instanceof THREE.InstancedMesh || mesh instanceof THREE.BatchedMesh
        if (batch && !(mesh.userData.linkedTemplate || mesh.userData.compilerPage)) continue
        if (!batch && !geometry.boundingBox) geometry.computeBoundingBox()
        const box = batch ? mesh.boundingBox : geometry.boundingBox
        if (!box || box.isEmpty()) continue
        bounds.copy(box).applyMatrix4(mesh.matrixWorld).expandByScalar(0.02)
        if (bounds.distanceToPoint(eye) < 46) continue
        stats.tested++
        if (horizon.isBoxOccludedByHorizon(bounds.min, bounds.max, eye)) culled.add(mesh)
      }
      stats.culled = culled.size
      stats.ms = performance.now() - start
      return culled
    },
  }
}
