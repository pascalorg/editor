import { Box3, type Light, type LightShadow, type Matrix4, Object3D } from 'three'
import { readExpAbFlags } from './daylight/exp-ab-flags'
import { getLayoutRevision, isLayoutObserved } from './layer-pass'
import { BATCHED_LAYER, SHADOW_ONLY_LAYER } from './layers'
import { advanceShadowFrame, markCachedShadows } from './shadow-cache'

/**
 * The frame's one walk over the scene graph before it renders: matrices, recomputing only what
 * changed, and the subtrees no pass of this frame can draw.
 *
 * three's `updateMatrixWorld` recomposes every object's local matrix and multiplies every world
 * matrix each time it runs, and every `renderer.render` of the scene runs it again (prepass,
 * scene pass, layer passes, shadows). Editor scenes hold ~10k objects, almost all static, so that
 * was ~13 ms a frame. Here each object remembers the inputs its matrices were last built from —
 * position, quaternion, scale and pivot (or the local matrix itself when `matrixAutoUpdate` is
 * off) and its parent — and is rebuilt only when one differs, or when its parent's world matrix
 * was. The results are the same as three's: a write to `position` is seen the same frame.
 *
 * Every pass also walks the whole graph to find what to draw, and most of an editor scene is not
 * drawable by the color passes: batched originals live on the batched layer, a soloed level's
 * objects on the shadow-only layer. The same walk finds the top-most subtrees with nothing a pass
 * can draw this frame, and they are hidden for the render alone, so three never enters them.
 * Shadow-only content counts as drawable when a light's shadow map renders this frame. Picking,
 * outlines and bounds run outside the render and see the scene unchanged.
 *
 * Those set-aside subtrees are not walked again while nothing could change what they hold: no
 * observed mask write or child insertion or removal anywhere (LayerPassIndex's revision), no move
 * of their parent, and at least every {@link FULL_WALK_FRAMES} frames regardless. Their matrices
 * (picking reads them) are brought up to date on the next full walk.
 *
 * Objects that override `updateMatrixWorld` (cameras, skinned meshes, audio, some helpers) are
 * handed to their own method, which brings their subtree up to date the way three would; they and
 * their subtrees always count as drawable.
 *
 * The walk also tells cached shadow maps (shadow-cache.ts) when a caster changed: it moved,
 * swapped geometry, appeared or vanished, or something above it was shown or hidden. A frame
 * that moves only the eye changes none of that, so it draws no shadow pass.
 */

const BASE_UPDATE_MATRIX_WORLD = Object3D.prototype.updateMatrixWorld
const MATRIX = 16
const FULL_WALK_FRAMES = 30

/** Layers some pass of the frame may draw: everything but the batched originals'. */
const COLOR_LAYERS = ~((1 << BATCHED_LAYER) | (1 << SHADOW_ONLY_LAYER))
const SHADOW_LAYERS = 1 << SHADOW_ONLY_LAYER

/** Bit 1: holds something a color pass draws. Bit 2: something only a shadow pass draws. Bit 3: holds a shadow caster. Bit 4: holds a drawable InstancedMesh/BatchedMesh caster. */
const COLOR = 1
const SHADOW = 2
const CASTER = 4
const INSTANCE_CASTER = 8
/** A packed caster can change its shadow geometry without moving or replacing the mesh. */
const PACKED_CASTER = 16
const DRAWABLE = COLOR | SHADOW

/**
 * `holds`: what the subtree held at its last walk; `idle`: whether it was set aside then;
 * `drawn`: whether the object itself is drawn ({@link isDrawn}); `custom`: whether it overrides
 * `updateMatrixWorld`. Both are fixed by its class.
 */
type InstanceShadowState = {
  matricesRef: unknown
  matricesVersion: number
  morphRef: unknown
  morphVersion: number
  count: number
  infoHash: number
  posVersion: number
  idxVersion: number
}

type Memo = {
  local: Float64Array
  parent: Object3D | null
  visible: boolean
  geometry: unknown
  batchVersion?: number
  holds: number
  idle: boolean
  drawn: boolean
  custom: boolean
  shadowBounds?: Box3
  instanceState?: InstanceShadowState
}
type Memoized = Object3D & { [MEMO]?: Memo }

const MEMO = Symbol('pascal:scene-matrices')

type ShadowLight = Light & { shadow?: LightShadow }
type Caster = Object3D & { isMesh?: boolean; geometry?: unknown }

