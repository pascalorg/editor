import {
  type BatchedMesh,
  Box3,
  type BufferGeometry,
  type Camera,
  type InstancedMesh,
  type Light,
  type LightShadow,
  type Material,
  Matrix4,
  type Mesh,
  Object3D,
  type OrthographicCamera,
  type Scene,
} from 'three'
import {
  type CasterReason,
  isTinyDecoration,
  recordCasterDelta,
  selectShadowCaster,
} from '../engine/shadow-plan'
import { managedLinkedProxyVersions } from '../systems/level/linked-proxy-versions'
import { readExpAbFlags } from './daylight/exp-ab-flags'
import {
  getLayoutRevision,
  isLayoutObserved,
  onlyCullingHooks,
  trackCullingHooks,
  withSuppressedLayoutRevision,
} from './layer-pass'
import { BATCHED_LAYER, POOLED_LIGHT_LAYER, SCENE_LAYER, SHADOW_ONLY_LAYER } from './layers'
import {
  linkedVisualSources,
  type VisualTier,
  visualTierChanged,
  watchWorldPose,
} from './linked-visual'
import {
  canSkipSubtreeScan,
  emitSkippedStaticRanges,
  isFoldBoundary,
  runWithFrozenSceneMatrices,
} from './scene-matrices-fast'
import { effectiveHeldReasons, modelLayerMask, sceneMaskIgnoring } from './scene-visibility'
import {
  advanceShadowFrame,
  type InstanceCaster,
  type InstanceShadowState,
  instanceStateChanged,
  markCachedShadows,
  materialDepthPolicy,
  releaseShadowLight,
  setShadowCoverage,
  shadowSubmissions,
} from './shadow-cache'
import { cascadesOf, isShadowCamera } from './shadow-cascades'
import { ensureSurfaceUV } from './surface-uv'

export { sceneContents } from '../engine/visibility-plan'

// Compose once for all passes. Custom updateMatrixWorld owns its subtree.
// The layout index observes structure, but direct transform and buffer edits need synchronous reads.
const BASE_UPDATE_MATRIX_WORLD = Object3D.prototype.updateMatrixWorld
const MATRIX = 16
const FULL_WALK_FRAMES = 240

/** Layers some pass of the frame may draw: everything but batched originals and harvested pooled lights. */
const COLOR_LAYERS = ~((1 << BATCHED_LAYER) | (1 << SHADOW_ONLY_LAYER) | (1 << POOLED_LIGHT_LAYER))
const SHADOW_LAYERS = 1 << SHADOW_ONLY_LAYER

const COLOR = 1
const SHADOW = 2
const CASTER = 4
const DRAWABLE = COLOR | SHADOW

type Memo = {
  object: Object3D
  staticStart: number
  staticEnd: number
  staticStamp: number
  local: Float64Array
  manualWorld?: Float64Array
  parent: Object3D | null
  visible: boolean
  heldCluster?: boolean
  batchedSource?: boolean
  batchHold?: ReturnType<typeof effectiveHeldReasons>
  slicesVisible?: boolean
  tier?: VisualTier
  visualOwner?: Memo
  tierSwap?: number
  auto?: boolean
  geometry: unknown
  positionVersion?: number
  indexVersion?: number
  clip?: string
  lastFullWalk: number
  wasCaster: boolean
  casterMask: number
  layerMask: number
  holds: number
  colorAside?: boolean
  idleStart: number
  idleEnd: number
  gateStart: number
  gateEnd: number
  managedProxyVersion?: number
  row?: StaticNode
  setAside: boolean
  drawn: boolean
  custom: boolean
  positionAttribute?: unknown
  indexAttribute?: unknown
  batchVersion?: number
  morphWeights?: number[]
  receiver?: symbol
  receiverGeometry?: unknown
  receiverVersion?: number
  receiverAttribute?: unknown
  receiverMatrices?: unknown
  receiverMatrixVersion?: number
  receiverCount?: number
  receiverBatchVersion?: number
  impactBound?: number
  shadowMaxPixels?: number
  depthPolicy?: DepthPolicy | DepthPolicy[]
  shadowBounds?: Box3
  instanceState?: InstanceShadowState
}
type Memoized = Object3D & { [MEMO]?: Memo }

const MEMO = Symbol('pascal:scene-matrices')

type ShadowLight = Light & { shadow?: LightShadow }
type Caster = Object3D & { geometry?: unknown }

function memoOf(object: Memoized): Memo {
  let memo = object[MEMO]
  if (!memo) {
    memo = {
      object,
      staticStart: 0,
      staticEnd: 0,
      staticStamp: 0,
      local: new Float64Array(MATRIX).fill(Number.NaN),
      parent: undefined as never,
      visible: object.visible,
      geometry: undefined,
      lastFullWalk: 0,
      wasCaster: false,
      casterMask: -1,
      layerMask: 0,
      holds: 0,
      idleStart: 0,
      idleEnd: 0,
      gateStart: 0,
      gateEnd: 0,
      setAside: false,
      drawn: isDrawn(object),
      custom: object.updateMatrixWorld !== BASE_UPDATE_MATRIX_WORLD,
    }
    object[MEMO] = memo
  }
  return memo
}

function trsMatches(
  { position: p, quaternion: q, scale: s }: Pick<Object3D, 'position' | 'quaternion' | 'scale'>,
  local: Float64Array,
  pivot: Object3D['pivot'],
): boolean {
  return (
    local[0] === p.x &&
    local[1] === p.y &&
    local[2] === p.z &&
    local[3] === q.x &&
    local[4] === q.y &&
    local[5] === q.z &&
    local[6] === q.w &&
    local[7] === s.x &&
    local[8] === s.y &&
    local[9] === s.z &&
    (pivot
      ? local[13] === 1 && local[10] === pivot.x && local[11] === pivot.y && local[12] === pivot.z
      : local[13] === 0)
  )
}

function trsChanged(object: Object3D, local: Float64Array): boolean {
  if (trsMatches(object, local, object.pivot)) return false
  const { position: p, quaternion: q, scale: s, pivot } = object
  p.toArray(local)
  q.toArray(local, 3)
  s.toArray(local, 7)
  pivot?.toArray(local, 10)
  local[13] = pivot ? 1 : 0
  return true
}

function matrixChanged(matrix: Matrix4, local: Float64Array): boolean {
  const e = matrix.elements
  let changed = false
  for (let i = 0; i < MATRIX; i++) {
    if (local[i] !== e[i]) {
      local[i] = e[i]!
      changed = true
    }
  }
  return changed
}

const drawFlags = [
  'isMesh',
  'isLine',
  'isPoints',
  'isSprite',
  'isLight',
  'isLOD',
  'isClippingGroup',
  'isBundleGroup',
] as const
type Drawn = Partial<Record<(typeof drawFlags)[number], boolean>>
function isDrawn(o: Object3D): boolean {
  for (const key of drawFlags) if ((o as Drawn)[key] === true) return true
  return false
}

/** Top-most subtrees with nothing to draw: for color passes alone, and with shadow-only content. */
type Walk = {
  /** Postorder ranges share one allocation, including nested groups. */
  staticNodes: StaticNode[]
  oldRows: StaticNode[]
  oldIdle: Memo[]
  staticIdle: Memo[]
  staticGateOwners: Object3D[]
  oldGateOwners: Object3D[]
  materials: Map<Material, DepthPolicy>
  surfaces: Map<BufferGeometry, Surface>
  palettes: Map<Material[], Material[]>
  pendingUV: Map<BufferGeometry, Set<Mesh['material']>>
  batches: Memo[]
  activeGates: Set<LinkedGate>
  verifiedStart: number
  verified: number
  sweep?: ReceiverSweep
  colorIdle: Object3D[]
  shadowIdle: Object3D[]
  shadowPending: boolean
  shadowCheckPending: boolean
  skipIdle: boolean
  checkLayout: boolean
  reindex: boolean
  shadowLights: ShadowLight[]
  reasons: Set<CasterReason | 'clipPolicy'>

  dirtyShadowBounds: Box3 | null
  globalShadowInvalid: boolean
  localShadowCache: boolean
  casters: Set<Caster>
  stamp: number
  previousStamp: number
  revision: number
  framesSinceFull: number
  previousLights: ShadowLight[]
  setAside: Object3D[]
  submissions: ReturnType<typeof shadowSubmissions>
  damage: Box3
  rendering: boolean
}

const _casterBox = new Box3()
const _damage = new Box3()

