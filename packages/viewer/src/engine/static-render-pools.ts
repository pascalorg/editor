import {
  Box3,
  type BufferGeometry,
  InstancedMesh,
  type Material,
  Matrix4,
  type Object3D,
  StaticDrawUsage,
} from 'three'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { bindSurfaceDepth } from '../lib/surface-depth'
import { type CrossStoreyMesh, claimCrossStoreyBuckets } from './static-render-cross-storey'
import {
  buildInstancedGroup,
  type CullableMesh,
  computeStaticWorldBounds,
  displacementPad,
  effectiveRange,
  makeSubGroupProxy,
  rangeProxyGeometry,
} from './static-render-merge'
import type { FrameView } from './static-render-steady'
import { type InstanceSource, StoreyBands } from './static-render-storey-bands'
import {
  type BakedSlice,
  COLOR_LAYERS,
  createPoolSource,
  dispatchObjectDispose,
  type MultiMatCandidate,
  type PoolSource,
  ROOT_SLICE,
  type SharedCandidateCollector,
  type SingleCandidate,
} from './static-render-types'

const _mirrorScale = new Matrix4().makeScale(-1, 1, 1)
const POOL_INSTANCE_MIN_COUNT = 2
const POOL_INSTANCE_MIN_VERTS = 4096
const LOCAL_INSTANCE_MIN_COUNT = 3
const LOCAL_INSTANCE_MIN_VERTS = 8192
const MAX_SINGLE_MERGE_VERTS = 12000
const SHADOW_ONLY_MASK = 1 << SHADOW_ONLY_LAYER

const HIDDEN = 0
const COLOR = 1
const SHADOW = 2

export type DynamicPoolInstance = {
  /** Owning levelId, or null for the root slice. */
  levelId: string | null
  /** Optional furniture gate ancestor; when present, instance only draws while gate is visible. */
  gate: Object3D | null
  source: PoolSource | null
  /** Pre-multiplied world matrix (already includes `_mirrorScale` if `mirrored`). */
  matrix: Matrix4
  /** World bounding box for tight AABB updates when repacking. */
  bounds: Box3 | null
}

export type DynamicInstancedPool = {
  mesh: InstancedMesh
  /** Lazily created shadow-only sibling (`SHADOW_ONLY_LAYER`) so shadow-only levels never race with `mesh.instanceMatrix` on the WebGPU queue. */
  shadowOnlyMesh: InstancedMesh | null
  mirrored: boolean
  clipped: boolean
  /** Some instance can show or hide without its storey changing. */
  hasGates: boolean
  instances: DynamicPoolInstance[]
  /** 1 for each instance packed in `mesh`, and in `shadowOnlyMesh`. */
  colorSlots: Uint8Array
  shadowSlots: Uint8Array
  worldBounds: Box3
  lastSignature: string
  lastCount: number
  lastShadowCount: number
}

export function buildDynamicInstancedPool(
  geo: BufferGeometry,
  mat: Material,
  items: readonly {
    levelId: string | null
    gate?: Object3D | null
    source?: PoolSource | null
    world: Matrix4
  }[],
  flags: {
    castShadow: boolean
    receiveShadow: boolean
    layerMask: number
    renderOrder: number
    mirrored: boolean
    clipped: boolean
  },
  range?: { start: number; count: number },
  proxyGeometries?: BufferGeometry[],
): DynamicInstancedPool {
  const targetGeo = range ? rangeProxyGeometry(geo, range.start, range.count, proxyGeometries) : geo
  const inst = new InstancedMesh(targetGeo, mat, items.length)
  inst.name = 'static-scene-instanced-pool'
  inst.instanceMatrix.setUsage(StaticDrawUsage)
  if (flags.mirrored) {
    inst.scale.x = -1
    inst.updateMatrix()
    inst.matrixWorld.copy(inst.matrix)
  }
  inst.matrixAutoUpdate = false
  inst.matrixWorldAutoUpdate = false
  inst.castShadow = flags.castShadow
  inst.receiveShadow = flags.receiveShadow
  inst.layers.mask = flags.layerMask
  inst.renderOrder = flags.renderOrder
  inst.frustumCulled = true
  inst.userData = { pascalExport: 'strip', staticBakedMesh: true }
  bindSurfaceDepth(inst, mat)

  if (!geo.boundingBox) geo.computeBoundingBox()
  const pad = displacementPad(mat)
  const worldBounds = new Box3()
  const instances: DynamicPoolInstance[] = new Array(items.length)
  let hasGates = false

  for (let k = 0; k < items.length; k++) {
    const { levelId, gate = null, source = null, world } = items[k]!
    if (gate || source) hasGates = true
    const stored = flags.mirrored ? new Matrix4().multiplyMatrices(_mirrorScale, world) : world
    inst.setMatrixAt(k, stored)
    let instBounds: Box3 | null = null
    if (geo.boundingBox) {
      instBounds = geo.boundingBox.clone().applyMatrix4(world)
      if (pad > 0) instBounds.expandByScalar(pad)
      worldBounds.union(instBounds)
    }
    instances[k] = { levelId, gate, source, matrix: stored, bounds: instBounds }
  }
  inst.instanceMatrix.needsUpdate = true
  inst.computeBoundingBox()
  inst.computeBoundingSphere()

  return {
    mesh: inst,
    shadowOnlyMesh: null,
    mirrored: flags.mirrored,
    clipped: flags.clipped,
    hasGates,
    instances,
    colorSlots: new Uint8Array(items.length),
    shadowSlots: new Uint8Array(items.length),
    worldBounds,
    lastSignature: '',
    lastCount: items.length,
    lastShadowCount: 0,
  }
}