function memoOf(object: Memoized): Memo {
  let memo = object[MEMO]
  if (!memo) {
    memo = {
      local: new Float64Array(MATRIX).fill(Number.NaN),
      parent: undefined as never,
      visible: object.visible,
      geometry: undefined,
      holds: 0,
      idle: false,
      drawn: isDrawn(object as Drawn),
      custom: object.updateMatrixWorld !== BASE_UPDATE_MATRIX_WORLD,
    }
    object[MEMO] = memo
  }
  return memo
}

/** Whether `object`'s TRS (and pivot) differ from what its matrix was last composed from. */
function trsChanged(object: Object3D, local: Float64Array): boolean {
  const { position: p, quaternion: q, scale: s } = object
  const pivot = (object as { pivot?: { x: number; y: number; z: number } | null }).pivot ?? null
  const px = pivot ? pivot.x : Number.NaN
  const py = pivot ? pivot.y : Number.NaN
  const pz = pivot ? pivot.z : Number.NaN
  if (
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
    // NaN marks "no pivot"; Object.is matches it to itself.
    Object.is(local[10], px) &&
    Object.is(local[11], py) &&
    Object.is(local[12], pz)
  ) {
    return false
  }
  local[0] = p.x
  local[1] = p.y
  local[2] = p.z
  local[3] = q.x
  local[4] = q.y
  local[5] = q.z
  local[6] = q.w
  local[7] = s.x
  local[8] = s.y
  local[9] = s.z
  local[10] = px
  local[11] = py
  local[12] = pz
  return true
}

/** Whether a hand-set local matrix differs from the one the world matrix was last built from. */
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

type Drawn = {
  isMesh?: boolean
  isLine?: boolean
  isPoints?: boolean
  isSprite?: boolean
  isLight?: boolean
  isLOD?: boolean
  isClippingGroup?: boolean
  isBundleGroup?: boolean
}

/** Objects a pass draws or collects itself; groups and plain nodes only hold them. */
function isDrawn(o: Drawn): boolean {
  return (
    o.isMesh === true ||
    o.isLine === true ||
    o.isPoints === true ||
    o.isSprite === true ||
    o.isLight === true ||
    o.isLOD === true ||
    o.isClippingGroup === true ||
    o.isBundleGroup === true
  )
}

/** Top-most subtrees with nothing to draw: for color passes alone, and with shadow-only content. */
type Walk = {
  colorIdle: Object3D[]
  shadowIdle: Object3D[]
  shadowPending: boolean
  /** Subtrees set aside last time may be skipped. */
  skipIdle: boolean
  /** Shadow-casting lights met on the way. */
  shadowLights: ShadowLight[]
  /** A shadow caster moved, swapped geometry or was shown or hidden. */
  sceneChanged: boolean
  /** Union of old + new world bounds of changed casters when `localShadowCache` is enabled. */
  dirtyShadowBounds: Box3 | null
  /** Whether a structural/group/instanced/skinned change requires full shadow invalidation. */
  globalShadowInvalid: boolean
  /** Whether localized shadow bounds tracking is active for this walk. */
  localShadowCache: boolean
  /** Shadow casters walked. */
  casters: number
}

const _casterBox = new Box3()

function unionDirtyShadowBox(walk: Walk, box: Box3): void {
  if (!walk.dirtyShadowBounds) walk.dirtyShadowBounds = new Box3().copy(box)
  else walk.dirtyShadowBounds.union(box)
}

function subtreeHasCaster(root: Object3D): boolean {
  if ((root as Caster).isMesh && root.castShadow) return true
  const children = root.children
  for (let i = 0; i < children.length; i++) {
    if (subtreeHasCaster(children[i]!)) return true
  }
  return false
}

type InstanceCaster = Caster & {
  isInstancedMesh?: boolean
  isBatchedMesh?: boolean
  count?: number
  instanceMatrix?: { version?: number } | null
  morphTexture?: { version?: number } | null
  _matricesTexture?: { version?: number } | null
  _instanceInfo?: ReadonlyArray<{ active: boolean; visible: boolean; geometryIndex: number }>
  _geometryInfo?: ReadonlyArray<{ active: boolean; start: number; count: number }>
  geometry?: {
    attributes?: { position?: { version?: number } }
    index?: { version?: number } | null
  }
}