function unionDirtyShadowBox(walk: Walk, box: Box3): void {
  if (!walk.dirtyShadowBounds) walk.dirtyShadowBounds = walk.damage.copy(box)
  else walk.dirtyShadowBounds.union(box)
}

/** Lines and points draw into a shadow map too. A light's `castShadow` is no caster. */
function isCasterObject(object: Object3D): boolean {
  return object.castShadow && (object as Caster).geometry !== undefined
}

function subtreeHasCaster(root: Object3D): boolean {
  if (isCasterObject(root)) return true
  const children = root.children
  for (let i = 0; i < children.length; i++) {
    if (subtreeHasCaster(children[i]!)) return true
  }
  return false
}

// The node store publishes content edits through batchVersion. Eye-only slice changes
// rewrite merged indices or compact an instance prefix without changing that version.
function hasEyeSlices(mesh: Mesh) {
  const data = mesh.userData
  return (
    data.nodeBatch === true &&
    typeof data.batchVersion === 'number' &&
    typeof data.visibleSlices === 'number' &&
    !('isBatchedMesh' in mesh)
  )
}

// Only TierModel batches mirror sources that stay in the caster set while packed.
// The node store releases and re-bakes these copies when a tier changes.
function isVisualBatch(mesh: Object3D) {
  return mesh.userData.linkedVisualBatch === true && hasEyeSlices(mesh as Mesh)
}

function isEmptyLinkedTemplate(mesh: Mesh): boolean {
  const instanced = mesh as unknown as { isInstancedMesh?: boolean; count?: number }
  return (
    mesh.userData.linkedTemplate === true &&
    instanced.isInstancedMesh === true &&
    instanced.count === 0 &&
    hasEyeSlices(mesh) &&
    mesh.userData.visibleSlices === 0
  )
}

function trackCasterShadowBounds(caster: Caster, memo: Memo, dirty: boolean, walk: Walk): void {
  if (!walk.localShadowCache || (!dirty && memo.shadowBounds)) return
  const special = caster as unknown as { isInstancedMesh?: boolean; isBatchedMesh?: boolean }
  if (special.isInstancedMesh || special.isBatchedMesh) {
    if (dirty) walk.globalShadowInvalid = true
    return
  }
  const geometry = caster.geometry as
    | { boundingBox?: Box3 | null; computeBoundingBox?: () => void }
    | undefined
  if (!geometry) {
    if (dirty) walk.globalShadowInvalid = true
    return
  }
  if (!geometry.boundingBox) geometry.computeBoundingBox?.()
  if (!geometry.boundingBox) {
    if (dirty) walk.globalShadowInvalid = true
    return
  }
  _casterBox.copy(geometry.boundingBox).applyMatrix4(caster.matrixWorld)
  if (dirty) {
    const delta = recordCasterDelta(
      memo.shadowBounds ?? null,
      _casterBox,
      memo.shadowBounds ? 'pose' : 'added',
    )
    if (!delta.bounds) walk.globalShadowInvalid = true
    else {
      _damage.min.copy(delta.bounds.min)
      _damage.max.copy(delta.bounds.max)
      unionDirtyShadowBox(walk, _damage)
    }
    memo.shadowBounds ??= new Box3()
    memo.shadowBounds.copy(_casterBox)
  } else if (!memo.shadowBounds) {
    memo.shadowBounds = new Box3().copy(_casterBox)
  }
}

/** Common opaque materials need only a few flags. Alpha masks also depend on texture uploads.
 * Paint color and the daylight glass transition are intentionally absent. */
type DepthPolicy = { visible: boolean; key: number | string; sampled: boolean }
function depthPolicy(material: Material, walk: Walk) {
  const old = walk.materials.get(material)
  if (old && !walk.checkLayout) return old
  // The shared poll already sampled the first draw. Reclassify subsequent
  // members during a layout walk, sharing the expensive texture fingerprint.
  if (old?.sampled) {
    old.sampled = false
    return old
  }
  const visible = material.visible
  if (old?.visible === visible) return old
  const next = { visible, key: materialDepthPolicy(material, visible), sampled: false }
  walk.materials.set(material, next)
  return next
}

function depthPolicyChanged(mesh: Mesh, memo: Memo, walk: Walk) {
  const materials = mesh.material
  const old = memo.depthPolicy
  if (!Array.isArray(materials)) {
    const next = depthPolicy(materials, walk)
    memo.depthPolicy = next
    return Array.isArray(old) || old?.key !== next.key
  }
  if (!walk.palettes.has(materials)) walk.palettes.set(materials, materials.slice())
  const values = Array.isArray(old) ? old : []
  let changed = values !== old || values.length !== materials.length
  values.length = materials.length
  for (let i = 0; i < materials.length; i++) {
    const next = depthPolicy(materials[i]!, walk)
    if (next.key !== values[i]?.key) changed = true
    values[i] = next
  }
  memo.depthPolicy = values
  return changed
}

function morphChanged(weights: number[] | undefined, memo: Memo) {
  const old = memo.morphWeights
  if (!weights || !old || weights.length !== old.length) {
    memo.morphWeights = weights?.slice()
    return true
  }
  let changed = false
  for (let i = 0; i < weights.length; i++) {
    if (old[i] !== weights[i]) {
      old[i] = weights[i]!
      changed = true
    }
  }
  return changed
}

/** Only viewer-owned eye gates and Three's auto-LOD levels may change without changing depth. */
export function isEyeVisibility(object: Object3D, gates?: WeakMap<Object3D, LinkedGate>) {
  if (object.userData.linkedFurnitureProxy === true) return true
  if (
    gates &&
    'isGroup' in object &&
    !object.userData.linkedVisual &&
    object.parent?.userData.linkedFurnitureProxy === true
  ) {
    const proxy = object.parent.parent
    if (proxy?.userData.linkedLevelProxy && proxy.parent && gates.has(proxy.parent)) return true
  }
  const parent = object.parent as import('three').LOD | null
  return (
    parent?.isLOD === true &&
    parent.autoUpdate &&
    parent.levels.some((level) => level.object === object)
  )
}

const STAGED_BASE_VERSION = Symbol.for('pascal.stagedAttributeBaseVersion')
const STAGED_LAST_VERSION = Symbol.for('pascal.stagedAttributeLastVersion')

function publishedVersion(
  source: ({ version: number } & Record<symbol, unknown>) | null | undefined,
): number | undefined {
  if (!source) return undefined
  return source[STAGED_LAST_VERSION] === source.version &&
    typeof source[STAGED_BASE_VERSION] === 'number'
    ? source[STAGED_BASE_VERSION]
    : source.version
}

type Surface = ReturnType<typeof readSurface>
function readSurface(geometry: BufferGeometry, trackIndex: boolean) {
  const position = geometry.attributes.position
  const index = geometry.index
  const posSource = position && ('data' in position ? position.data : position)
  const version = publishedVersion(
    posSource as ({ version: number } & Record<symbol, unknown>) | undefined,
  )
  const indexVersion = publishedVersion(
    index as ({ version: number } & Record<symbol, unknown>) | null,
  )
  return { position, version, index, indexVersion, trackIndex, stale: false }
}

function surfaceOf(geometry: BufferGeometry, walk: Walk, trackIndex = false) {
  let shared = walk.surfaces.get(geometry)
  if (!shared) {
    shared = readSurface(geometry, trackIndex)
    walk.surfaces.set(geometry, shared)
  } else if (trackIndex) shared.trackIndex = true
  return shared
}

// Keep one shape for the entire flat scan, independent of which optional fields a
// caster, receiver or group has acquired. Three's TRS references are readonly.
class StaticNode {
  local: Float64Array
  position: Object3D['position']
  quaternion: Object3D['quaternion']
  scale: Object3D['scale']
  parent: Object3D | null = null
  visible = true
  auto = true
  childCount = 0
  manualWorld?: Float64Array
  picking = false
  batch = false
  batchDirty = false
  surface?: Surface
  geometry?: BufferGeometry
  material?: Mesh['material']
  receives = false
  emptyTemplate = false
  neutral?: boolean
  batchVersion?: number

  constructor(
    readonly object: Mesh,
    readonly memo: Memo,
  ) {
    this.local = memo.local
    this.position = object.position
    this.quaternion = object.quaternion
    this.scale = object.scale
  }
}

