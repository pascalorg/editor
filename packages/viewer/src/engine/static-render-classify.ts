import {
  Box3,
  type BufferGeometry,
  type Light,
  type Material,
  type Matrix4,
  type Mesh,
  type Object3D,
  Vector3,
} from 'three'
import { GRID_LAYER, OVERLAY_LAYER, SCENE_LAYER, ZONE_LAYER } from '../lib/layers'
import { hasWideUvSpan } from '../lib/materials/anti-tiling'
import { interiorSegments } from './static-render-collect'
import {
  type AttrSpec,
  type CullableMesh,
  displacementPad,
  flushBucket,
  type InteriorGatedChunk,
  type MergeBucket,
  type MergeSource,
  type TransversalGate,
  type TransversalGatedChunk,
} from './static-render-merge'
import {
  classifyDrawableMesh,
  emptyMeshClassifyCounts,
  hasColorDescendant,
  resolveDrawableLayer,
  subtreeHasSceneMarker,
  subtreeHasSceneRenderer,
} from './static-render-mesh-classify'
import { finalizeCollectedCandidates } from './static-render-pools'
import { SliceSources } from './static-render-sources'
import {
  type BakedSlice,
  type BakeSliceOptions,
  COLOR_LAYERS,
  computeDirectChildrenSignature,
  createCandidateCollector,
  createRangedMesh,
  type DisabledClip,
  type DiscoveredLevel,
  emptyBakeCounts,
  isDynamicLevelChild,
  isFurnitureGate,
  isWatchedStructure,
  type LinkedTemplateContainer,
  type LiveEntry,
  type MultiMatCandidate,
  resolveLevelObjectId,
  type ShadowLight,
  type SingleCandidate,
  type WatchedAncestor,
} from './static-render-types'

export * from './static-render-types'

const NON_SCENE_OVERLAY_MASK = (1 << OVERLAY_LAYER) | (1 << ZONE_LAYER)
const CELL_XZ_M = 64
const CELL_Y_M = 32
const _vec3 = new Vector3()

