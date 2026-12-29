import { sceneRegistry, useDrawnOverrides, useDrawnTransforms, useScene } from '@pascal-app/core'
import * as THREE from 'three'
import { traverseCompiled } from '../../engine/compiler/stand-in'
import { sceneContents } from '../../engine/visibility-plan'
import {
  finiteCaptureBox,
  isCaptureSky,
  ROOM_DISPLACEMENT_MARGIN,
} from '../../lib/daylight/room-capture-bounds'
import { isLayoutObserved } from '../../lib/layer-pass'
import { watchWorldPose } from '../../lib/linked-visual'
import useViewer from '../../store/use-viewer'
import { captureBoundsOf, touchesCapture } from './capture-bounds-cache'

const exteriorType = /^(?:lawn|tree|planting|rock|fence|pool(?::.*)?|streetscape(?::.*)?)$/
const exteriorMesh = /(?:exterior|ocean|skyline|site-water|coastal-water|terrain-cluster|horizon)/i

type CaptureRoot = {
  object: THREE.Object3D
  box: THREE.Box3
  moved: () => boolean
  margin: number
}

function measureCaptureRoot(root: CaptureRoot) {
  if (!root.moved()) return
  root.box.copy(captureBoundsOf(root.object))
  if (finiteCaptureBox(root.box)) root.box.expandByScalar(root.margin)
}

// Reuse physical bounds across cube faces, including layer-only changes.
function buildCaptureIndex(scene: THREE.Scene, structure = -1) {
  const candidates = new Map<THREE.Object3D, number>()
  for (const type of Object.keys(sceneRegistry.byType)) {
    if (type !== 'level' && !exteriorType.test(type)) continue
    for (const id of sceneRegistry.byType[type]!) {
      const object = sceneRegistry.nodes.get(id)
      if (object) candidates.set(object, type === 'level' ? 0 : ROOM_DISPLACEMENT_MARGIN)
    }
  }
  const roots: CaptureRoot[] = []
  const pools: THREE.InstancedMesh[] = []
  const visualBranches: THREE.Object3D[] = []
  const protectedRoots = new Set<THREE.Object3D>()
  const paddedLevels = new Set<THREE.Object3D>()
  function protect(object: THREE.Object3D | null) {
    for (let o = object; o && !protectedRoots.has(o); o = o.parent) protectedRoots.add(o)
  }
  traverseCompiled(
    scene,
    (object) => {
      const data = object.userData
      if (data.linkedTemplate && data.linkedFurnitureProxy && object instanceof THREE.InstancedMesh)
        pools.push(object)
      if (data.linkedVisual) {
        visualBranches.push(object)
      } else if (data.linkedFurnitureProxy && !(object instanceof THREE.InstancedMesh)) {
        let hasClusterChild = false
        for (const child of object.children) {
          if (child instanceof THREE.Group && !child.userData?.linkedVisual) {
            hasClusterChild = true
            visualBranches.push(child)
          }
        }
        if (!hasClusterChild) visualBranches.push(object)
      }
      if (data.linkedTemplate || data.compilerPage || 'isLight' in object || isCaptureSky(object)) {
        protect(object)
        return
      }
      let margin = candidates.get(object)
      if (margin === 0) protect(object.parent)
      if (margin === undefined) {
        if (
          !(object instanceof THREE.Mesh) ||
          !(
            exteriorMesh.test(object.name) ||
            (data.kind && exteriorMesh.test(data.kind)) ||
            data.isOcean ||
            data.isSkyline ||
            data.isExterior ||
            (object.parent === scene && object.frustumCulled)
          )
        )
          return
        margin = ROOM_DISPLACEMENT_MARGIN
      }
      // Propagate displaced exterior bounds up to the level.
      if (margin) {
        for (let parent = object.parent; parent; parent = parent.parent) {
          if (candidates.get(parent) === 0) paddedLevels.add(parent)
        }
      }
      roots.push({ object, margin, box: new THREE.Box3(), moved: watchWorldPose(object) })
    },
    (standIn) => protect(standIn.parent),
  )
  const safe = roots.filter(({ object }) => !protectedRoots.has(object))
  for (const root of safe) {
    if (paddedLevels.has(root.object)) root.margin = ROOM_DISPLACEMENT_MARGIN
    measureCaptureRoot(root)
  }
  return {
    roots: safe,
    pools,
    visualBranches,
    structure,
    registry: sceneRegistry.revision,
    geometry: useViewer.getState().geometryRevision,
    nodes: useScene.getState().nodes,
    transforms: useDrawnTransforms.getState().transforms,
    overrides: useDrawnOverrides.getState().overrides,
  }
}

const captureIndices = new WeakMap<THREE.Scene, ReturnType<typeof buildCaptureIndex>>()

function captureIndex(scene: THREE.Scene) {
  if (!isLayoutObserved(scene)) return buildCaptureIndex(scene)
  const structure = sceneContents(scene).revision
  let index = captureIndices.get(scene)
  if (
    !index ||
    index.structure !== structure ||
    index.registry !== sceneRegistry.revision ||
    index.geometry !== useViewer.getState().geometryRevision ||
    index.nodes !== useScene.getState().nodes ||
    index.transforms !== useDrawnTransforms.getState().transforms ||
    index.overrides !== useDrawnOverrides.getState().overrides
  ) {
    index = buildCaptureIndex(scene, structure)
    captureIndices.set(scene, index)
  }
  return index
}

/** Leaves one room and what it can see of the building in the scene, then puts everything back. */
export class RoomCaptureGates {
  private readonly hidden: THREE.Object3D[] = []
  private readonly shown: THREE.Object3D[] = []

  get changed() {
    return this.hidden.length + this.shown.length > 0
  }

  isolate(scene: THREE.Scene, bounds: THREE.Box3) {
    const { roots, pools, visualBranches } = captureIndex(scene)
    for (const root of roots) {
      const { object, box } = root
      if (!object.visible) continue
      measureCaptureRoot(root)
      if (!finiteCaptureBox(box) || box.intersectsBox(bounds)) continue
      this.hidden.push(object)
      object.visible = false
    }
    for (const pool of pools) {
      if (pool.visible || pool.count !== 0 || !touchesCapture(pool, bounds)) continue
      this.shown.push(pool)
      pool.visible = true
    }
    for (const visual of visualBranches) {
      let hiddenInLinkedProxy = !visual.visible
      if (!hiddenInLinkedProxy) {
        for (
          let p: THREE.Object3D | null = visual.parent;
          p && !p.userData?.linkedLevelProxy;
          p = p.parent
        ) {
          if (!p.visible) {
            hiddenInLinkedProxy = true
            break
          }
        }
      }
      if (!hiddenInLinkedProxy || !touchesCapture(visual, bounds)) continue
      for (
        let node: THREE.Object3D | null = visual;
        node && !node.userData?.linkedLevelProxy;
        node = node.parent
      ) {
        if (!node.visible) {
          this.shown.push(node)
          node.visible = true
        }
      }
    }
  }

  restore() {
    for (const object of this.shown) object.visible = false
    for (const object of this.hidden) object.visible = true
  }
}