// Poll shared inputs outside the transform loop. Never acknowledge a changed
// instance here: update() needs its old state for shadow damage and receiver bounds.
function resourcesChanged(walk: Walk) {
  // A scripted surface may acquire its first texture after the branch folded.
  for (const [geometry, inputs] of walk.pendingUV) {
    for (const material of inputs) ensureSurfaceUV(geometry, material)
    if (geometry.attributes.uv) walk.pendingUV.delete(geometry)
  }
  for (const [material, policy] of walk.materials) {
    if (materialDepthPolicy(material, material.visible) !== policy.key) return true
    policy.sampled = true
  }
  for (const [palette, old] of walk.palettes) {
    if (old.length !== palette.length) return true
    for (let i = 0; i < old.length; i++) if (old[i] !== palette[i]) return true
  }
  for (const [geometry, old] of walk.surfaces) {
    const position = geometry.attributes.position
    const posSource = position && ('data' in position ? position.data : position)
    if (
      position !== old.position ||
      publishedVersion(posSource as ({ version: number } & Record<symbol, unknown>) | undefined) !==
        old.version ||
      geometry.index !== old.index ||
      (old.trackIndex &&
        publishedVersion(
          geometry.index as ({ version: number } & Record<symbol, unknown>) | null,
        ) !== old.indexVersion)
    ) {
      old.stale = true
      walk.surfaces.delete(geometry)
    }
  }
  for (const memo of walk.batches) {
    const mesh = memo.object as Mesh
    const batch = mesh as InstanceCaster
    const slices = hasEyeSlices(mesh)
    const row = memo.row!
    if (memo.wasCaster && memo.casterMask && instanceStateChanged(batch, memo, false, slices, true))
      row.batchDirty = true
    if (row.batchDirty || !mesh.receiveShadow || !walk.sweep || walk.sweep.unknown) continue
    const matrices = batch.instanceMatrix ?? batch._matricesTexture
    const resident = slices && mesh.userData.linkedTemplate && (mesh as InstancedMesh).boundingBox
    if (
      !resident &&
      ((mesh.userData.nodeBatch && mesh.userData.visibleSlices === 0) || batch.count === 0)
    )
      continue
    if (matrices !== memo.receiverMatrices) row.batchDirty = true
    if (resident) continue
    const count = batch.isBatchedMesh ? (mesh as BatchedMesh).instanceCount : batch.count
    if (matrices?.version !== memo.receiverMatrixVersion || count !== memo.receiverCount)
      row.batchDirty = true
  }
  return false
}

function sameMatrix(elements: number[], local: Float64Array) {
  for (let i = 0; i < MATRIX; i++) if (elements[i] !== local[i]) return false
  return true
}

function rowMatches(row: StaticNode) {
  const mesh = row.object
  if (
    row.visible !== mesh.visible ||
    row.parent !== mesh.parent ||
    row.childCount !== mesh.children.length ||
    row.auto !== mesh.matrixAutoUpdate ||
    !!row.manualWorld === mesh.matrixWorldAutoUpdate
  )
    return false
  if (row.picking) return !mesh.receiveShadow && mesh.userData.compilerProxy === true
  if (row.manualWorld && !sameMatrix(mesh.matrixWorld.elements, row.manualWorld)) return false
  if (
    row.auto
      ? !trsMatches(row, row.local, mesh.pivot)
      : !sameMatrix(mesh.matrix.elements, row.local)
  )
    return false
  if (!row.geometry) return true
  if (
    row.batchDirty ||
    row.surface?.stale ||
    mesh.geometry !== row.geometry ||
    mesh.material !== row.material ||
    mesh.receiveShadow !== row.receives ||
    mesh.morphTargetInfluences
  )
    return false
  const data = mesh.userData
  return (
    data.shadowNeutral === row.neutral &&
    data.batchVersion === row.batchVersion &&
    row.emptyTemplate === isEmptyLinkedTemplate(mesh)
  )
}

function staticBranchMatches(root: Memo, walk: Walk) {
  const layout = walk.checkLayout
  const rows = layout ? walk.oldRows : walk.staticNodes
  // On a miss, descending through the same postorder interval must not scan
  // its clean prefix again at each ancestor of the edited row.
  const start = root.staticStart
  const first = start >= walk.verifiedStart ? Math.max(start, walk.verified) : start
  for (let i = first; i < root.staticEnd; i++) {
    const row = rows[i]!
    if (
      !rowMatches(row) ||
      (layout && (row.geometry || row.picking) && !layoutMatches(row.memo, row, walk))
    ) {
      walk.verifiedStart = start
      walk.verified = i
      return false
    }
    if (row.object.matrixWorldNeedsUpdate) row.object.matrixWorldNeedsUpdate = false
  }
  if (layout) {
    // Retain every nested range so a later direct write can wake just its own branch.
    const delta = walk.staticNodes.length - start
    const idleDelta = walk.staticIdle.length - root.idleStart
    const gateDelta = walk.staticGateOwners.length - root.gateStart
    const end = root.staticEnd
    for (let i = root.idleStart; i < root.idleEnd; i++) walk.staticIdle.push(walk.oldIdle[i]!)
    for (let i = root.gateStart; i < root.gateEnd; i++)
      walk.staticGateOwners.push(walk.oldGateOwners[i]!)
    for (let i = start; i < end; i++) {
      const row = rows[i]!
      const memo = row.memo
      if (delta) {
        memo.staticStart += delta
        memo.staticEnd += delta
      }
      if (idleDelta) {
        memo.idleStart += idleDelta
        memo.idleEnd += idleDelta
      }
      if (gateDelta) {
        memo.gateStart += gateDelta
        memo.gateEnd += gateDelta
      }
      memo.staticStamp = walk.stamp
      memo.managedProxyVersion = managedLinkedProxyVersions.get(memo.object)
      if (memo.casterMask === 1) memo.lastFullWalk = walk.stamp
      if (row.batch) walk.batches.push(memo)
      walk.staticNodes.push(row)
    }
  } else {
    root.managedProxyVersion = managedLinkedProxyVersions.get(root.object)
  }
  const gates = walk.sweep?.linkedGates
  if (gates) {
    for (let i = root.gateStart; i < root.gateEnd; i++) {
      const gate = gates.get(walk.staticGateOwners[i]!)
      if (gate) walk.activeGates.add(gate)
    }
  }
  // An otherwise static group can contain several mixed color/shadow subtrees.
  for (let i = root.idleStart; i < root.idleEnd; i++) {
    const idle = walk.staticIdle[i]!
    if (!(idle.holds & SHADOW)) walk.shadowIdle.push(idle.object)
    if (idle.colorAside) walk.colorIdle.push(idle.object)
  }
  return true
}

// A new compiler cell and its pages need their first world matrices, but only movement
// of an existing ancestor should invalidate a newly published shadow-neutral page.
type Propagation = false | 'initial' | 'moved'

// On an eye edit, reuse leaf membership only after checking shared resources,
// local transforms, live layer/hold state and the active draw's depth policy.
function layoutMatches(memo: Memo, row: StaticNode, walk: Walk) {
  const mesh = row.object
  if (
    mesh.layers.mask !== memo.layerMask ||
    mesh.castShadow !== memo.wasCaster ||
    (memo.wasCaster &&
      memo.layerMask & (1 << BATCHED_LAYER) &&
      memo.batchHold !== effectiveHeldReasons(mesh)) ||
    (row.batch && hasEyeSlices(mesh) && memo.slicesVisible !== mesh.userData.visibleSlices > 0)
  )
    return false
  if (!memo.holds || !memo.wasCaster || Array.isArray(mesh.material)) return true
  const policy = memo.depthPolicy
  return !Array.isArray(policy) && depthPolicy(mesh.material, walk).key === policy?.key
}

function visit(object: Memoized, force: Propagation, walk: Walk, visual?: Memo): number {
  const memo = object[MEMO]
  if (!force && walk.skipIdle && memo) {
    if (canSkipSubtreeScan(object, memo, walk, rowMatches)) {
      emitSkippedStaticRanges(memo, walk)
      return memo.holds
    }
    if (
      memo.staticStamp === (walk.checkLayout ? walk.previousStamp : walk.stamp) &&
      staticBranchMatches(memo, walk)
    )
      return memo.holds
  }
  return update(object, force, walk, visual)
}