function ensureShadowOnlyMesh(pool: DynamicInstancedPool): InstancedMesh {
  if (pool.shadowOnlyMesh) return pool.shadowOnlyMesh
  const base = pool.mesh
  const shadowMesh = new InstancedMesh(base.geometry, base.material, pool.instances.length)
  shadowMesh.name = 'static-scene-instanced-pool-shadow'
  shadowMesh.instanceMatrix.setUsage(StaticDrawUsage)
  if (pool.mirrored) {
    shadowMesh.scale.x = -1
    shadowMesh.updateMatrix()
    shadowMesh.matrixWorld.copy(shadowMesh.matrix)
  }
  shadowMesh.matrixAutoUpdate = false
  shadowMesh.matrixWorldAutoUpdate = false
  shadowMesh.castShadow = true
  shadowMesh.receiveShadow = false
  shadowMesh.layers.mask = SHADOW_ONLY_MASK
  shadowMesh.renderOrder = base.renderOrder
  shadowMesh.frustumCulled = false
  shadowMesh.userData = { pascalExport: 'strip', staticBakedMesh: true }
  pool.shadowOnlyMesh = shadowMesh
  return shadowMesh
}

/**
 * Finalizes single- and multi-material candidates across one or more slices.
 * When `sharedPools` is provided, repeated geometries become cross-level zero-copy
 * `DynamicInstancedPool`s; otherwise they become local slice `bakedInstanced` meshes.
 */
