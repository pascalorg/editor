import {
  type Box3,
  type BufferGeometry,
  DynamicDrawUsage,
  type InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  Object3D,
} from 'three'
import { linkedDrawState } from '../lib/batch-upload-state'
import { managedEmitter } from '../lib/daylight/emitter-table'
import { heldReasons, sceneMaskIgnoring } from '../lib/scene-visibility'
import { isInteriorHeld } from '../lib/shadow-only'
import { runsForeignCallback } from '../lib/surface-depth'
import { pageContents } from './compiler/page-contents'
import {
  type AttrSpec,
  classifyMaterial,
  computeStaticWorldBounds,
  effectiveRange,
  getAttrSpecs,
  hasUniformUnitScale,
  isDisplaced,
} from './static-render-merge'
import {
  COLOR_LAYERS,
  type DisabledClip,
  type MultiMatCandidate,
  type SingleCandidate,
  type UnpooledFallback,
} from './static-render-types'

export function resolveDrawableLayer(
  obj: Object3D,
  levelShadowOnly: boolean,
): { drawable: boolean; layerMask: number; interiorHeld: boolean } {
  const mask = obj.layers.mask
  if ((mask & COLOR_LAYERS) !== 0) {
    return { drawable: true, layerMask: mask, interiorHeld: false }
  }
  const reasons = heldReasons(obj)
  if (!reasons || reasons.size === 0) {
    return { drawable: false, layerMask: mask, interiorHeld: false }
  }
  const canonicalMask = sceneMaskIgnoring(obj, ['distance-cull', 'shadow-only'])
  if ((canonicalMask & COLOR_LAYERS) === 0) {
    return { drawable: false, layerMask: mask, interiorHeld: false }
  }
  const interiorHeld = !levelShadowOnly || isInteriorHeld(obj) || reasons.has('distance-cull')
  return { drawable: true, layerMask: canonicalMask, interiorHeld }
}

export function hasColorDescendant(rootObj: Object3D): boolean {
  if (
    (rootObj.layers.mask & COLOR_LAYERS) !== 0 &&
    ('isMesh' in rootObj || 'isSprite' in rootObj)
  ) {
    return true
  }
  for (let i = 0; i < rootObj.children.length; i++) {
    if (hasColorDescendant(rootObj.children[i]!)) return true
  }
  return false
}

function isSceneRendererClip(obj: Object3D): boolean {
  return obj.name === 'scene-renderer' && (obj as DisabledClip).isClippingGroup === true
}

export function subtreeHasSceneRenderer(obj: Object3D, depth = 0): boolean {
  if (isSceneRendererClip(obj)) return true
  if (depth >= 4) return false
  for (let i = 0; i < obj.children.length; i++) {
    if (subtreeHasSceneRenderer(obj.children[i]!, depth + 1)) return true
  }
  return false
}

export function subtreeHasSceneMarker(
  obj: Object3D,
  levelIdByObject?: ReadonlyMap<Object3D, string>,
): boolean {
  if (
    isSceneRendererClip(obj) ||
    obj.name === 'compiled-root' ||
    obj.name === 'compiled-model' ||
    obj.name.startsWith('compiled-storey:') ||
    'isLight' in obj ||
    obj.userData.isSky ||
    obj.userData.isSkyDome ||
    obj.userData.isEnvironment ||
    obj.userData.isWaterReflector ||
    obj.userData.linkedTemplate === true ||
    obj.userData.kind !== undefined ||
    levelIdByObject?.has(obj)
  ) {
    return true
  }
  for (let i = 0; i < obj.children.length; i++) {
    if (subtreeHasSceneMarker(obj.children[i]!, levelIdByObject)) return true
  }
  return false
}

const MAX_SINGLE_MERGE_VERTS = 12000
export const BAKE_INSTANCED_MAX_VERTS = 4096
const _mat4 = new Matrix4()

export type MeshClassifyCounts = {
  sourceMeshesMerged: number
  sourceTemplatesBaked: number
  sourceLargePassthrough: number
  liveGlass: number
  liveTransparent: number
  liveInstanced: number
  liveBatched: number
  liveMultiMat: number
  liveCallbacks: number
  liveMaterialOther: number
  liveMatDisp: number
  liveMatPosNode: number
  liveMatGlass: number
  liveOther: number
}