function update(object: Object3D, force: Propagation, walk: Walk, visual?: Memo): number {
  const mesh = object as Mesh
  const memo = memoOf(object)
  if (memo.row) memo.row.batchDirty = false
  const picking =
    mesh.userData.compilerProxy === true &&
    !mesh.matrixWorldAutoUpdate &&
    !mesh.matrixAutoUpdate &&
    !mesh.children.length &&
    !mesh.castShadow &&
    !mesh.receiveShadow &&
    mesh.layers.mask === 1 << BATCHED_LAYER
  if (mesh.isMesh && mesh.geometry && !picking) {
    const { geometry, material } = mesh
    if (!geometry.attributes.uv) {
      let inputs = walk.pendingUV.get(geometry)
      if (!inputs) {
        inputs = new Set()
        walk.pendingUV.set(geometry, inputs)
      }
      if (!inputs.has(material)) ensureSurfaceUV(geometry, material)
      inputs.add(material)
    }
  }
  const gateStart = walk.staticGateOwners.length
  if (object.userData.linkedLevelProxy && object.parent) {
    if (walk.checkLayout) walk.staticGateOwners.push(object.parent)
    const gate = walk.sweep?.linkedGates?.get(object.parent)
    if (gate) walk.activeGates.add(gate)
  }
  const wasWalked = memo.parent !== undefined
  if (memo.custom) {
    if (walk.sweep && (object.receiveShadow || object.children.some(hasReceiver)))
      walk.sweep.unknown = true
    // A custom update can animate its entire subtree, so its shadow cannot be cached. The
    // frame its last caster leaves still has that caster in the map.
    object.updateMatrixWorld(!!force)
    const hadCaster = memo.wasCaster
    memo.wasCaster = subtreeHasCaster(object)
    if (memo.wasCaster) {
      memo.lastFullWalk = walk.stamp
      walk.casters.add(object)
    } else if (hadCaster) walk.casters.delete(object)
    if (hadCaster || memo.wasCaster) {
      walk.reasons.add('pose')
      if (walk.localShadowCache) walk.globalShadowInvalid = true
    }
    memo.holds = COLOR | SHADOW | (memo.wasCaster ? CASTER : 0)
    return memo.holds
  }
  // updateWorldMatrix can raise dirty flags without changing the pose.
  let changed = !!force
  if (posed.size > 0 && posed.has(object)) {
    object.updateMatrix()
    changed = true
  } else if (object.matrixAutoUpdate) {
    // A matrix kept by hand earlier left 16 numbers here; TRS uses the first 14.
    if (memo.auto === false) memo.local[0] = Number.NaN
    if (trsChanged(object, memo.local)) {
      object.updateMatrix()
      changed = true
    }
  } else {
    if (matrixChanged(object.matrix, memo.local) || memo.auto) changed = true
  }
  memo.auto = object.matrixAutoUpdate
  if (!object.matrixWorldAutoUpdate) {
    memo.manualWorld ??= new Float64Array(MATRIX).fill(Number.NaN)
    if (matrixChanged(object.matrixWorld, memo.manualWorld)) changed = true
  } else if (memo.manualWorld) {
    memo.manualWorld = undefined
    changed = true
  }
  const visibilityFlip = memo.visible !== object.visible
  if (visibilityFlip) memo.visible = object.visible
  let visChanged = visibilityFlip
  if (visibilityFlip || (!wasWalked && !object.visible)) {
    // The gate is removed before the final reveal. Remember who hid this branch.
    if (memo.heldCluster || isEyeVisibility(object, walk.sweep?.linkedGates)) {
      visChanged = false
      memo.heldCluster = !object.visible && object.parent?.userData.linkedFurnitureProxy === true
    }
  }
  // A shadow-neutral mesh stands in for geometry already in the shadow map at the same pose
  // (a compiled slot's tint or paint preview): showing, hiding or adding it changes no shadow.
  const neutral = object.userData.shadowNeutral === true
  if (memo.parent !== object.parent) {
    memo.parent = object.parent
    changed = true
  }
  if (changed) {
    if (object.matrixWorldAutoUpdate === true) {
      if (object.parent === null) object.matrixWorld.copy(object.matrix)
      else object.matrixWorld.multiplyMatrices(object.parent.matrixWorld, object.matrix)
    }
    force = wasWalked || force === 'moved' ? 'moved' : 'initial'
  }
  if (object.matrixWorldNeedsUpdate) object.matrixWorldNeedsUpdate = false

  let all = 0
  if (memo.drawn) {
    const mask = object.layers.mask
    memo.layerMask = mask
    if (walk.sweep && object.receiveShadow) {
      trackReceiver(walk, mesh, memo, changed)
    }
    const emptyLinked = isEmptyLinkedTemplate(mesh)
    if (mask & COLOR_LAYERS && !emptyLinked) all |= COLOR
    if (mask & SHADOW_LAYERS || (emptyLinked && mesh.castShadow)) all |= SHADOW
    if ((object as Drawn).isClippingGroup) {
      const group = object as import('three/webgpu').ClippingGroup
      const clip =
        group.enabled && group.clipShadows
          ? [
              group.clipIntersection,
              mask,
              ...group.clippingPlanes.flatMap((p) => [...p.normal.toArray(), p.constant]),
            ].join(',')
          : ''
      if (memo.clip !== clip && (memo.clip || clip)) {
        walk.reasons.add('clipPolicy')
        walk.globalShadowInvalid = true
      }
      memo.clip = clip
    }
    const caster = object as Caster
    if (caster.geometry !== undefined && !neutral) {
      const isCaster = Boolean(caster.castShadow)
      // The crosshair loans a packed source to the outline pass at the same pose. Track
      // that source through the handoff. A bare layer write or an isolation hold still counts.
      const holds =
        isCaster && mask & (1 << BATCHED_LAYER) ? effectiveHeldReasons(object) : undefined
      // The hold snapshot changes even when isolation leaves the packed layer bit intact.
      if (memo.batchHold !== holds) memo.batchHold = holds
      const batchedSource = !!holds?.has('batched') && !holds.has('isolated')
      if (
        visChanged &&
        object.userData.pascalItemMaterialCapture &&
        batchedSource !== memo.batchedSource &&
        object.visible === !batchedSource
      )
        visChanged = false
      memo.batchedSource = batchedSource
      const depthMask = batchedSource ? modelLayerMask(object) : mask
      const shadowMask = isCaster
        ? Number(Boolean(depthMask & ((1 << SCENE_LAYER) | SHADOW_LAYERS)))
        : 0
      const castFlipped = wasWalked && memo.wasCaster !== isCaster
      const maskChanged = memo.casterMask !== -1 && memo.casterMask !== shadowMask
      if (isCaster) {
        let tierLoad = false
        if (shadowMask !== 0 && walk.checkLayout) {
          memo.lastFullWalk = walk.stamp
          memo.visualOwner = visual
          if (!walk.casters.has(caster)) {
            walk.casters.add(caster)
            tierLoad = visual?.tierSwap === walk.stamp || isVisualBatch(caster)
            if (!tierLoad) {
              walk.reasons.add('added')
              // A reattached caster may have identical TRS, parent, buffers and material.
              if (wasWalked) unionCasterBoundsOrInvalidateGlobal(caster, walk)
            }
          }
        }
        const instanceCaster = caster as InstanceCaster
        const isInstanceCaster =
          shadowMask !== 0 &&
          Boolean(instanceCaster.isInstancedMesh || instanceCaster.isBatchedMesh)
        // The batch owns the draw while the original is held. Keep that branch prunable.
        if (shadowMask !== 0 && !batchedSource) all |= CASTER
        const eyeSlices = hasEyeSlices(mesh)
        if (eyeSlices) {
          const visible = object.userData.visibleSlices > 0
          if (memo.slicesVisible !== visible && object.visible === visible) visChanged = false
          memo.slicesVisible = visible
        }
        const instanceDirty =
          isInstanceCaster && instanceStateChanged(instanceCaster, memo, changed, eyeSlices)
        const trackIndex = !eyeSlices || isInstanceCaster
        const surface = surfaceOf(mesh.geometry, walk, trackIndex)
        const { position, version: positionVersion, index } = surface
        const indexVersion = trackIndex ? surface.indexVersion : undefined
        const weights = mesh.morphTargetInfluences
        const morphDirty = (weights || memo.morphWeights) && morphChanged(weights, memo)
        const repacked = memo.batchVersion !== object.userData.batchVersion && isVisualBatch(mesh)
        const bufferChanged =
          memo.positionVersion !== positionVersion ||
          memo.indexVersion !== indexVersion ||
          memo.positionAttribute !== position ||
          memo.indexAttribute !== index ||
          memo.batchVersion !== object.userData.batchVersion ||
          !!morphDirty
        if (bufferChanged) {
          memo.positionAttribute = position
          memo.indexAttribute = index
          memo.batchVersion = object.userData.batchVersion
          memo.positionVersion = positionVersion
          memo.indexVersion = indexVersion
        }
        const maxPixels = walk.sweep && memo.impactBound
        const impactChanged = memo.shadowMaxPixels !== maxPixels
        if (impactChanged) memo.shadowMaxPixels = maxPixels
        const materialChanged = depthPolicyChanged(mesh, memo, walk) && wasWalked
        if (
          bufferChanged &&
          wasWalked &&
          walk.sweep &&
          position &&
          memo.geometry === caster.geometry
        ) {
          // BufferAttribute.needsUpdate does not invalidate Three's cached bounding box.
          ;(object as Mesh).geometry.computeBoundingBox()
        }
        // A looping clip never comes to rest. What it moves takes its new pose with the next map
        // that something else redraws, or every frame would draw all casters again.
        const ambient = wasWalked && object.userData.ambientMotion === true
        const depthChanged =
          (changed && !ambient) ||
          impactChanged ||
          materialChanged ||
          (!repacked &&
            (bufferChanged || memo.geometry !== caster.geometry || (instanceDirty && !ambient)))
        const dirtyCaster =
          !tierLoad && ((depthChanged && shadowMask !== 0) || maskChanged || castFlipped)
        if (dirtyCaster) {
          if (maskChanged || castFlipped) walk.reasons.add('visibility')
          if (materialChanged) walk.reasons.add('material')
          if (changed && wasWalked) walk.reasons.add('pose')
          if (bufferChanged || instanceDirty || impactChanged || memo.geometry !== caster.geometry)
            walk.reasons.add('geometry')
          if (bufferChanged && wasWalked) walk.globalShadowInvalid = true
        }
        if (walk.localShadowCache && (shadowMask !== 0 || maskChanged || castFlipped)) {
          trackCasterShadowBounds(
            caster,
            memo,
            dirtyCaster || (visChanged && shadowMask !== 0),
            walk,
          )
        }
        if (memo.geometry !== caster.geometry) memo.geometry = caster.geometry
      } else if (castFlipped) {
        walk.reasons.add('visibility')
        trackCasterShadowBounds(caster, memo, true, walk)
      }
      if (memo.wasCaster !== isCaster) memo.wasCaster = isCaster
      if (memo.casterMask !== shadowMask) memo.casterMask = shadowMask
    } else if (isCasterObject(caster) && force === 'moved') {
      // A shadow-neutral mesh still moves, both locally and with its ancestors.
      walk.reasons.add('pose')
    }
    const light = object as ShadowLight
    if (light.isLight && light.castShadow && light.shadow) {
      walk.shadowLights.push(light)
      if (light.shadow.autoUpdate || light.shadow.needsUpdate) walk.shadowPending = true
    }
  }
  const children = object.children
  const visualRoot = object.userData.linkedVisual === true || linkedVisualSources.has(object)
  if (visualRoot && walk.checkLayout) {
    if (visualTierChanged(object, memo) && !changed) memo.tierSwap = walk.stamp
    visual = memo
  }
  if (changed && memo.tier) memo.tier.culledAt = undefined
  let hasIdle = false
  const start = walk.staticNodes.length
  const idleStart = walk.staticIdle.length
  let staticChildren = true
  for (let i = 0; i < children.length; i++) {
    const node = children[i] as Memoized
    const child = visit(node, force, walk, visual)
    if (node[MEMO]?.staticStamp !== walk.stamp || isFoldBoundary(node)) staticChildren = false
    all |= child
    if (!(child & COLOR)) hasIdle = true
  }
  // Visibility flips on non-shadow-casting display meshes (e.g. THREE.LOD) must not invalidate
  // cached shadow maps; only subtrees holding or previously holding a real caster trigger redraws.
  if (visChanged && !neutral && ((all | memo.holds) & CASTER) !== 0) {
    walk.reasons.add('visibility')
    if (children.length || !mesh.isMesh || !mesh.castShadow) walk.globalShadowInvalid = true
  }
  // Children's results decide which of them to set aside: those with nothing, under a parent
  // that holds something (the parent's own parent sets the parent aside otherwise).
  const drawable = all & DRAWABLE
  if (hasIdle && drawable !== 0) {
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as Memoized
      const childMemo = child[MEMO]
      if (!childMemo) continue
      const held = childMemo.holds & DRAWABLE
      const aside = drawable & COLOR ? !(held & COLOR) : !(held & SHADOW)
      if (!aside) continue
      if (!(held & SHADOW)) walk.shadowIdle.push(child)
      if (drawable & COLOR) walk.colorIdle.push(child)
      if (walk.checkLayout) {
        childMemo.colorAside = !!(drawable & COLOR)
        walk.staticIdle.push(childMemo)
      }
    }
  }
  const fold =
    staticChildren &&
    (!memo.drawn || (mesh.isMesh && mesh.geometry && !mesh.morphTargetInfluences)) &&
    !posed.has(object)
  if (!fold) memo.staticStamp = 0
  else if (walk.checkLayout) {
    memo.row ??= new StaticNode(mesh, memo)
    const row = memo.row
    row.parent = object.parent
    row.visible = object.visible
    row.auto = memo.auto
    row.childCount = children.length
    row.manualWorld = memo.manualWorld
    // Frozen compiler pick leaves own both matrices and resolve their material lazily.
    // They never supply depth or a child transform. A layer/caster edit reclassifies them.
    row.picking = picking
    row.geometry = row.picking ? undefined : mesh.geometry
    row.material = row.picking ? undefined : mesh.material
    row.surface = row.geometry && walk.surfaces.get(row.geometry)
    row.receives = object.receiveShadow
    row.emptyTemplate = isEmptyLinkedTemplate(mesh)
    row.neutral = object.userData.shadowNeutral
    row.batchVersion = object.userData.batchVersion
    row.batch =
      ('isInstancedMesh' in mesh || 'isBatchedMesh' in mesh) &&
      !!((memo.wasCaster && memo.casterMask && !neutral) || (mesh.receiveShadow && walk.sweep))
    if (row.batch) walk.batches.push(memo)
    memo.staticStamp = walk.stamp
    memo.staticStart = start
    memo.staticEnd = walk.staticNodes.push(row)
    memo.idleStart = idleStart
    memo.idleEnd = walk.staticIdle.length
    memo.gateStart = gateStart
    memo.gateEnd = walk.staticGateOwners.length
    memo.managedProxyVersion = managedLinkedProxyVersions.get(object)
  } else if (memo.staticStamp === walk.stamp) {
    // Identity edits under suppressed layout need a fresh resource index.
    const row = memo.row!
    row.visible = object.visible
    row.batchVersion = object.userData.batchVersion
    if (row.surface?.stale) row.surface = walk.surfaces.get(mesh.geometry)
    if (!rowMatches(row)) {
      memo.staticStamp = 0
      walk.reindex = true
    } else {
      memo.managedProxyVersion = managedLinkedProxyVersions.get(object)
    }
  }
  memo.holds = all
  return all
}