export function finalizeCollectedCandidates(
  collector: SharedCandidateCollector,
  sliceByKey: Map<string, BakedSlice>,
  sharedPools?: DynamicInstancedPool[],
  poolProxyGeometries?: BufferGeometry[],
  crossStorey?: CrossStoreyMesh[],
): void {
  const minCount = sharedPools ? POOL_INSTANCE_MIN_COUNT : LOCAL_INSTANCE_MIN_COUNT
  const minVerts = sharedPools ? POOL_INSTANCE_MIN_VERTS : LOCAL_INSTANCE_MIN_VERTS
  const bands = sharedPools && new StoreyBands(sliceByKey)
  const ownerOf = (c: { sliceKey?: string }) => sliceByKey.get(c.sliceKey!)!

  const emitInstanced = (
    first: SingleCandidate | MultiMatCandidate,
    material: Material,
    sources: readonly InstanceSource[],
    range?: { start: number; count: number },
  ) => {
    const flags = {
      castShadow: first.mesh.castShadow,
      receiveShadow: first.mesh.receiveShadow,
      layerMask: first.layerMask,
      renderOrder: first.mesh.renderOrder,
      mirrored: first.detNegative,
      clipped: first.clipped,
    }
    if (sharedPools) {
      const { geometry } = first
      for (const band of bands!.split(sources, geometry, range)) {
        const items = band.flatMap(({ sliceKey, gate, source, worlds }) => {
          const levelId = sliceKey === ROOT_SLICE ? null : sliceKey
          return worlds.map((world) => ({ levelId, gate, source, world }))
        })
        sharedPools.push(
          buildDynamicInstancedPool(geometry, material, items, flags, range, poolProxyGeometries),
        )
      }
      return
    }
    const owner = ownerOf(first)
    const entry = buildInstancedGroup(
      first.geometry,
      material,
      sources.flatMap(({ worlds }) => worlds),
      flags,
      range,
      owner.proxyGeometries,
    )
    entry.clipped = first.clipped
    owner.bakedInstanced.push(entry)
  }

  const pushLiveGroups = (c: MultiMatCandidate) => {
    if (c.nonBakeableGroups.length === 0) return
    const owner = ownerOf(c)
    const proxy = makeSubGroupProxy(c.mesh, c.nonBakeableGroups, owner.proxyGeometries)
    proxy.layers.mask = c.layerMask
    owner.ownedProxies.push(proxy)
    collector.pushLiveBySlice.get(c.sliceKey!)!(
      proxy,
      false,
      c.mesh,
      computeStaticWorldBounds(c.mesh, c.materials),
      false,
      c.interiorHeld,
      c.clipped,
    )
    owner.counts.sourceMultiMatSplit++
  }

  // 1) Multi-material candidates
  const mmGroups = new Map<string, MultiMatCandidate[]>()
  for (let i = 0; i < collector.multiMat.length; i++) {
    const c = collector.multiMat[i]!
    const matSig = c.materials.map((m) => m?.id ?? 0).join(',')
    const dr = c.geometry.drawRange
    const key =
      c.interiorHeld || (!sharedPools && c.gate) || c.transversalRoot
        ? `g:${i}`
        : `${c.geometry.id}|${matSig}|${dr.start}:${dr.count}|${c.mesh.castShadow ? 1 : 0}|${c.mesh.receiveShadow ? 1 : 0}|${c.layerMask}|${c.mesh.renderOrder}|${c.detNegative ? 1 : 0}|${c.clipped ? 1 : 0}`
    const list = mmGroups.get(key)
    if (list) list.push(c)
    else mmGroups.set(key, [c])
  }

  for (const list of mmGroups.values()) {
    const first = list[0]!
    const vCount = first.geometry.attributes.position!.count
    // Three transforms instanced normals but not instanced tangents.
    const canPool =
      !first.interiorHeld &&
      !first.transversalRoot &&
      !first.geometry.attributes.tangent &&
      (sharedPools ? true : !first.gate) &&
      list.length >= 2 &&
      vCount * list.length > minVerts
    if (canPool) {
      const sources = list.map((c) => ({
        sliceKey: c.sliceKey!,
        gate: c.gate,
        source: null,
        worlds: [c.mesh.matrixWorld.clone()],
      }))
      for (const grp of first.bakeableGroups) {
        const range = effectiveRange(first.geometry, grp.start, grp.count)
        if (!range) continue
        const material = first.materials[grp.materialIndex ?? 0]!
        emitInstanced(first, material, sources, { start: range[0], count: range[1] })
      }
      for (const c of list) {
        ownerOf(c).counts.sourceMultiMatInstanced++
        pushLiveGroups(c)
      }
      continue
    }
    for (const c of list) {
      const owner = ownerOf(c)
      if (vCount > MAX_SINGLE_MERGE_VERTS * 2) {
        collector.pushLiveBySlice.get(c.sliceKey!)!(
          c.mesh,
          false,
          c.mesh,
          computeStaticWorldBounds(c.mesh, c.materials),
          false,
          c.interiorHeld,
          c.clipped,
        )
        owner.counts.liveMultiMat++
        continue
      }
      const pushMerge = collector.pushMergeBySlice.get(c.sliceKey!)!
      const world = c.mesh.matrixWorld.clone()
      for (const grp of c.bakeableGroups) {
        const range = effectiveRange(c.geometry, grp.start, grp.count)
        if (!range) continue
        pushMerge(
          c.geometry,
          c.materials[grp.materialIndex ?? 0]!,
          range[0],
          range[1],
          range[2],
          world,
          c.detNegative,
          c.mesh.castShadow,
          c.mesh.receiveShadow,
          c.layerMask,
          c.mesh.renderOrder,
          c.attrs,
          c.gate,
          c.transversalRoot ?? null,
          c.clipped,
          c.interiorHeld,
          c.interiorHeld ? c.mesh : undefined,
        )
      }
      pushLiveGroups(c)
      owner.counts.sourceMeshesMerged++
    }
  }

  // 2) Single-material candidates
  const instGroups = new Map<string, SingleCandidate[]>()
  for (const c of collector.single) {
    const key = `${c.geometry.id}|${c.material.id}|${c.mesh.castShadow ? 1 : 0}|${c.mesh.receiveShadow ? 1 : 0}|${c.layerMask}|${c.mesh.renderOrder}|${c.detNegative ? 1 : 0}|${c.clipped ? 1 : 0}`
    const list = instGroups.get(key)
    if (list) list.push(c)
    else instGroups.set(key, [c])
  }

  for (const candidates of instGroups.values()) {
    const items = keepPoolable(candidates, sliceByKey)
    if (items.length === 0) continue
    const first = items[0]!
    const vCount = first.geometry.attributes.position!.count
    const instanceCount = items.reduce((sum, c) => sum + (c.matrices?.length ?? 1), 0)
    if (
      !first.geometry.attributes.tangent &&
      instanceCount >= minCount &&
      (vCount * instanceCount > minVerts || items.some((c) => c.poolSmall))
    ) {
      const sources = items.map((c) => ({
        sliceKey: c.sliceKey!,
        gate: c.gate ?? null,
        source: c.unpooled ? createPoolSource(c.mesh) : null,
        worlds: c.matrices ?? [c.mesh.matrixWorld.clone()],
      }))
      emitInstanced(first, first.material, sources)
      for (const c of items) ownerOf(c).counts.sourceMeshesInstanced++
      continue
    }
    for (const c of items) {
      const { counts } = ownerOf(c)
      if (c.unpooled) {
        c.unpooled(counts)
        continue
      }
      collector.pushMergeBySlice.get(c.sliceKey!)!(
        c.geometry,
        c.material,
        c.start,
        c.count,
        c.fullGeometry,
        c.mesh.matrixWorld.clone(),
        c.detNegative,
        c.mesh.castShadow,
        c.mesh.receiveShadow,
        c.layerMask,
        c.mesh.renderOrder,
        c.attrs,
        c.gate ?? null,
        null,
        c.clipped,
        false,
      )
      counts.sourceMeshesMerged++
    }
  }

  if (crossStorey) claimCrossStoreyBuckets(collector.bucketsBySlice, sliceByKey, crossStorey)
  for (const flush of collector.flushBySlice.values()) flush()
}