function hashBatchedInfo(caster: InstanceCaster): { infoHash: number; count: number } {
  const instanceInfo = caster._instanceInfo
  const geometryInfo = caster._geometryInfo
  let h = (instanceInfo?.length ?? 0) | 0
  if (instanceInfo) {
    for (let i = 0; i < instanceInfo.length; i++) {
      const entry = instanceInfo[i]!
      const word = (entry.geometryIndex << 2) | (entry.active ? 2 : 0) | (entry.visible ? 1 : 0)
      h = Math.imul(h ^ word, 2654435761) | 0
    }
  }
  h = Math.imul(h ^ (geometryInfo?.length ?? 0), 2654435761) | 0
  if (geometryInfo) {
    for (let i = 0; i < geometryInfo.length; i++) {
      const entry = geometryInfo[i]!
      const word = (entry.active ? 1 : 0) ^ (entry.start << 1) ^ (entry.count << 9)
      h = Math.imul(h ^ word, 2654435761) | 0
    }
  }
  return { infoHash: h, count: instanceInfo?.length ?? 0 }
}

function instanceStateChanged(
  caster: InstanceCaster,
  memo: Memo,
  alreadyChanged: boolean,
): boolean {
  let matricesRef: unknown = null
  let matricesVersion = -1
  let morphRef: unknown = null
  let morphVersion = -1
  let count = 0
  let infoHash = 0
  let posVersion = -1
  let idxVersion = -1
  if (caster.isBatchedMesh) {
    matricesRef = caster._matricesTexture ?? null
    matricesVersion = caster._matricesTexture?.version ?? -1
    const batched = hashBatchedInfo(caster)
    infoHash = batched.infoHash
    count = batched.count
    posVersion = caster.geometry?.attributes?.position?.version ?? -1
    idxVersion = caster.geometry?.index?.version ?? -1
  } else {
    matricesRef = caster.instanceMatrix ?? null
    matricesVersion = caster.instanceMatrix?.version ?? -1
    morphRef = caster.morphTexture ?? null
    morphVersion = caster.morphTexture?.version ?? -1
    count = caster.count ?? 0
  }
  const prev = memo.instanceState
  if (!prev) {
    memo.instanceState = {
      matricesRef,
      matricesVersion,
      morphRef,
      morphVersion,
      count,
      infoHash,
      posVersion,
      idxVersion,
    }
    return !alreadyChanged
  }
  if (
    prev.matricesRef === matricesRef &&
    prev.matricesVersion === matricesVersion &&
    prev.morphRef === morphRef &&
    prev.morphVersion === morphVersion &&
    prev.count === count &&
    prev.infoHash === infoHash &&
    prev.posVersion === posVersion &&
    prev.idxVersion === idxVersion
  ) {
    return false
  }
  prev.matricesRef = matricesRef
  prev.matricesVersion = matricesVersion
  prev.morphRef = morphRef
  prev.morphVersion = morphVersion
  prev.count = count
  prev.infoHash = infoHash
  prev.posVersion = posVersion
  prev.idxVersion = idxVersion
  return true
}

function trackCasterShadowBounds(caster: Caster, memo: Memo, dirty: boolean, walk: Walk): void {
  if (!walk.localShadowCache) return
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
    if (memo.shadowBounds) {
      unionDirtyShadowBox(walk, memo.shadowBounds)
      unionDirtyShadowBox(walk, _casterBox)
    } else {
      walk.globalShadowInvalid = true
      unionDirtyShadowBox(walk, _casterBox)
    }
    if (!memo.shadowBounds) memo.shadowBounds = new Box3()
    memo.shadowBounds.copy(_casterBox)
  } else if (!memo.shadowBounds) {
    memo.shadowBounds = new Box3().copy(_casterBox)
  }
}