// Reveals and glides move even with unchanged TRS.
const posed = new Set<Object3D>()

/** Marks `object` as composing its matrix from more than its TRS, or no longer (`false`). */
export function setMatrixPosed(object: Object3D, on: boolean): void {
  if (on) posed.add(object)
  else posed.delete(object)
  const memo = (object as Memoized)[MEMO]
  if (memo) {
    memo.local[0] = Number.NaN
    let root = object
    while (root.parent) root = root.parent
    const walk = walks.get(root)
    if (walk) walk.reindex = true
  }
}

let fullWalkStamp = 0
// Cache only the document-relative base. Presentation still follows direct
// edits to any ancestor and effective visibility holds, including captures.
export function storeyFrame(
  source: Object3D,
  revision: object,
  inverse: Matrix4,
  publish: (state: { visible: boolean; mask: number }) => void,
) {
  const refresh = watchWorldPose(source)
  const matrix = new Matrix4()
  let held: ReturnType<typeof effectiveHeldReasons>
  let layer: number | undefined
  let mask: number | undefined
  let visible: boolean | undefined
  return {
    source,
    revision,
    sync(group: Object3D) {
      let shown = source.visible
      for (let p = source.parent; shown && p; p = p.parent) shown = p.visible
      const reasons = effectiveHeldReasons(source)
      if (held !== reasons || source.layers.mask !== layer || shown !== visible) {
        held = reasons
        layer = source.layers.mask
        const next = sceneMaskIgnoring(source, ['isolated', 'xray'])
        if (next !== mask || visible !== shown) {
          mask = next
          visible = shown
          publish({ visible, mask })
        }
      }
      if (refresh()) matrix.multiplyMatrices(source.matrixWorld, inverse)
      if (matrix.equals(group.matrix)) return false
      group.matrixAutoUpdate = false
      group.matrix.copy(matrix)
      group.matrixWorldNeedsUpdate = true
      return true
    },
  }
}