/** Sends sources that must repeat across storeys back to their own path when they do not. */
function keepPoolable(
  candidates: SingleCandidate[],
  sliceByKey: ReadonlyMap<string, BakedSlice>,
): SingleCandidate[] {
  if (!candidates.some((c) => c.unpooled)) return candidates
  const storeys = new Set(candidates.map((c) => c.sliceKey).filter((key) => key !== ROOT_SLICE))
  if (storeys.size >= 2) return candidates
  return candidates.filter((c) => {
    c.unpooled?.(sliceByKey.get(c.sliceKey!)!.counts)
    return !c.unpooled
  })
}

function instanceState(
  item: DynamicPoolInstance,
  view: FrameView,
  visible: ReadonlySet<string>,
  shadowOnly: ReadonlySet<string> | null,
  shadowsRendering: boolean,
): number {
  const level =
    item.levelId === null || visible.has(item.levelId)
      ? COLOR
      : shadowOnly?.has(item.levelId)
        ? SHADOW
        : HIDDEN
  if (level === HIDDEN || (item.gate && !view.shows(item.gate))) return HIDDEN
  if (!item.source) return level
  const { mesh } = item.source
  if (view.drifted(item.source) || !view.shows(mesh)) return HIDDEN
  if (level === SHADOW) return SHADOW
  if ((mesh.layers.mask & COLOR_LAYERS) !== 0) return COLOR
  return shadowsRendering && (mesh.layers.mask & SHADOW_ONLY_MASK) !== 0 ? SHADOW : HIDDEN
}

/** Uploads matrices only when `slots` picks other instances than the last pack of `target`. */
function packInstances(
  instances: readonly DynamicPoolInstance[],
  slots: Uint8Array,
  target: InstancedMesh,
): number {
  let out = 0
  for (let k = 0; k < instances.length; k++) {
    if (slots[k]) target.setMatrixAt(out++, instances[k]!.matrix)
  }
  target.count = out
  if (out > 0) target.instanceMatrix.needsUpdate = true
  return out
}

/** Draws drifted sources natively, exactly as they were drawn before pooling. */
function collectDriftedSources(
  pool: DynamicInstancedPool,
  view: FrameView,
  visible: ReadonlySet<string>,
  shadowOnly: ReadonlySet<string> | null,
  target: Object3D[],
): void {
  let last: PoolSource | null = null
  for (const { source, levelId, gate } of pool.instances) {
    if (!source?.drifted || source === last) continue
    last = source
    if (levelId !== null && !visible.has(levelId) && !shadowOnly?.has(levelId)) continue
    if (gate && !view.shows(gate)) continue
    if (view.shows(source.mesh)) target.push(source.mesh)
  }
}