export function emptyMeshClassifyCounts(): MeshClassifyCounts {
  return {
    sourceMeshesMerged: 0,
    sourceTemplatesBaked: 0,
    sourceLargePassthrough: 0,
    liveGlass: 0,
    liveTransparent: 0,
    liveInstanced: 0,
    liveBatched: 0,
    liveMultiMat: 0,
    liveCallbacks: 0,
    liveMaterialOther: 0,
    liveMatDisp: 0,
    liveMatPosNode: 0,
    liveMatGlass: 0,
    liveOther: 0,
  }
}

export type MeshClassifyContext = {
  hasSharedCollector: boolean
  counts: MeshClassifyCounts
  singleCandidates: SingleCandidate[]
  multiMatCandidates: MultiMatCandidate[]
  markProduced: () => void
  markCaptured: (obj: Object3D) => void
  pushLive: (
    object: Object3D,
    isGroup: boolean,
    source?: Object3D,
    worldBounds?: Box3 | null,
    alwaysUpdateMatrix?: boolean,
    checkLayerMask?: boolean,
    clipped?: boolean,
    transversalRoot?: Object3D | null,
  ) => void
  pushMerge: (
    geometry: BufferGeometry,
    material: Material,
    start: number,
    count: number,
    fullGeometry: boolean,
    matrix: Matrix4,
    detNegative: boolean,
    castShadow: boolean,
    receiveShadow: boolean,
    layerMask: number,
    renderOrder: number,
    attrs: AttrSpec[],
    gate: Object3D | null,
    transversalRoot: Object3D | null,
    clipped: boolean,
    interiorHeld: boolean,
    sourceMesh?: Object3D,
  ) => void
}

/** The counter of the reason `mesh` always needs its own draw, or null when it has none. */
export function nativeDrawCount(mesh: Mesh): 'liveGlass' | 'liveCallbacks' | 'liveOther' | null {
  const { geometry, userData } = mesh
  if (userData.slotId === 'glass' || userData.isGlass || userData.isOpeningGlass) {
    return 'liveGlass'
  }
  // A batched page only culls and sorts its instances there, which no copy of it needs.
  const compiled = pageContents(mesh)?.beforeRender === mesh.onBeforeRender
  if (
    (!compiled && runsForeignCallback(mesh)) ||
    linkedDrawState(mesh).onAfterRender !== Object3D.prototype.onAfterRender ||
    mesh.customDepthMaterial ||
    mesh.customDistanceMaterial
  ) {
    return 'liveCallbacks'
  }
  if (
    !geometry?.attributes.position ||
    'isSkinnedMesh' in mesh ||
    mesh.morphTargetInfluences?.length ||
    Object.keys(geometry.morphAttributes).length > 0 ||
    userData.isSky ||
    userData.isSkyDome ||
    userData.isEnvironment ||
    userData.isWaterReflector ||
    userData.slotId === 'water' ||
    userData.preview ||
    userData.transversal ||
    managedEmitter(mesh) !== undefined
  ) {
    return 'liveOther'
  }
  return null
}

/**
 * Offers `mesh` for cross-storey instancing without duplicating a vertex. Returns false when an
 * instanced draw could differ from the original one, so the caller keeps its own path.
 */
function offerPool(
  ctx: MeshClassifyContext,
  mesh: Mesh,
  material: Material,
  layerMask: number,
  gate: Object3D | null,
  transversalRoot: Object3D | null,
  clipped: boolean,
  poolSmall: boolean,
  unpooled: UnpooledFallback,
  matrices?: Matrix4[],
): boolean {
  const geometry = mesh.geometry
  if (
    !ctx.hasSharedCollector ||
    transversalRoot ||
    mesh.children.length > 0 ||
    'isInstancedBufferGeometry' in geometry ||
    // Three transforms instanced normals but not instanced tangents.
    geometry.attributes.tangent ||
    !effectiveRange(geometry)?.[2] ||
    classifyMaterial(material, true) !== 'ok'
  ) {
    return false
  }
  ctx.markProduced()
  ctx.singleCandidates.push({
    mesh,
    geometry,
    material,
    start: 0,
    count: 0,
    fullGeometry: true,
    attrs: [],
    detNegative: mesh.matrixWorld.determinant() < 0,
    layerMask,
    clipped,
    gate,
    matrices,
    poolSmall,
    unpooled,
  })
  return true
}