const walks = new WeakMap<Object3D, Walk>()
const casterRevisions = new WeakMap<Object3D, number>()

function createWalk(): Walk {
  return {
    staticNodes: [],
    oldRows: [],
    oldIdle: [],
    staticGateOwners: [],
    oldGateOwners: [],
    activeGates: new Set(),
    verifiedStart: 0,
    verified: 0,
    colorIdle: [],
    shadowIdle: [],
    shadowPending: false,
    shadowCheckPending: false,
    skipIdle: false,
    checkLayout: true,
    reindex: false,
    staticIdle: [],
    materials: new Map(),
    surfaces: new Map(),
    palettes: new Map(),
    pendingUV: new Map(),
    batches: [],
    shadowLights: [],
    previousLights: [],
    setAside: [],
    submissions: [],
    reasons: new Set(),
    dirtyShadowBounds: null,
    damage: new Box3(),
    globalShadowInvalid: false,
    localShadowCache: false,
    casters: new Set(),
    stamp: 0,
    previousStamp: 0,
    revision: -1,
    framesSinceFull: 0,
    rendering: false,
  }
}

/** Undefined until the engine takes ownership. Caster revisions are independent of building bounds. */
export function getShadowSceneRevision(root: Object3D) {
  return casterRevisions.get(root)
}

function unionCasterBoundsOrInvalidateGlobal(caster: Caster, walk: Walk): void {
  if (!walk.localShadowCache) return
  const special = caster as InstanceCaster
  if (special.isInstancedMesh || special.isBatchedMesh) {
    walk.globalShadowInvalid = true
    return
  }
  const memo = (caster as Memoized)[MEMO]
  if (memo?.shadowBounds) {
    unionDirtyShadowBox(walk, memo.shadowBounds)
  } else {
    walk.globalShadowInvalid = true
  }
}

function updateSceneMatrices(root: Object3D): Walk {
  let walk = walks.get(root)
  if (!walk) {
    walk = createWalk()
    walks.set(root, walk)
  } else if (walk.rendering) {
    // A nested render must not clear the outer draw's restoration list or receipts.
    walk = createWalk()
  }
  const revision = getLayoutRevision()
  const localShadowCache = readExpAbFlags().localShadowCache
  const sweep = sweeps.get(root)
  walk.skipIdle =
    isLayoutObserved(root) &&
    walk.stamp !== 0 &&
    walk.framesSinceFull < FULL_WALK_FRAMES &&
    walk.localShadowCache === localShadowCache &&
    walk.sweep === sweep
  walk.sweep = sweep
  if (walk.skipIdle && resourcesChanged(walk)) walk.skipIdle = false
  walk.checkLayout = !walk.skipIdle || walk.reindex || revision !== walk.revision
  walk.reindex = false
  walk.activeGates.clear()
  walk.verified = walk.verifiedStart = 0
  walk.framesSinceFull = walk.skipIdle ? walk.framesSinceFull + 1 : 0
  walk.colorIdle.length = walk.shadowIdle.length = 0
  walk.shadowPending = false
  const previousLights = walk.shadowLights
  walk.shadowCheckPending = previousLights.some(
    ({ castShadow, shadow }) =>
      castShadow &&
      shadow &&
      (shadow.autoUpdate || shadow.needsUpdate || cascadesOf(shadow)?.needsRender()),
  )
  walk.shadowLights = walk.previousLights
  walk.shadowLights.length = 0
  walk.previousLights = previousLights
  walk.globalShadowInvalid = walk.stamp === 0
  walk.reasons.clear()
  if (walk.globalShadowInvalid) walk.reasons.add('geometry')
  walk.dirtyShadowBounds = null
  walk.localShadowCache = localShadowCache
  if (walk.checkLayout) {
    walk.previousStamp = walk.stamp
    walk.stamp = ++fullWalkStamp
    ;[walk.oldRows, walk.staticNodes] = [walk.staticNodes, walk.oldRows]
    ;[walk.oldIdle, walk.staticIdle] = [walk.staticIdle, walk.oldIdle]
    ;[walk.oldGateOwners, walk.staticGateOwners] = [walk.staticGateOwners, walk.oldGateOwners]
    walk.staticNodes.length =
      walk.staticIdle.length =
      walk.staticGateOwners.length =
      walk.batches.length =
        0
  }
  // An eye-only edit changes ranges but leaves the shared resource index intact.
  // Safety walks also release detached resources after at most FULL_WALK_FRAMES.
  if (!walk.skipIdle) {
    walk.materials.clear()
    walk.surfaces.clear()
    walk.palettes.clear()
    walk.pendingUV.clear()
  }
  visit(root, false, walk)
  walk.oldRows.length = walk.oldIdle.length = walk.oldGateOwners.length = 0
  walk.revision = revision
  if (walk.checkLayout) {
    for (const caster of walk.casters) {
      const memo = (caster as Memoized)[MEMO]
      if (memo?.lastFullWalk === walk.stamp) continue
      walk.casters.delete(caster)
      const owner = memo?.visualOwner
      if (owner?.tierSwap === walk.stamp || isVisualBatch(caster)) continue
      walk.reasons.add('removed')
      unionCasterBoundsOrInvalidateGlobal(caster, walk)
    }
  }
  if (walk.reasons.size) casterRevisions.set(root, (casterRevisions.get(root) ?? 0) + 1)
  for (const light of previousLights) {
    if (!walk.shadowLights.includes(light)) releaseShadowLight(light)
  }
  if (walk.sweep) setShadowCoverage(walk.sweep.light, receiverKey(walk.sweep))
  if (
    markCachedShadows(
      walk.shadowLights,
      walk.reasons.size > 0,
      walk.dirtyShadowBounds,
      walk.globalShadowInvalid,
      walk.reasons,
    )
  )
    walk.shadowPending = true
  return walk
}

const NO_LIGHTS: readonly ShadowLight[] = []

/** Read-only matrix refresh before probe captures without altering beauty memo baselines. */
function syncStaleWorldMatrices(object: Memoized, walk: Walk): void {
  const memo = object[MEMO]
  if (memo?.custom) {
    object.updateMatrixWorld(false)
    return
  }
  if (memo && memo.staticStamp === walk.stamp) {
    const managedVer = managedLinkedProxyVersions.get(object)
    if (managedVer !== undefined && managedVer === memo.managedProxyVersion && memo.row) {
      if (rowMatches(memo.row)) return
    } else {
      let dirty = false
      for (let i = memo.staticStart; i < memo.staticEnd; i++) {
        if (!rowMatches(walk.staticNodes[i]!)) {
          dirty = true
          break
        }
      }
      if (!dirty) return
    }
  }
  const moved =
    !memo ||
    memo.parent !== object.parent ||
    posed.has(object) ||
    (object.matrixAutoUpdate
      ? !trsMatches(object, memo.local, object.pivot)
      : !sameMatrix(object.matrix.elements, memo.local)) ||
    (object.matrixWorldAutoUpdate
      ? Boolean(memo.manualWorld)
      : !memo.manualWorld || !sameMatrix(object.matrixWorld.elements, memo.manualWorld))
  if (moved) {
    object.matrixWorldNeedsUpdate = true
    object.updateWorldMatrix(false, true)
    return
  }
  for (let i = 0; i < object.children.length; i++) {
    syncStaleWorldMatrices(object.children[i] as Memoized, walk)
  }
}

/** Runs a probe/offscreen render reusing composed world transforms from `scene-matrices`. */
export function withFrozenSceneMatrices<T>(scene: Object3D, fn: () => T): T {
  const walk = walks.get(scene)
  return runWithFrozenSceneMatrices(
    scene,
    walk
      ? {
          stamp: walk.stamp,
          rendering: walk.rendering,
          revision: walk.revision,
          colorIdle: walk.colorIdle,
        }
      : undefined,
    getLayoutRevision(),
    (obj) => (obj as Memoized)[MEMO],
    walk ? () => syncStaleWorldMatrices(scene, walk) : undefined,
    fn,
  )
}