export function bakeSlice(root: Object3D, opts: BakeSliceOptions): BakedSlice {
  const t0 = performance.now()
  if (!opts.skipMatrixUpdate) root.updateMatrixWorld(true)

  const levelObj = opts.levelObj ?? null
  const levelShadowOnly = opts.levelShadowOnly === true
  const initialClipped = opts.clipped === true
  const capturedSources = opts.capturedSources
  let sectionRoot: DisabledClip | null = null
  let islandRoot: Object3D | null = null
  let hasLinkedProxy = false
  const discoveredLevels: DiscoveredLevel[] = []
  const disabledClips: DisabledClip[] = []
  const watchedAncestors: WatchedAncestor[] = []
  const compilerRoots: Object3D[] = []
  const linkedTemplateContainers: LinkedTemplateContainer[] = []
  const linkedTemplateContainerSet = new Set<Object3D>()
  const bakedStatic: CullableMesh[] = []
  const bakedInstanced: CullableMesh[] = []
  const gatedBaked: CullableMesh[] = []
  const interiorGated: InteriorGatedChunk[] = []
  const transversalGates: TransversalGate[] = []
  const transversalGated: TransversalGatedChunk[] = []
  const liveObjects: LiveEntry[] = []
  const lights: ShadowLight[] = []
  const ownedGeometries: BufferGeometry[] = []
  const proxyGeometries: BufferGeometry[] = []
  const ownedProxies: Mesh[] = []
  const bakedTopLevelRoots = new Set<Object3D>()
  const bakedIslandChildren = new Set<Object3D>()
  const sources = opts.sources ?? new SliceSources()

  const mergeBuckets = new Map<string, MergeBucket>()
  const singleCandidates: SingleCandidate[] = []
  const multiMatCandidates: MultiMatCandidate[] = []

  let topLevelProduced = false
  let liveLinkedVisual = 0
  const meshCounts = emptyMeshClassifyCounts()

  const pushLive = (
    object: Object3D,
    isGroup: boolean,
    source: Object3D = object,
    worldBounds: Box3 | null = null,
    alwaysUpdateMatrix = false,
    checkLayerMask = false,
    clipped = initialClipped,
    transversalRoot: Object3D | null = null,
  ) => {
    topLevelProduced = true
    capturedSources?.add(source)
    liveObjects.push({
      object,
      source,
      isGroup: isGroup || object.children.length > 0,
      isBatched: 'isBatchedMesh' in object,
      alwaysUpdateMatrix,
      checkLayerMask,
      clipped,
      transversalRoot,
      lastChild: isGroup || object.children.length > 0 ? (object.children[0] ?? null) : null,
      worldBounds,
    })
  }

  const splitCells = !levelObj
  const pushMerge = (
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
  ) => {
    topLevelProduced = true
    let cellKey = '0,0,0'
    if (splitCells && !gate && !transversalRoot && !interiorHeld) {
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      if (geometry.boundingBox) {
        geometry.boundingBox.getCenter(_vec3).applyMatrix4(matrix)
        cellKey = `${Math.floor(_vec3.x / CELL_XZ_M)},${Math.floor(_vec3.y / CELL_Y_M)},${Math.floor(_vec3.z / CELL_XZ_M)}`
      }
    }
    let attrSig = ''
    for (let i = 0; i < attrs.length; i++) attrSig += `${attrs[i]!.name}:${attrs[i]!.itemSize},`
    const wideUv = hasWideUvSpan(geometry, material)
    const key = `${material.id}|${castShadow ? 1 : 0}|${receiveShadow ? 1 : 0}|${layerMask}|${renderOrder}|${attrSig}|${cellKey}|${gate ? gate.id : 0}|${transversalRoot ? transversalRoot.id : 0}|${clipped ? 1 : 0}|${interiorHeld ? 1 : 0}|${wideUv ? 1 : 0}`
    let bucket = mergeBuckets.get(key)
    if (!bucket) {
      bucket = {
        material,
        castShadow,
        receiveShadow,
        layerMask,
        renderOrder,
        attrs,
        gate,
        transversalRoot,
        clipped,
        interiorHeld,
        wideUv,
        sources: [],
      }
      mergeBuckets.set(key, bucket)
    }
    bucket.sources.push({ geometry, start, count, fullGeometry, matrix, detNegative, sourceMesh })
  }

  const meshCtx = {
    hasSharedCollector: Boolean(opts.sharedCollector),
    counts: meshCounts,
    singleCandidates,
    multiMatCandidates,
    markProduced: () => {
      topLevelProduced = true
    },
    markCaptured: (obj: Object3D) => {
      capturedSources?.add(obj)
    },
    pushLive,
    pushMerge,
  }

  const registerLinkedTemplateContainer = (container: Object3D | null, isClipped: boolean) => {
    if (!container || container === root || linkedTemplateContainerSet.has(container)) return
    linkedTemplateContainerSet.add(container)
    linkedTemplateContainers.push({ container, clipped: isClipped })
  }

  const visit = (
    obj: Object3D,
    gate: Object3D | null,
    transversalRoot: Object3D | null,
    clipped: boolean,
  ): void => {
    if (obj.userData.compilerProxy === true || obj.userData.staticRenderLive === true) return

    if (obj.userData.linkedLevelProxy === true) hasLinkedProxy = true

    if (opts.stopAtLevels && obj !== root) {
      const levelId = resolveLevelObjectId(obj, opts.levelIdByObject)
      if (levelId) {
        topLevelProduced = true
        // Real Pascal building Groups do not set `userData.kind = 'building'`; discover the
        // building container from the level's parent so `LinkedLevelSystem` `publishGroup`
        // `linkedTemplate` replacements are always scanned dynamically.
        registerLinkedTemplateContainer(obj.parent, clipped)
        discoveredLevels.push({ levelId, object: obj, clipped })
        return
      }
    }

    if (
      obj.name === 'compiled-root' ||
      obj.name === 'compiled-model' ||
      obj.name.startsWith('compiled-storey:')
    ) {
      topLevelProduced = true
      compilerRoots.push(obj)
      return
    }

    if (
      obj !== levelObj &&
      (isWatchedStructure(obj) ||
        (opts.stopAtLevels &&
          sectionRoot !== null &&
          obj.parent === sectionRoot &&
          !('isMesh' in obj)))
    ) {
      const kind = obj.userData.kind
      if (kind !== 'level' && !opts.levelIdByObject?.has(obj)) {
        watchedAncestors.push({
          object: obj,
          visible: obj.visible,
          layerMask: obj.layers.mask,
          childSig: computeDirectChildrenSignature(obj),
        })
      }
    }

    // Track buildings dynamically so `LinkedLevelSystem` `publishGroup` replacements of
    // `linkedTemplate` children are always discovered live without rebaking `__root__`.
    if (opts.stopAtLevels && obj.userData.kind === 'building') {
      topLevelProduced = true
      registerLinkedTemplateContainer(obj, clipped)
    }

    // Runtime-managed batch/proxy children (`item-batch`, `linkedVisual`,
    // `linkedTemplate`) mutate visibility/count/geometry dynamically — never prune them
    // when hidden at bake time and never freeze their world bounds.
    if (isDynamicLevelChild(obj)) {
      if (levelObj && obj.parent === levelObj) {
        topLevelProduced = true
        capturedSources?.add(obj)
        return
      }
      if (obj.userData.linkedTemplate === true) {
        if ('isBatchedMesh' in obj) meshCounts.liveBatched++
        else meshCounts.liveInstanced++
        if (opts.stopAtLevels && obj.parent && obj.parent !== root) {
          topLevelProduced = true
          registerLinkedTemplateContainer(obj.parent, clipped)
          capturedSources?.add(obj)
          return
        }
        if (obj.parent && linkedTemplateContainerSet.has(obj.parent)) {
          topLevelProduced = true
          capturedSources?.add(obj)
          return
        }
        pushLive(obj, false, obj, null, false, false, clipped)
        return
      }
      const isMeshLike = 'isMesh' in obj || 'isInstancedMesh' in obj || 'isBatchedMesh' in obj
      pushLive(
        obj,
        !isMeshLike,
        obj,
        null,
        false,
        obj.userData.linkedVisual === true,
        clipped,
        transversalRoot,
      )
      if (obj.userData.linkedVisual === true) liveLinkedVisual++
      else if ('isBatchedMesh' in obj) meshCounts.liveBatched++
      else if ('isInstancedMesh' in obj) meshCounts.liveInstanced++
      else meshCounts.liveOther++
      return
    }

    // Rock batches start with `visible = false` at exterior orbit and toggle live when the
    // camera approaches.
    if (obj.name.startsWith('rock-batch-')) {
      pushLive(obj, !('isMesh' in obj), obj, null, false, false, clipped, transversalRoot)
      meshCounts.liveOther++
      return
    }

    // `updateLawnLOD` shows the blade chunks and the flowers of a lawn as the camera comes near.
    // Its ground, and the lawns of a portable bake, are merged like any other mesh.
    if (
      !obj.visible &&
      obj.parent?.name === 'lawn-detail' &&
      /^lawn-(blades|flowers)/.test(obj.name)
    ) {
      pushLive(obj, false, obj, null, false, true, clipped, transversalRoot)
      meshCounts.liveOther++
      return
    }

    // Ceiling caps start with `visible = false` when ceiling tops are off and toggle live later.
    if (obj.name === 'ceiling-cap' && 'isMesh' in obj) {
      pushLive(obj, false, obj, null, false, false, clipped, transversalRoot)
      meshCounts.liveOther++
      return
    }

    // Room shadow spots mount with `visible = false` outdoors and toggle live when entering
    // an enclosed room; collect-time `isAttachedAndVisible` skips them while hidden.
    if ('isLight' in obj && (obj as Light).isLight && (obj.layers.mask & COLOR_LAYERS) !== 0) {
      topLevelProduced = true
      lights.push(obj as ShadowLight)
      if (!obj.visible || obj.children.length > 0) return
    }

    let nextGate = gate
    if (!obj.visible) {
      if (isFurnitureGate(obj)) nextGate = obj
      else return
    } else if (isFurnitureGate(obj)) {
      nextGate = obj
    }

    if (
      obj.animations.length > 0 ||
      obj.userData.itemHasAnimations === true ||
      obj.userData.dynamicPart === true ||
      obj.name === 'elevator-cab' ||
      obj.name.startsWith('landing-door-') ||
      obj.name.startsWith('cab-door-')
    ) {
      pushLive(obj, true, obj, null, true, false, clipped, transversalRoot)
      meshCounts.liveOther++
      return
    }

    // Transversal items (tower sail, facade curtain wall, atrium, shafts) dynamically attach,
    // detach, and recreate `StoreyDisplay` derived meshes deep inside their subtree on every
    // Editor <-> Level-Switch <-> Solo <-> Drone <-> Walk transition — always keep their root live.
    const transClip = obj.userData.transversalClipGroup as DisabledClip | undefined
    if (transClip && transClip.isClippingGroup && !transversalRoot) {
      pushLive(obj, true, obj, null, false, false, clipped, null)
      meshCounts.liveOther++
      return
    }
    const nextTransversal = transversalRoot

    let nextClipped = clipped
    const clip = obj as DisabledClip
    if (clip.isClippingGroup) {
      if (clip.name === 'scene-renderer' && !sectionRoot) {
        sectionRoot = clip
        topLevelProduced = true
        nextClipped = true
      } else if (
        nextTransversal &&
        clip === (nextTransversal.userData.transversalClipGroup as unknown)
      ) {
        // Tracked via transversalGates above; do not add to disabledClips.
      } else if (clip.enabled && clip.clippingPlanes?.length) {
        pushLive(obj, true, obj, null, false, false, clipped, nextTransversal)
        meshCounts.liveOther++
        return
      } else {
        disabledClips.push(clip)
      }
    }

    if (obj.userData.linkedVisual === true || obj.constructor?.name === 'LinkedVisual') {
      pushLive(obj, true, obj, null, false, true, nextClipped, nextTransversal)
      liveLinkedVisual++
      return
    }
    if ('isLOD' in obj && (obj as { isLOD?: boolean }).isLOD) {
      if (!hasColorDescendant(obj)) return
      pushLive(obj, true, obj, null, false, false, nextClipped, nextTransversal)
      meshCounts.liveOther++
      return
    }

    let keptLiveSubtree = false
    const isDrawable = 'isMesh' in obj || 'isLine' in obj || 'isPoints' in obj || 'isSprite' in obj
    if (isDrawable) {
      const layerInfo = resolveDrawableLayer(obj, levelShadowOnly)
      if (layerInfo.drawable) {
        const effMask = layerInfo.layerMask
        const interiorHeld = layerInfo.interiorHeld || sources.follows(obj)
        if (
          (effMask & NON_SCENE_OVERLAY_MASK) !== 0 &&
          (effMask & ((1 << SCENE_LAYER) | (1 << GRID_LAYER))) === 0
        ) {
          keptLiveSubtree = true
        } else if (
          (effMask & (1 << GRID_LAYER)) !== 0 ||
          !('isMesh' in obj) ||
          // Its batch takes a tree once its tile is quiet: a merged copy would be drawn as well.
          obj.name === 'tree-near' ||
          // A stale root slice rebakes the whole scene: models outside the levels stay live.
          (opts.stopAtLevels && sources.insideItem)
        ) {
          pushLive(obj, false, obj, null, false, interiorHeld, nextClipped, nextTransversal)
          meshCounts.liveOther++
          keptLiveSubtree = true
        } else {
          keptLiveSubtree = classifyDrawableMesh(
            meshCtx,
            obj as Mesh,
            effMask,
            interiorHeld,
            nextGate,
            nextTransversal,
            nextClipped,
          )
          if (!keptLiveSubtree && !interiorHeld) sources.addBaked(obj)
        }
      } else {
        capturedSources?.delete(obj)
        sources.addHeld(obj)
      }
    }

    if (keptLiveSubtree) return
    sources.visitChildren(obj, (child) => visit(child, nextGate, nextTransversal, nextClipped))
  }

  const hasSceneRenderer =
    opts.stopAtLevels === true && root.children.some((c) => subtreeHasSceneRenderer(c))

  const visitTopLevelContainer = (container: Object3D, recordSet: Set<Object3D>) => {
    for (let i = 0; i < container.children.length; i++) {
      const child = container.children[i]!
      if (opts.stopAtLevels && container === root && child.name === 'island-root') {
        islandRoot = child
        recordSet.add(child)
        visitTopLevelContainer(child, bakedIslandChildren)
        continue
      }
      // In full Pascal scenes (with `scene-renderer`), keep non-scene Groups under `scene` or
      // `island-root` (e.g. ToolManager, DoorPreview, gizmos, handles) live and unbaked.
      if (
        hasSceneRenderer &&
        !('isMesh' in child) &&
        !('isLight' in child) &&
        !subtreeHasSceneMarker(child, opts.levelIdByObject)
      ) {
        continue
      }
      topLevelProduced = false
      visit(child, null, null, initialClipped)
      if (topLevelProduced) recordSet.add(child)
    }
  }
  visitTopLevelContainer(root, bakedTopLevelRoots)

  const flushBucketsNow = () => {
    let totalVerts = 0
    let totalTris = 0
    for (const bucket of mergeBuckets.values()) {
      const meshes: Mesh[] = []
      const chunkSources: MergeSource[][] = []
      const { verts, tris } = flushBucket(bucket, meshes, chunkSources)
      totalVerts += verts
      totalTris += tris
      const pad = displacementPad(bucket.material)
      for (const [i, m] of meshes.entries()) {
        ownedGeometries.push(m.geometry)
        const bounds = (m.geometry.boundingBox ?? new Box3()).clone()
        if (pad > 0) bounds.expandByScalar(pad)
        if (bucket.transversalRoot) {
          transversalGated.push({
            mesh: m,
            worldBounds: bounds,
            gate: bucket.gate,
            clipped: bucket.clipped,
            transversalRoot: bucket.transversalRoot,
          })
        } else if (bucket.interiorHeld) {
          interiorGated.push({
            ...createRangedMesh(m, interiorSegments(chunkSources[i]!, pad)),
            worldBounds: bounds,
            gate: bucket.gate,
            clipped: bucket.clipped,
          })
        } else if (bucket.gate) {
          gatedBaked.push({
            mesh: m,
            worldBounds: bounds,
            gate: bucket.gate,
            clipped: bucket.clipped,
          })
        } else {
          bakedStatic.push({ mesh: m, worldBounds: bounds, gate: null, clipped: bucket.clipped })
        }
      }
    }
    mergeBuckets.clear()
    slice.counts.outputMergedMeshes = bakedStatic.length
    slice.counts.outputInstancedMeshes = bakedInstanced.length
    slice.counts.outputGatedMeshes =
      gatedBaked.length + interiorGated.length + transversalGated.length
    slice.counts.liveObjects = liveObjects.length
    slice.counts.bakedVertices += totalVerts
    slice.counts.bakedTriangles += Math.round(totalTris)
  }

  const slice: BakedSlice = {
    key: opts.key,
    levelObj,
    clipped: initialClipped,
    bakedY: levelObj ? levelObj.position.y : 0,
    bakedChildSig: levelObj ? computeDirectChildrenSignature(levelObj) : 0,
    pendingBake: false,
    hasLinkedProxy,
    sectionRoot,
    islandRoot,
    discoveredLevels,
    disabledClips,
    watchedAncestors,
    compilerRoots,
    linkedTemplateContainers,
    bakedStatic,
    bakedInstanced,
    gatedBaked,
    interiorGated,
    transversalGates,
    transversalGated,
    liveObjects,
    lights,
    ownedGeometries,
    proxyGeometries,
    ownedProxies,
    bakedTopLevelRoots,
    bakedIslandChildren,
    sources,
    counts: {
      ...emptyBakeCounts(),
      ...meshCounts,
      lastBakeMs: Math.round((performance.now() - t0) * 10) / 10,
      liveObjects: liveObjects.length,
      liveLinkedVisual,
      lights: lights.length,
    },
  }

  const targetCollector = opts.sharedCollector ?? createCandidateCollector()
  for (let i = 0; i < multiMatCandidates.length; i++) {
    const c = multiMatCandidates[i]!
    c.sliceKey = opts.key
    targetCollector.multiMat.push(c)
  }
  for (let i = 0; i < singleCandidates.length; i++) {
    const c = singleCandidates[i]!
    c.sliceKey = opts.key
    targetCollector.single.push(c)
  }
  targetCollector.pushMergeBySlice.set(opts.key, pushMerge)
  targetCollector.pushLiveBySlice.set(opts.key, pushLive)
  targetCollector.flushBySlice.set(opts.key, flushBucketsNow)
  targetCollector.bucketsBySlice.set(opts.key, mergeBuckets)

  if (!opts.sharedCollector) {
    finalizeCollectedCandidates(targetCollector, new Map([[opts.key, slice]]))
    slice.counts.lastBakeMs = Math.round((performance.now() - t0) * 10) / 10
  }
  return slice
}