/**
 * Classifies one drawable `Mesh` into live passthrough, instanced/multi-mat candidate,
 * or static merge bucket. Returns `true` when the mesh subtree is kept live as a unit.
 */
export function classifyDrawableMesh(
  ctx: MeshClassifyContext,
  mesh: Mesh,
  effMask: number,
  interiorHeld: boolean,
  nextGate: Object3D | null,
  nextTransversal: Object3D | null,
  nextClipped: boolean,
): boolean {
  const { counts, pushLive, pushMerge } = ctx
  ctx.markCaptured(mesh)
  const geo = mesh.geometry
  const isInstanced = 'isInstancedMesh' in mesh && (mesh as InstancedMesh).isInstancedMesh

  if ('isBatchedMesh' in mesh) {
    pushLive(mesh, false, mesh, null, false, interiorHeld, nextClipped, nextTransversal)
    counts.liveBatched++
    return true
  }
  const nativeCount = nativeDrawCount(mesh)
  if (nativeCount) {
    pushLive(mesh, false, mesh, null, false, interiorHeld, nextClipped, nextTransversal)
    counts[nativeCount]++
    return true
  }
  if (isInstanced) {
    const inst = mesh as InstancedMesh
    const attrs = getAttrSpecs(geo)
    const mat = inst.material as Material | Material[]
    const totalVerts = geo.attributes.position!.count * inst.count
    const range = effectiveRange(geo)
    const flattenable =
      !Array.isArray(mat) &&
      !inst.instanceColor &&
      !inst.morphTexture &&
      inst.count > 0 &&
      mesh.userData.linkedFurnitureProxy !== true
    const mergeable =
      flattenable &&
      attrs !== null &&
      range !== null &&
      classifyMaterial(mat, false) === 'ok' &&
      totalVerts <= BAKE_INSTANCED_MAX_VERTS
    const keepLive: UnpooledFallback = (target) => {
      pushLive(inst, false, inst, null, false, interiorHeld, nextClipped, nextTransversal)
      target.liveInstanced++
    }
    const matrices: Matrix4[] = []
    if (flattenable) {
      for (let k = 0; k < inst.count; k++) {
        inst.getMatrixAt(k, _mat4)
        matrices.push(new Matrix4().multiplyMatrices(inst.matrixWorld, _mat4))
      }
    }
    const merge: UnpooledFallback = (target) => {
      for (const world of matrices) {
        pushMerge(
          geo,
          mat as Material,
          range![0],
          range![1],
          range![2],
          world,
          world.determinant() < 0,
          inst.castShadow,
          inst.receiveShadow,
          effMask,
          inst.renderOrder,
          attrs!,
          nextGate,
          nextTransversal,
          nextClipped,
          interiorHeld,
          interiorHeld ? inst : undefined,
        )
      }
      target.sourceTemplatesBaked++
    }
    const fallback = mergeable ? merge : keepLive
    if (
      flattenable &&
      inst.instanceMatrix.usage !== DynamicDrawUsage &&
      offerPool(
        ctx,
        inst,
        mat,
        effMask,
        nextGate,
        nextTransversal,
        nextClipped,
        !mergeable,
        fallback,
        matrices,
      )
    ) {
      return true
    }
    fallback(counts)
    return !mergeable
  }

  const attrs = getAttrSpecs(geo)
  const vCount = geo.attributes.position!.count
  const unitScale = hasUniformUnitScale(mesh.matrixWorld)
  if (!attrs) {
    pushLive(mesh, false, mesh, null, false, interiorHeld, nextClipped, nextTransversal)
    counts.liveOther++
    return true
  }
  if (Array.isArray(mesh.material)) {
    const mats = mesh.material
    const bakeableGroups: BufferGeometry['groups'] = []
    const nonBakeableGroups: BufferGeometry['groups'] = []
    for (let g = 0; g < geo.groups.length; g++) {
      const grp = geo.groups[g]!
      if (classifyMaterial(mats[grp.materialIndex ?? 0], unitScale) === 'ok') {
        bakeableGroups.push(grp)
      } else {
        nonBakeableGroups.push(grp)
      }
    }
    if (!bakeableGroups.length) {
      pushLive(
        mesh,
        false,
        mesh,
        mesh.children.length > 0 ? null : computeStaticWorldBounds(mesh, mats),
        false,
        interiorHeld,
        nextClipped,
        nextTransversal,
      )
      counts.liveMultiMat++
      return true
    }
    ctx.markProduced()
    ctx.multiMatCandidates.push({
      mesh,
      geometry: geo,
      materials: mats,
      bakeableGroups,
      nonBakeableGroups,
      attrs,
      detNegative: mesh.matrixWorld.determinant() < 0,
      layerMask: effMask,
      gate: nextGate,
      transversalRoot: nextTransversal,
      clipped: nextClipped,
      interiorHeld,
    })
    return false
  }

  const singleMat = mesh.material as Material | undefined
  const matClass = classifyMaterial(singleMat, unitScale)
  const dynamicBatch = mesh.userData.nodeBatch === true
  const pushStaticLive = () =>
    pushLive(
      mesh,
      false,
      mesh,
      dynamicBatch || mesh.children.length > 0 ? null : computeStaticWorldBounds(mesh, singleMat),
      false,
      interiorHeld,
      nextClipped,
      nextTransversal,
    )
  const poolLarge = (unpooled: UnpooledFallback) =>
    !dynamicBatch &&
    offerPool(
      ctx,
      mesh,
      singleMat!,
      effMask,
      nextGate,
      nextTransversal,
      nextClipped,
      true,
      unpooled,
    )
  if (matClass !== 'ok' || !singleMat) {
    if (
      matClass === 'disp' &&
      poolLarge((target) => {
        pushStaticLive()
        target.liveMaterialOther++
        target.liveMatDisp++
      })
    ) {
      return true
    }
    pushStaticLive()
    if (matClass === 'transparent') counts.liveTransparent++
    else {
      counts.liveMaterialOther++
      if (matClass === 'disp') counts.liveMatDisp++
      else if (matClass === 'posNode') counts.liveMatPosNode++
      else if (matClass === 'glass') counts.liveMatGlass++
    }
    return true
  }
  if (dynamicBatch || vCount >= MAX_SINGLE_MERGE_VERTS) {
    const keepLive: UnpooledFallback = (target) => {
      pushStaticLive()
      target.sourceLargePassthrough++
    }
    if (!poolLarge(keepLive)) keepLive(counts)
    return true
  }
  const range = effectiveRange(geo)
  if (!range) {
    pushLive(mesh, false, mesh, null, false, interiorHeld, nextClipped, nextTransversal)
    counts.liveOther++
    return true
  }
  const mergeSource: UnpooledFallback = (target) => {
    pushMerge(
      geo,
      singleMat,
      range[0],
      range[1],
      range[2],
      mesh.matrixWorld.clone(),
      mesh.matrixWorld.determinant() < 0,
      mesh.castShadow,
      mesh.receiveShadow,
      effMask,
      mesh.renderOrder,
      attrs,
      nextGate,
      nextTransversal,
      nextClipped,
      interiorHeld,
      interiorHeld ? mesh : undefined,
    )
    target.sourceMeshesMerged++
  }
  if (isDisplaced(singleMat) && poolLarge(mergeSource)) return true
  if (
    !interiorHeld &&
    !nextTransversal &&
    (ctx.hasSharedCollector ? true : !nextGate) &&
    range[2]
  ) {
    ctx.markProduced()
    ctx.singleCandidates.push({
      mesh,
      geometry: geo,
      material: singleMat,
      start: range[0],
      count: range[1],
      fullGeometry: true,
      attrs,
      detNegative: mesh.matrixWorld.determinant() < 0,
      layerMask: effMask,
      clipped: nextClipped,
      gate: nextGate,
    })
    return false
  }
  mergeSource(counts)
  return false
}