/** Whether `object` is hidden only because this render set it aside (outline proxies read this). */
export function isSetAsideForRender(object: Object3D): boolean {
  return (object as Memoized)[MEMO]?.setAside === true
}

/** Compose once for all passes and temporarily set aside non-drawing branches. */
export function renderWithSceneMatrices<T>(
  scene: Object3D,
  render: (lights: readonly ShadowLight[]) => T,
  shadowsEnabled = true,
): T {
  const walk = updateSceneMatrices(scene)
  const submissions = shadowSubmissions(walk.shadowLights, walk.submissions)
  const setAside = walk.setAside
  walk.rendering = true
  for (const object of walk.shadowIdle) {
    if (!object.visible) continue
    object.visible = false
    ;(object as Memoized)[MEMO]!.setAside = true
    setAside.push(object)
  }
  const shadowOnlyAside: Object3D[] = []
  for (const object of walk.colorIdle) {
    if (object.visible) shadowOnlyAside.push(object)
  }
  const auto = scene.matrixWorldAutoUpdate
  scene.matrixWorldAutoUpdate = false
  let success = false
  let restoreSweep: (() => void) | undefined
  let restoreVisibility: (() => void) | undefined
  try {
    const hasGates = Boolean(shadowsEnabled && walk.sweep && walk.activeGates.size)
    if (shadowsEnabled && walk.sweep) restoreSweep = installSweep(walk.sweep)
    if (shadowOnlyAside.length || (walk.shadowPending && hasGates)) {
      restoreVisibility = installShadowPassVisibility(
        scene,
        walk.shadowLights,
        walk.shadowPending && hasGates ? walk.activeGates : undefined,
        shadowOnlyAside,
        !walk.shadowPending,
      )
    }
    const result = render(shadowsEnabled ? walk.shadowLights : NO_LIGHTS)
    success = true
    return result
  } finally {
    try {
      restoreVisibility?.()
    } finally {
      try {
        restoreSweep?.()
      } finally {
        scene.matrixWorldAutoUpdate = auto
        for (const object of setAside) {
          object.visible = true
          ;(object as Memoized)[MEMO]!.setAside = false
        }
        setAside.length = 0
        walk.rendering = false
        advanceShadowFrame(walk.shadowLights, shadowsEnabled, success, submissions)
      }
    }
  }
}

type LinkedGate = (visible: boolean) => void

// r187 renders the shadow camera inside the beauty pass. Maintain one effective hidden set
// across nested passes (e.g. Beauty -> WaterReflector -> Shadow), keep cached frames hidden
// during color passes while still restoring for explicit SHADOW_ONLY_LAYER / late shadow passes,
// and keep visibility + setAside exception-safe independently of linked gate callbacks.
function installShadowPassVisibility(
  scene: Object3D,
  lights: ShadowLight[],
  gates: Set<LinkedGate> | undefined,
  shadowOnlyAside: readonly Object3D[],
  startHidden: boolean,
) {
  const before = scene.onBeforeRender
  const after = scene.onAfterRender
  const filtersOnly = onlyCullingHooks(scene as Scene)
  const toggle = gates
    ? (open: boolean) =>
        withSuppressedLayoutRevision(() => {
          for (const gate of gates) gate(open)
        })
    : undefined
  let gateDepth = 0
  const hidden: Object3D[] = []
  const passStack: Array<{ prevHidden: boolean; openedGates: boolean }> = []
  const shadowPass = (camera: Camera | undefined) => isShadowCamera(lights, camera)
  const needsShadowOnly = (camera: Camera | undefined) =>
    !camera || camera.layers.isEnabled(SHADOW_ONLY_LAYER) || shadowPass(camera)
  const applyHide = () => {
    for (let i = 0; i < shadowOnlyAside.length; i++) {
      const obj = shadowOnlyAside[i]!
      if (!obj.visible) continue
      obj.visible = false
      ;(obj as Memoized)[MEMO]!.setAside = true
      hidden.push(obj)
    }
  }
  const applyShow = () => {
    for (let i = 0; i < hidden.length; i++) {
      const obj = hidden[i]!
      obj.visible = true
      ;(obj as Memoized)[MEMO]!.setAside = false
    }
    hidden.length = 0
  }
  const restoreTo = (shouldBeHidden: boolean) => {
    if (shouldBeHidden && hidden.length === 0) applyHide()
    else if (!shouldBeHidden && hidden.length > 0) applyShow()
  }
  if (startHidden) applyHide()
  scene.onBeforeRender = function (...args) {
    const camera = args[2]
    const wantsShadow = needsShadowOnly(camera)
    const isShadowCam = shadowPass(camera)
    const prevHidden = hidden.length > 0
    if (wantsShadow && hidden.length > 0) applyShow()
    else if (!wantsShadow && hidden.length === 0) applyHide()
    const openedGates = Boolean(isShadowCam && toggle)
    if (openedGates && gateDepth++ === 0) {
      try {
        toggle!(true)
      } catch (error) {
        gateDepth--
        restoreTo(prevHidden)
        throw error
      }
    }
    passStack.push({ prevHidden, openedGates })
    before.apply(this, args)
  }
  scene.onAfterRender = function (...args) {
    let gateErr: unknown
    let threw = false
    try {
      after.apply(this, args)
    } catch (error) {
      threw = true
      throw error
    } finally {
      const frame = passStack.pop()
      if (frame?.openedGates && gateDepth > 0 && --gateDepth === 0) {
        try {
          toggle!(false)
        } catch (error) {
          gateErr = error
        }
      }
      restoreTo(frame ? frame.prevHidden : startHidden)
    }
    if (!threw && gateErr !== undefined) throw gateErr
  }
  // Shadow-only content and linked proxies come back for a shadow pass, never into a layer.
  const forgetHooks = filtersOnly ? trackCullingHooks(scene as Scene) : undefined
  return () => {
    forgetHooks?.()
    scene.onBeforeRender = before
    scene.onAfterRender = after
    try {
      if (gateDepth > 0 && toggle) {
        gateDepth = 0
        toggle(false)
      }
    } finally {
      applyShow()
      passStack.length = 0
    }
  }
}

type ShadowPipeline = { isCulled: (object: Object3D, camera: Camera) => boolean }
type ReceiverSweep = {
  building?: Box3
  linkedGates?: WeakMap<Object3D, LinkedGate>
  id: symbol
  pipeline: ShadowPipeline
  light: ShadowLight
  bounds: Box3
  coverage: Box3
  key?: string
  unknown: boolean
  skipped: WeakSet<Object3D>
}
const sweeps = new WeakMap<Object3D, ReceiverSweep>()

/** Only the viewer's fitted PCSS sun. Other projections and all six point faces stay native. */
export function registerSunSweep(
  root: Object3D,
  light: ShadowLight,
  pipeline: ShadowPipeline,
  linkedGates?: WeakMap<Object3D, LinkedGate>,
  building?: Box3,
) {
  const sweep = {
    building,
    linkedGates,
    id: Symbol(),
    pipeline,
    light,
    bounds: new Box3(),
    coverage: new Box3(),
    unknown: false,
    skipped: new WeakSet<Object3D>(),
  }
  sweeps.set(root, sweep)
  return () => {
    if (sweeps.get(root) !== sweep) return
    sweeps.delete(root)
    setShadowCoverage(light, undefined)
  }
}

function hasReceiver(object: Object3D): boolean {
  return object.receiveShadow || object.children.some(hasReceiver)
}

// Only a certified maximum across *all* resident views and receiver slopes is admissible.
// This is opt-in. Ordinary meshes, railings, foliage and unknown footprints retain full depth.
export function setShadowImpactBound(mesh: Mesh, maxReceiverPixels: number | undefined) {
  const memo = memoOf(mesh)
  const bound = maxReceiverPixels ?? -1
  const next = Number.isFinite(bound) && bound >= 0 ? bound : undefined
  if (memo.impactBound !== next) memo.local[0] = Number.NaN
  memo.impactBound = next
}