function update(object: Object3D, force: boolean, walk: Walk): number {
  const ancestorMoved = force
  const memo = memoOf(object)
  const wasWalked = memo.parent !== undefined
  if (memo.custom) {
    // A skinned caster animates inside its own update: its shadow cannot be cached.
    if ((object as Caster).isMesh && object.castShadow) {
      walk.sceneChanged = true
      if (walk.localShadowCache) walk.globalShadowInvalid = true
    } else if (walk.localShadowCache && subtreeHasCaster(object)) {
      walk.sceneChanged = true
      walk.globalShadowInvalid = true
    }
    object.updateMatrixWorld(force)
    memo.holds = COLOR | SHADOW | CASTER
    return memo.holds
  }
  // What this walk compares decides, not `matrixWorldNeedsUpdate`: other code's
  // `updateWorldMatrix(true, …)` raises that flag up whole ancestor chains every frame while
  // recomputing the same values, and honouring it forced the entire graph each frame.
  let changed = force
  if (posed.size > 0 && posed.has(object)) {
    object.updateMatrix()
    changed = true
  } else if (object.matrixAutoUpdate) {
    // A matrix kept by hand earlier left 16 numbers here; TRS uses the first 13.
    if (trsChanged(object, memo.local)) {
      object.updateMatrix()
      changed = true
    }
  } else if (matrixChanged(object.matrix, memo.local)) {
    changed = true
  }
  const visChanged = memo.visible !== object.visible
  if (visChanged) memo.visible = object.visible
  // A shadow-neutral mesh stands in for geometry already in the shadow map at the same pose
  // (a compiled slot's tint or paint preview): showing, hiding or adding it changes no shadow.
  const neutral = object.userData.shadowNeutral === true
  // A set-aside subtree that has not itself moved holds what it held; what is inside changes
  // drawability only through a mask or child event, which forces a full walk.
  if (
    walk.skipIdle &&
    memo.idle &&
    !changed &&
    !visChanged &&
    memo.parent === object.parent &&
    (memo.holds & PACKED_CASTER) === 0 &&
    !(walk.localShadowCache && (memo.holds & INSTANCE_CASTER) !== 0)
  )
    return memo.holds
  if (memo.parent !== object.parent) {
    memo.parent = object.parent
    changed = true
  }
  if (changed) {
    if (object.matrixWorldAutoUpdate === true) {
      if (object.parent === null) object.matrixWorld.copy(object.matrix)
      else object.matrixWorld.multiplyMatrices(object.parent.matrixWorld, object.matrix)
    }
    force = true
  }
  object.matrixWorldNeedsUpdate = false

  let all = 0
  if (memo.drawn) {
    const mask = object.layers.mask
    if (mask & COLOR_LAYERS) all |= COLOR
    if (mask & SHADOW_LAYERS) all |= SHADOW
    const caster = object as Caster
    if (caster.isMesh && caster.castShadow && !neutral) {
      walk.casters++
      const instanceCaster = caster as InstanceCaster
      const isInstanceCaster = Boolean(
        instanceCaster.isInstancedMesh || instanceCaster.isBatchedMesh,
      )
      const batchVersion = caster.userData.batchVersion
      if ((mask & (COLOR_LAYERS | SHADOW_LAYERS)) !== 0) {
        all |= CASTER
        if (isInstanceCaster) all |= INSTANCE_CASTER
        if (batchVersion !== undefined) all |= PACKED_CASTER
      }
      const instanceDirty =
        walk.localShadowCache &&
        isInstanceCaster &&
        instanceStateChanged(instanceCaster, memo, changed)
      const dirtyCaster =
        changed ||
        memo.geometry !== caster.geometry ||
        memo.batchVersion !== batchVersion ||
        instanceDirty
      if (dirtyCaster) walk.sceneChanged = true
      trackCasterShadowBounds(caster, memo, dirtyCaster || visChanged, walk)
      memo.geometry = caster.geometry
      memo.batchVersion = batchVersion
    } else if (caster.isMesh && caster.castShadow && (ancestorMoved || (changed && wasWalked))) {
      // A shadow-neutral mesh still moves, both locally and with its ancestors.
      walk.sceneChanged = true
    }
    const light = object as ShadowLight
    if (light.isLight && light.castShadow && light.shadow) {
      walk.shadowLights.push(light)
      if (light.shadow.autoUpdate || light.shadow.needsUpdate) walk.shadowPending = true
    }
  }
  const children = object.children
  for (let i = 0; i < children.length; i++) all |= update(children[i]!, force, walk)
  // Visibility flips on non-shadow-casting display meshes (e.g. THREE.LOD) must not invalidate
  // cached shadow maps; only subtrees holding or previously holding a real caster trigger redraws.
  if (visChanged && !neutral && ((all | memo.holds) & CASTER) !== 0) {
    walk.sceneChanged = true
    const isLeafCaster =
      children.length === 0 &&
      memo.drawn &&
      Boolean((object as Caster).isMesh && (object as Caster).castShadow)
    if (!isLeafCaster) {
      walk.globalShadowInvalid = true
    }
  }
  // Children's results decide which of them to set aside: those with nothing, under a parent
  // that holds something (the parent's own parent sets the parent aside otherwise).
  const drawable = all & DRAWABLE
  if (drawable !== 0) {
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as Memoized
      const childMemo = child[MEMO]
      if (!childMemo) continue
      const held = childMemo.holds & DRAWABLE
      const aside = drawable & COLOR ? !(held & COLOR) : !(held & SHADOW)
      childMemo.idle = aside
      if (!aside) continue
      if (!(held & SHADOW)) walk.shadowIdle.push(child)
      if (drawable & COLOR) walk.colorIdle.push(child)
    }
  }
  memo.holds = all
  return all
}