/**
 * Repacks `pool.mesh` (color + shadow for visible levels) and, when shadow-only instances exist,
 * lazily repacks a dedicated `SHADOW_ONLY_LAYER` sibling (`pool.shadowOnlyMesh`) so shadow and
 * color passes never overwrite the same `instanceMatrix` GPU buffer within one WebGPU frame.
 */
export function syncAndCollectDynamicPools(
  pools: readonly DynamicInstancedPool[],
  view: FrameView,
  visibleBakedLevels: ReadonlySet<string>,
  visibilitySignature: string,
  shadowOnlyBakedLevels: ReadonlySet<string> | null,
  shadowOnlySignature: string,
  shadowsRendering: boolean,
  sectionClipActive: boolean,
  sectionClipShadows: boolean,
  active: Object3D[],
  clippedActive: Object3D[],
  cullables: { mesh: Object3D; worldBounds: CullableMesh['worldBounds'] }[],
): void {
  const levelsSig = `${visibilitySignature}|${shadowOnlyBakedLevels ? shadowOnlySignature : ''}`
  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i]!
    const { instances, colorSlots, shadowSlots, mesh } = pool
    if (pool.hasGates || pool.lastSignature !== levelsSig) {
      let colorChanged = pool.lastSignature === ''
      let shadowChanged = false
      let lastSource: PoolSource | null = null
      let state = HIDDEN
      for (let k = 0; k < instances.length; k++) {
        const item = instances[k]!
        // Instances of one source are contiguous and share every input of their state.
        if (!item.source || item.source !== lastSource) {
          state = instanceState(
            item,
            view,
            visibleBakedLevels,
            shadowOnlyBakedLevels,
            shadowsRendering,
          )
          lastSource = item.source
        }
        const color = Number(state === COLOR)
        if (colorSlots[k] !== color) {
          colorSlots[k] = color
          colorChanged = true
        }
        // Frames that reuse cached shadow maps keep the packed casters for the next refresh.
        const shadow = Number(state === SHADOW)
        if (shadowsRendering && shadowSlots[k] !== shadow) {
          shadowSlots[k] = shadow
          shadowChanged = true
        }
      }
      pool.lastSignature = levelsSig
      if (colorChanged) {
        pool.lastCount = packInstances(instances, colorSlots, mesh)
        pool.worldBounds.makeEmpty()
        for (let k = 0; k < instances.length; k++) {
          const { bounds } = instances[k]!
          if (colorSlots[k] && bounds) pool.worldBounds.union(bounds)
        }
        if (!pool.worldBounds.isEmpty()) {
          if (!mesh.boundingBox) mesh.boundingBox = new Box3()
          mesh.boundingBox.copy(pool.worldBounds)
          if (pool.mirrored) mesh.boundingBox.applyMatrix4(_mirrorScale)
          mesh.frustumCulled = false
        }
      }
      if (shadowChanged && mesh.castShadow) {
        pool.lastShadowCount = shadowSlots.includes(1)
          ? packInstances(instances, shadowSlots, ensureShadowOnlyMesh(pool))
          : 0
      }
    }
    const colorTarget = sectionClipActive && pool.clipped ? clippedActive : active
    if (pool.lastCount > 0) {
      mesh.visible = true
      colorTarget.push(mesh)
      if (!pool.worldBounds.isEmpty()) cullables.push({ mesh, worldBounds: pool.worldBounds })
    }
    if (shadowsRendering && pool.lastShadowCount > 0 && pool.shadowOnlyMesh) {
      pool.shadowOnlyMesh.visible = true
      if (sectionClipShadows && pool.clipped) clippedActive.push(pool.shadowOnlyMesh)
      else active.push(pool.shadowOnlyMesh)
    }
    if (pool.hasGates) {
      collectDriftedSources(pool, view, visibleBakedLevels, shadowOnlyBakedLevels, colorTarget)
    }
  }
}

export function disposeDynamicPools(
  pools: readonly DynamicInstancedPool[],
  proxyGeometries: readonly BufferGeometry[],
): void {
  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i]!
    dispatchObjectDispose(pool.mesh)
    pool.mesh.dispose()
    if (pool.shadowOnlyMesh) {
      dispatchObjectDispose(pool.shadowOnlyMesh)
      pool.shadowOnlyMesh.dispose()
      pool.shadowOnlyMesh = null
    }
  }
  for (let i = 0; i < proxyGeometries.length; i++) {
    proxyGeometries[i]!.dispose()
  }
}