function ordinaryBounds(mesh: Mesh, aggregate = false) {
  if (
    !mesh.isMesh ||
    'isSkinnedMesh' in mesh ||
    mesh.morphTargetInfluences ||
    !mesh.geometry.attributes.position
  )
    return null
  const materials = mesh.material
  const count = Array.isArray(materials) ? materials.length : 1
  for (let i = 0; i < count; i++) {
    const mat = Array.isArray(materials) ? materials[i]! : materials
    if (
      ('displacementMap' in mat && mat.displacementMap) ||
      ('positionNode' in mat && mat.positionNode) ||
      ('vertexNode' in mat && mat.vertexNode)
    )
      return null
  }
  if ('isInstancedMesh' in mesh || 'isBatchedMesh' in mesh) {
    if (!aggregate || (mesh as InstancedMesh).morphTexture) return null
    const batch = mesh as InstancedMesh | BatchedMesh
    // TemplateSlots.bind already bounded *all* resident slots. Recomputing from the
    // current dense prefix would discard hidden receivers and expand coverage on reveal.
    if (mesh.userData.linkedTemplate && hasEyeSlices(mesh) && batch.boundingBox)
      return batch.boundingBox
    batch.computeBoundingBox()
    return batch.boundingBox
  }
  if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
  return mesh.geometry.boundingBox
}

const receiverBox = new Box3()
/** Keep the union of potential receivers resident across navigation. Only expansion can invalidate
 * a retained map. Unbounded animation and missing geometry fall back to full coverage. */
function trackReceiver(walk: Walk, mesh: Mesh, memo: Memo, moved: boolean) {
  const sweep = walk.sweep!
  if (sweep.unknown) return
  // The node batch store empties the box when the last visible slice is distance-culled.
  // Keep the resident union. An empty draw has no new receivers and is not unbounded.
  const resident =
    mesh.userData.linkedTemplate && hasEyeSlices(mesh) && (mesh as InstancedMesh).boundingBox
  if (!resident && mesh.userData.nodeBatch && mesh.userData.visibleSlices === 0) return
  if (!resident && 'isInstancedMesh' in mesh && (mesh as InstancedMesh).count === 0) return
  if (!mesh.geometry) {
    sweep.unknown = true
    return
  }
  const { position: attribute, version } = surfaceOf(mesh.geometry, walk)
  const batch = mesh as InstanceCaster
  const matrices = batch.instanceMatrix ?? batch._matricesTexture
  const count = resident
    ? undefined
    : batch.isBatchedMesh
      ? (mesh as BatchedMesh).instanceCount
      : batch.count
  const matrixVersion = resident ? undefined : matrices?.version
  if (
    memo.receiver === sweep.id &&
    memo.receiverAttribute === attribute &&
    memo.receiverGeometry === mesh.geometry &&
    memo.receiverVersion === version &&
    memo.receiverMatrices === matrices &&
    memo.receiverMatrixVersion === matrixVersion &&
    memo.receiverCount === count &&
    memo.receiverBatchVersion === mesh.userData.batchVersion &&
    !moved &&
    !sweep.bounds.isEmpty()
  )
    return
  const bounds = ordinaryBounds(mesh, true)
  if (
    !bounds ||
    bounds.isEmpty() ||
    (memo.receiverGeometry === mesh.geometry &&
      (memo.receiverAttribute !== attribute || memo.receiverVersion !== version))
  ) {
    sweep.unknown = true
    return
  }
  memo.receiverMatrices = matrices
  memo.receiverMatrixVersion = matrixVersion
  memo.receiverCount = count
  memo.receiverBatchVersion = mesh.userData.batchVersion
  memo.receiver = sweep.id
  memo.receiverAttribute = attribute
  memo.receiverGeometry = mesh.geometry
  memo.receiverVersion = version
  sweep.bounds.union(receiverBox.copy(bounds).applyMatrix4(mesh.matrixWorld))
}

const RECEIVER_MARGIN_M = 16
const WALK_MARGIN_M = 32

function receiverKey(sweep: ReceiverSweep) {
  const { bounds, coverage, building } = sweep
  if (sweep.unknown || (bounds.isEmpty() && !building)) return undefined
  // Lights mutates the same box after geometry settles, potentially after the first walk.
  // Don't install a partial sweep before that fit. Include the site receivers as well as
  // the tower, with room for an aerial pass above and around a large site.
  if (building?.isEmpty()) return undefined
  if (!coverage.containsBox(bounds) || (building && !coverage.containsBox(building))) {
    const expanding = !coverage.isEmpty()
    coverage.copy(bounds)
    if (building) {
      coverage.union(building)
      const { min, max } = coverage
      coverage.expandByScalar(
        Math.max(WALK_MARGIN_M, (max.x - min.x) / 2, (max.y - min.y) / 2, (max.z - min.z) / 2),
      )
    } else if (expanding) coverage.expandByScalar(RECEIVER_MARGIN_M)
    const { min, max } = coverage
    sweep.key = [min.x, min.y, min.z, max.x, max.y, max.z].join(',')
  }
  return sweep.key
}

function isDecorativeLeaf(object: Object3D) {
  if (object.children.length) return false
  let decor = false
  for (let node: Object3D | null = object; node; node = node.parent) {
    const data = node.userData
    if (data.structural || data.transversal || data.transversalClipGroup || data.dynamicPart)
      return false
    if (
      data.linkedFurnitureProxy ||
      data.interiorDecor ||
      (data.kind === 'item' && (data.interior || data.roomId)) ||
      data.kind === 'decor' ||
      data.kind === 'furniture'
    )
      decor = true
    if (data.kind && data.kind !== 'item' && data.kind !== 'decor' && data.kind !== 'furniture')
      return decor && (data.kind === 'level' || data.kind === 'building' || data.kind === 'site')
  }
  return decor
}

/** Narrow the drawing pipeline for this shadow camera alone. No layer or castShadow mutation. */
function installSweep(sweep: ReceiverSweep) {
  const { light, pipeline } = sweep
  const shadow = light.shadow
  if (!shadow?.needsUpdate || shadow.biasNode) return
  const camera = shadow.camera as OrthographicCamera
  if (!camera.isOrthographicCamera || camera.view?.enabled || camera.zoom !== 1) return
  shadow.updateMatrices(light)
  const volume = new Box3()
  volume.min.set(camera.left, camera.bottom, -camera.far)
  volume.max.set(camera.right, camera.top, -camera.near)
  const receivers = receiverKey(sweep)
    ? [sweep.coverage.clone().applyMatrix4(camera.matrixWorldInverse)]
    : []
  // PCSS search and filter clamp at 12 texels. Reserve another for the bilinear footprint.
  const padding =
    Math.abs(shadow.normalBias) +
    Math.abs(shadow.bias) * (camera.far - camera.near) +
    13 *
      Math.max(
        (camera.right - camera.left) / shadow.mapSize.x,
        (camera.top - camera.bottom) / shadow.mapSize.y,
      )
  const box = new Box3()
  const transform = new Matrix4()
  const owned = Object.hasOwn(pipeline, 'isCulled')
  const previous = pipeline.isCulled
  pipeline.isCulled = function (object, passCamera) {
    if (previous.call(this, object, passCamera)) return true
    if (passCamera !== camera || !object.castShadow || !object.frustumCulled) return false
    const bounds = ordinaryBounds(object as Mesh)
    if (!bounds) return false
    if (
      isDecorativeLeaf(object) &&
      isTinyDecoration(box.copy(bounds).applyMatrix4(object.matrixWorld))
    )
      return true
    if (!receivers.length) return false
    box
      .copy(bounds)
      .applyMatrix4(transform.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld))
    const pixels = (object as Memoized)[MEMO]?.impactBound
    if (pixels === undefined) return selectShadowCaster(box, volume, receivers, padding) !== 'keep'
    const material = (object as Mesh).material
    const protectedCaster =
      Array.isArray(material) ||
      material.alphaTest > 0 ||
      material.alphaHash ||
      material.transparent ||
      object.userData.kind === 'railing' ||
      object.userData.kind === 'plant'
    const texels = Math.hypot(
      ((box.max.x - box.min.x) * shadow.mapSize.x) / (camera.right - camera.left),
      ((box.max.y - box.min.y) * shadow.mapSize.y) / (camera.top - camera.bottom),
    )
    const result = selectShadowCaster(box, volume, receivers, padding, {
      pixels,
      texels,
      protected: protectedCaster,
      previouslySkipped: sweep.skipped.has(object),
    })
    if (result === 'subpixel') sweep.skipped.add(object)
    else sweep.skipped.delete(object)
    return result !== 'keep'
  }
  return () => {
    if (owned) pipeline.isCulled = previous
    else delete (pipeline as Partial<ShadowPipeline>).isCulled
  }
}