/**
 * Objects whose `updateMatrix` composes a pose that moves on its own (a construction reveal, an
 * agent's glide: reveal-pose.ts) — their TRS stays put, so they recompose every frame.
 */
const posed = new Set<Object3D>()

/** Marks `object` as composing its matrix from more than its TRS, or no longer (`false`). */
export function setMatrixPosed(object: Object3D, on: boolean): void {
  if (on) {
    posed.add(object)
    return
  }
  posed.delete(object)
  // Its last posed matrix is not what its TRS gives: rebuild on the next walk.
  const memo = (object as Memoized)[MEMO]
  if (memo) memo.local[0] = Number.NaN
}

let lastRevision = -1
let framesSinceFull = 0
/** Casters each scene's last full walk counted. */
const fullCasters = new WeakMap<Object3D, number>()

/**
 * Brings every matrix under `root` up to date, rebuilding only those whose inputs changed.
 * Returns what it found: the subtrees nothing of this frame draws, and the shadow casting lights.
 */
function updateSceneMatrices(root: Object3D): Walk {
  const relaidOut = getLayoutRevision() !== lastRevision
  const skipIdle = isLayoutObserved(root) && !relaidOut && framesSinceFull < FULL_WALK_FRAMES
  framesSinceFull = skipIdle ? framesSinceFull + 1 : 0
  const walk: Walk = {
    colorIdle: [],
    shadowIdle: [],
    shadowPending: false,
    skipIdle,
    shadowLights: [],
    sceneChanged: false,
    dirtyShadowBounds: null,
    globalShadowInvalid: relaidOut,
    localShadowCache: readExpAbFlags().localShadowCache,
    casters: 0,
  }
  update(root, false, walk)
  lastRevision = getLayoutRevision()
  if (!skipIdle) {
    // Only a full walk counts every caster; one fewer than last time is a removed caster.
    if (walk.casters !== fullCasters.get(root)) {
      walk.sceneChanged = true
      walk.globalShadowInvalid = true
    }
    fullCasters.set(root, walk.casters)
  }
  if (
    markCachedShadows(
      walk.shadowLights,
      walk.sceneChanged || relaidOut,
      walk.dirtyShadowBounds,
      walk.globalShadowInvalid || relaidOut,
    )
  )
    walk.shadowPending = true
  if (walk.shadowPending && skipIdle) {
    // Shadow-only content skipped while color-idle must be current before a shadow pass draws it.
    framesSinceFull = FULL_WALK_FRAMES
    return updateSceneMatrices(root)
  }
  return walk
}

/** The shadow map each light had after the last render. */
const shadowMaps = new WeakMap<ShadowLight, unknown>()

const hidden = new Set<Object3D>()

/** Whether `object` is hidden only because this render set it aside (outline proxies read this). */
export function isSetAsideForRender(object: Object3D): boolean {
  return hidden.has(object)
}

/**
 * Runs `render` with the scene's matrices updated once beforehand, three's per-render update off,
 * and the subtrees no pass draws set aside, so every pass sees the same, already current, matrices
 * and walks only what it can draw.
 */
export function renderWithSceneMatrices<T>(
  scene: Object3D,
  render: (lights: readonly ShadowLight[]) => T,
  shadowsEnabled = true,
): T {
  const walk = updateSceneMatrices(scene)
  const idle = walk.shadowPending ? walk.shadowIdle : walk.colorIdle
  hidden.clear()
  for (const object of idle) {
    if (!object.visible) continue
    object.visible = false
    hidden.add(object)
  }
  const auto = scene.matrixWorldAutoUpdate
  scene.matrixWorldAutoUpdate = false
  try {
    return render(shadowsEnabled ? walk.shadowLights : [])
  } finally {
    scene.matrixWorldAutoUpdate = auto
    for (const object of hidden) object.visible = true
    hidden.clear()
    // A light whose shadow map was (re)built during the render drew it without what this frame
    // set aside (a shadow node rebuilt with the pipeline): draw it whole next frame.
    for (const light of walk.shadowLights) {
      const map = light.shadow!.map
      if (shadowMaps.get(light) === map) continue
      shadowMaps.set(light, map)
      if (map) light.shadow!.needsUpdate = true
    }
    advanceShadowFrame(walk.shadowLights, shadowsEnabled)
  }
}
