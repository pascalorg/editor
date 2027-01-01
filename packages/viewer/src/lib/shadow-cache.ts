import { Box3, type Light, type LightShadow, type Object3D, Vector3 } from 'three'
import {
  commitShadow,
  planShadows,
  type ShadowKey,
  type ShadowReason,
  type ShadowReceipt,
  sameShadowKey,
} from '../engine/shadow-plan'
import { getStationaryFrames, VIEW_SETTLE_FRAMES } from '../engine/view-motion'
import { readExpAbFlags } from './daylight/exp-ab-flags'
import { requestViewerFrame } from './frame-demand'
import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import { pendingPerfWork } from './perf-pending-work'
import { cascadesOf } from './shadow-cascades'
import { waitsForNextStep } from './shadow-pace'
import {
  isDerivedCasterChange,
  isDerivedGeometryChange,
  resolveShadowRequest,
  type ShadowRequestTag,
  type ShadowUrgency,
} from './shadow-urgency'

export {
  type InstanceCaster,
  type InstanceShadowState,
  instanceStateChanged,
  materialDepthPolicy,
} from './shadow-caster-state'

type ShadowLight = Light & {
  shadow?: LightShadow
  target?: Object3D
  distance?: number
  angle?: number
}

type MatrixStamp = { elements: readonly number[]; key: string }

type Entry = {
  world?: MatrixStamp
  target?: MatrixStamp
  projection?: MatrixStamp
  key?: ShadowKey
  settings?: ReturnType<typeof settingsFor>
  owner?: string
  clip: string
  coverage?: string
  signature?: number
  geometryRevision?: number
  readGeometryRevision?: () => number
  assignment: number
  caster: number
  device: number
  request: number
  map: LightShadow['map']
  missed: number
  committed?: ShadowReceipt
  pending?: ShadowReceipt
  reasons: Set<ShadowReason>
  /** Unpublished damage includes something the user is entitled to see at once. */
  urgent: boolean
  deferred: boolean
}

const entries = new WeakMap<ShadowLight, Entry>()
let generation = 0
let publishedDepth = 0
export const shadowDepthVersion = () => publishedDepth
let request = 0
let urgentRequest = 0
let nearRequest = 0
/** The caster of the last `near` request, and all it stood in since the one before. */
const [nearCaster, nearSpan] = [new Box3(), new Box3()]
let derivedChange = 0
const requestsByReason = new Map<ShadowReason, number>()
let shadowUpdateSuppressDepth = 0
const pending = pendingPerfWork('shadow-cache')
let shadowsAvailable = false

/** One publication per edit. Later asynchronous geometry publications report their own deltas. */
export const SHADOW_SETTLE_FRAMES = 1
const MAX_MISSED_PASSES = 3

function entryFor(light: ShadowLight): Entry {
  let state = entries.get(light)
  if (!state) {
    state = {
      clip: '',
      assignment: 0,
      caster: 0,
      device: 0,
      request,
      map: light.shadow?.map ?? null,
      missed: 0,
      reasons: new Set(),
      urgent: false,
      deferred: false,
    }
    entries.set(light, state)
  }
  return state
}

export type ShadowCacheStats = {
  checks: number
  invalidations: number
  localizedSkips: number
  requests: number
  coalesced: number
  /** Maps left as they were because the view moved and nobody edited anything. */
  deferrals: number
  renders: number
  failures: number
}
const emptyStats = {
  checks: 0,
  invalidations: 0,
  localizedSkips: 0,
  requests: 0,
  coalesced: 0,
  deferrals: 0,
  renders: 0,
  failures: 0,
}
const shadowStats: ShadowCacheStats = { ...emptyStats }
type CompilerSource = 'document' | 'hydration' | 'presentation' | 'storey'
let compilerSource: CompilerSource | undefined
type ShadowEvent = {
  light: string
  generation: number
  phase: 'requested' | 'marked' | 'rendered' | 'failed'
  reasons: ShadowReason[]
  source?: CompilerSource | 'explicit' | 'unspecified'
}
const events: ShadowEvent[] = []
function log(
  light: string,
  generation: number,
  phase: ShadowEvent['phase'],
  reasons: ShadowReason[],
  source?: ShadowEvent['source'],
) {
  if (events.length === 128) events.shift()
  events.push({ light, generation, phase, reasons, source })
}

export function readShadowLedger(): readonly ShadowEvent[] {
  return events.map((event) => ({ ...event, reasons: [...event.reasons] }))
}
export function readShadowCacheStats(): ShadowCacheStats {
  return { ...shadowStats }
}
export function resetShadowCacheStatsForTests(): void {
  Object.assign(shadowStats, emptyStats)
  events.length = 0
}

/** Record shadow map renders executed by a custom ShadowNode (e.g. UltraCsmShadowNode). */
export function recordExternalShadowRender(lightName: string, count = 1): void {
  if (count <= 0) return
  shadowStats.renders += count
  publishedDepth++
  log(lightName, generation, 'rendered', ['pose'], 'explicit')
}

export function withSuppressedShadowUpdate<T>(fn: () => T): T {
  shadowUpdateSuppressDepth++
  try {
    return fn()
  } finally {
    shadowUpdateSuppressDepth--
  }
}

/** The engine's invalidateShadows() forwards no arguments. Scope attribution to that call only. */
export function withCompilerShadowSource(source: CompilerSource, invalidate: () => void) {
  const previous = compilerSource
  compilerSource = source
  try {
    invalidate()
  } finally {
    compilerSource = previous
  }
}

/** Unattributed legacy requests draw at once, as edits. A `near` one says where its caster is. */
export function requestShadowUpdate(
  tag?: ShadowRequestTag,
  urgency?: ShadowUrgency,
  caster?: Box3,
): void {
  if (shadowUpdateSuppressDepth > 0) return
  const source = tag ? 'explicit' : (compilerSource ?? 'unspecified')
  const { reason, urgency: resolved } = resolveShadowRequest(tag ?? compilerSource, urgency)
  request = ++generation
  if (resolved === 'near') {
    nearRequest = request
    nearSpan.copy(nearCaster)
    if (caster) nearSpan.union(nearCaster.copy(caster))
  } else if (resolved !== 'derived') urgentRequest = request
  requestsByReason.set(reason, request)
  shadowStats.requests++
  log('*', request, 'requested', [reason], source)
  if (PERF_OVERLAY_ENABLED) pending.set(shadowsAvailable)
}

/** For cascades, which keep their own dirty state. `far` is the newest urgent change not `near`. */
export function shadowChangeVersions(): { any: number; urgent: number; far: number } {
  const urgent = Math.max(urgentRequest, nearRequest)
  return { any: Math.max(request, derivedChange), urgent, far: urgentRequest }
}

export function suspendShadowPendingWork(): void {
  shadowsAvailable = false
  pending.set(false)
}

export function clearShadowPendingWork(): void {
  suspendShadowPendingWork()
}

const _lightCenter = new Vector3()
const MAX_LOCAL_SHADOW_RANGE = 250
const LOCAL_SHADOW_MARGIN = 0.15

function lightBoundsIntersect(light: ShadowLight, dirtyBox: Box3): boolean {
  const bounded = light as ShadowLight & {
    isSpotLight?: boolean
    isPointLight?: boolean
    distance?: number
  }
  if (!bounded.isSpotLight && !bounded.isPointLight) return true
  const range = bounded.distance
  if (
    !(typeof range === 'number' && range > 0 && Number.isFinite(range)) ||
    range >= MAX_LOCAL_SHADOW_RANGE
  ) {
    return true
  }
  _lightCenter.setFromMatrixPosition(light.matrixWorld)
  const r = range + LOCAL_SHADOW_MARGIN
  return (
    dirtyBox.max.x >= _lightCenter.x - r &&
    dirtyBox.min.x <= _lightCenter.x + r &&
    dirtyBox.max.y >= _lightCenter.y - r &&
    dirtyBox.min.y <= _lightCenter.y + r &&
    dirtyBox.max.z >= _lightCenter.z - r &&
    dirtyBox.min.z <= _lightCenter.z + r
  )
}

// A fitted sun hundreds of metres away can wobble a few ulps after normalization.
// Compare with the last published value, so rounding boundaries cannot alternate keys
// and a sequence of individually tiny edits still accumulates to a real change.
function sameDepthNumber(a: number, b: number) {
  return (
    a === b || (Number.isFinite(b) && Math.abs(a - b) <= 1e-12 + 32 * Number.EPSILON * Math.abs(b))
  )
}

function matrixStamp(matrix: Object3D['matrixWorld'], previous?: MatrixStamp): MatrixStamp {
  const elements = matrix.elements
  if (previous) {
    let i = 0
    while (i < elements.length && sameDepthNumber(elements[i]!, previous.elements[i]!)) i++
    if (i === elements.length) return previous
  }
  return { elements: elements.slice(), key: elements.join(',') }
}

function settingsFor(light: ShadowLight) {
  const { camera, mapSize, bias, normalBias, radius, mapType } = light.shadow!
  return {
    system: camera.coordinateSystem,
    reversed: camera.reversedDepth,
    distance: light.distance,
    angle: light.angle,
    width: mapSize.x,
    height: mapSize.y,
    bias,
    normalBias,
    radius,
    layers: camera.layers.mask,
    mapType,
  }
}

function keyFor(light: ShadowLight, state: Entry): ShadowKey {
  const shadow = light.shadow!
  const cam = shadow.camera
  const world = matrixStamp(light.matrixWorld, state.world)
  const target = light.target && matrixStamp(light.target.matrixWorld, state.target)
  const projection = matrixStamp(cam.projectionMatrix, state.projection)
  const old = state.key
  const settings = state.settings
  if (
    old &&
    settings &&
    old.lightIdentity === light.uuid &&
    old.assignmentGeneration === state.assignment &&
    old.casterContentGeneration === state.caster &&
    old.deviceGeneration === state.device &&
    old.clipPolicy === state.clip &&
    old.receiverCoverage === state.coverage &&
    state.world === world &&
    state.target === target &&
    state.projection === projection &&
    settings.system === cam.coordinateSystem &&
    settings.reversed === cam.reversedDepth &&
    settings.distance === light.distance &&
    settings.angle === light.angle &&
    settings.width === shadow.mapSize.x &&
    settings.height === shadow.mapSize.y &&
    sameDepthNumber(shadow.bias, settings.bias) &&
    sameDepthNumber(shadow.normalBias, settings.normalBias) &&
    settings.radius === shadow.radius &&
    settings.layers === cam.layers.mask &&
    settings.mapType === shadow.mapType
  )
    return old
  state.world = world
  state.target = target
  state.projection = projection
  const next = settingsFor(light)
  state.settings = next
  const { width, height, bias, normalBias, radius, layers, mapType } = next
  state.key = {
    lightIdentity: light.uuid,
    assignmentGeneration: state.assignment,
    transform: `${world.key}|${target?.key ?? ''}`,
    projection: `${projection.key}|${next.system}|${next.reversed}|${next.distance}|${next.angle}`,
    mapConfig: [width, height, bias, normalBias, radius, layers, mapType].join(','),
    casterContentGeneration: state.caster,
    deviceGeneration: state.device,
    clipPolicy: state.clip,
    receiverCoverage: state.coverage,
  }
  return state.key
}

export function setShadowCoverage(light: ShadowLight, coverage: string | undefined) {
  entryFor(light).coverage = coverage
}

/** Room slots may change owner without moving. Keep assignment separate from lamp brightness. */
export function setShadowOwner(light: ShadowLight, owner: string) {
  const state = entryFor(light)
  if (state.owner === owner) return
  state.owner = owner
  state.assignment++
}

/** A disabled or detached light stops observing scene edits. Its last depth is then untrusted. */
export function releaseShadowLight(light: ShadowLight) {
  const state = entries.get(light)
  if (!state) return
  state.caster = ++generation
  state.urgent = true
  state.reasons.add('toggle')
}

/** Also used by independent R3F and capture renders which run before the engine's frame walk. */
export function stageShadowInputs(
  light: ShadowLight,
  signature: number | undefined,
  clip: string,
  geometryRevision: number,
  readGeometryRevision?: () => number,
) {
  if (!light.shadow || light.shadow.autoUpdate) return
  const state = entryFor(light)
  if (readGeometryRevision !== undefined) state.readGeometryRevision = readGeometryRevision
  const castersChanged = signature !== undefined && state.signature !== signature
  if (castersChanged || state.geometryRevision !== geometryRevision) {
    if (castersChanged || !isDerivedGeometryChange(state.geometryRevision, geometryRevision))
      state.urgent = true
    state.geometryRevision = geometryRevision
    state.signature = signature
    state.caster = ++generation
    state.reasons.add('geometry')
  }
  state.clip = clip
  // Engine scenes reconcile after updating the world matrices. Standalone R3F has no such walk.
  if (signature !== undefined) reconcile(light, state)
}

/**
 * Only the casters' content is behind, and only through work nobody is waiting to see: the
 * published depth still matches the light that samples it. Any other key difference draws now,
 * but for a lamp that is followed in steps.
 */
function canWait(light: ShadowLight, state: Entry, key: ShadowKey) {
  const last = state.committed?.key
  if (!last || state.urgent || state.pending || light.shadow!.needsUpdate) return false
  const still = { ...key, casterContentGeneration: last.casterContentGeneration }
  if (getStationaryFrames() < VIEW_SETTLE_FRAMES && sameShadowKey(still, last)) return true
  return sameShadowKey({ ...still, transform: last.transform }, last) && waitsForNextStep(light)
}

function reconcile(light: ShadowLight, state: Entry) {
  const shadow = light.shadow!
  if (state.request !== request) {
    for (const [reason, revision] of requestsByReason) {
      if (revision > state.request) state.reasons.add(reason)
    }
    state.caster = Math.max(request, state.caster)
    if (
      urgentRequest > state.request ||
      (nearRequest > state.request && lightBoundsIntersect(light, nearSpan))
    )
      state.urgent = true
    state.request = request
  }
  if (shadow.map !== state.map) {
    state.map = shadow.map
    state.device++
    state.reasons.add('resource')
  }
  const key = keyFor(light, state)
  if (
    !state.pending &&
    !shadow.needsUpdate &&
    state.committed &&
    sameShadowKey(key, state.committed.key)
  )
    return
  if (light.intensity > 0 && canWait(light, state, key)) {
    if (!state.deferred) shadowStats.deferrals++
    state.deferred = true
    // On demand, the view's last moving frame would otherwise be the last frame drawn.
    requestViewerFrame('shadow-deferred')
    return
  }
  const { decisions } = planShadows(
    [
      {
        key,
        committed: state.committed,
        pending: state.pending,
        active: light.intensity > 0,
      },
    ],
    null,
    generation,
  )
  const decision = decisions[0]!
  if (decision.action === 'draw' || (decision.action === 'reuse' && shadow.needsUpdate)) {
    for (const reason of decision.reasons) state.reasons.add(reason)
    if (!decision.reasons.length) state.reasons.add('resource')
    state.pending = { key, generation: ++generation }
    state.urgent = false
    state.deferred = false
    if (!shadow.needsUpdate) {
      shadow.needsUpdate = true
      shadowStats.invalidations++
    } else shadowStats.coalesced++
    log(light.uuid, generation, 'marked', [...state.reasons])
  }
}

/** All producers feed the same pending key. A dirty local light covers both old and new extents. */
export function markCachedShadows(
  lights: readonly ShadowLight[],
  sceneChanged: boolean,
  dirtyShadowBounds: Box3 | null = null,
  globalShadowInvalid = true,
  reason: ShadowReason | ReadonlySet<ShadowReason> = 'geometry',
): boolean {
  const local =
    sceneChanged &&
    !globalShadowInvalid &&
    dirtyShadowBounds &&
    !dirtyShadowBounds.isEmpty() &&
    readExpAbFlags().localShadowCache
  const changes = typeof reason === 'string' ? new Set([reason]) : reason
  const derived = isDerivedCasterChange(changes)
  if (sceneChanged && derived) derivedChange = ++generation
  let drawing = false
  let waiting = false
  for (const light of lights) {
    const shadow = light.shadow
    if (!shadow || shadow.autoUpdate) continue
    const cascades = cascadesOf(shadow)
    if (cascades) {
      if (light.castShadow && cascades.needsRender(sceneChanged && !derived)) drawing = true
      continue
    }
    const state = entryFor(light)
    if (sceneChanged) {
      if (!local || lightBoundsIntersect(light, dirtyShadowBounds!)) {
        state.caster = ++generation
        for (const change of changes) state.reasons.add(change)
        if (!derived) state.urgent = true
      } else if (light.intensity > 0) shadowStats.localizedSkips++
    }
    const latestGeoRev = state.readGeometryRevision?.()
    if (
      latestGeoRev !== undefined &&
      state.geometryRevision !== undefined &&
      state.geometryRevision !== latestGeoRev
    ) {
      if (!isDerivedGeometryChange(state.geometryRevision, latestGeoRev)) state.urgent = true
      state.geometryRevision = latestGeoRev
      state.caster = ++generation
      state.reasons.add('geometry')
    }
    // Keep damage for a dormant slot, but defer key construction and planning until it lights up.
    if (light.intensity <= 0) continue
    shadowStats.checks++
    reconcile(light, state)
    drawing ||= shadow.needsUpdate
    waiting ||=
      light.castShadow &&
      light.intensity > 0 &&
      shadow.needsUpdate &&
      state.missed < MAX_MISSED_PASSES
  }
  if (PERF_OVERLAY_ENABLED && waiting && shadowsAvailable) pending.set(true)
  return drawing
}

/** Capture the submitted receipts by identity so an edit during render cannot acknowledge itself. */
export function shadowSubmissions(
  lights: readonly ShadowLight[],
  out: (ShadowReceipt | undefined)[] = [],
) {
  out.length = lights.length
  for (let i = 0; i < lights.length; i++) {
    const light = lights[i]!
    out[i] = light.shadow?.needsUpdate ? entries.get(light)?.pending : undefined
  }
  return out
}

/** r187 clears needsUpdate only after a shadow pass. Missing receivers leave it set. */
export function advanceShadowFrame(
  lights: readonly ShadowLight[] = [],
  enabled = true,
  success = true,
  submissions = lights.map((light) => entries.get(light)?.pending),
): void {
  let waiting = false
  for (let i = 0; i < lights.length; i++) {
    const light = lights[i]!
    const state = entries.get(light)
    const shadow = light.shadow
    if (!state || !shadow || shadow.autoUpdate || cascadesOf(shadow)) continue
    const submitted = submissions[i]
    if (submitted && state.pending === submitted && enabled && success && !shadow.needsUpdate) {
      const receipt = commitShadow(submitted.key, submitted.generation, {
        rendered: true,
        currentGeneration: state.pending.generation,
      })
      if (receipt) {
        state.committed = receipt
        state.pending = undefined
        state.map = shadow.map
        publishedDepth++
        shadowStats.renders++
        log(light.uuid, receipt.generation, 'rendered', [...state.reasons])
        state.reasons.clear()
      }
    } else if (state.pending && (!success || !shadow.needsUpdate)) {
      // A newer submission, a throw, or a skipped renderer must be retried even if the bit cleared.
      state.reasons.add('retry')
      if (!shadow.needsUpdate) {
        shadow.needsUpdate = true
        log(light.uuid, state.pending.generation, 'marked', [...state.reasons])
      }
      if (!success) {
        shadowStats.failures++
        log(light.uuid, state.pending.generation, 'failed', [...state.reasons])
      }
    } else if (!submitted && shadow.map !== state.map) {
      // Renderer rebuilt an unrequested map while shadow-only branches were set aside.
      state.device++
      state.map = shadow.map
      state.reasons.add('resource')
      reconcile(light, state)
    }
    if (!enabled || !light.castShadow || light.intensity <= 0) continue
    state.missed = shadow.needsUpdate ? state.missed + 1 : 0
    waiting ||=
      state.request !== request ||
      state.deferred ||
      (shadow.needsUpdate && state.missed < MAX_MISSED_PASSES)
  }
  if (!PERF_OVERLAY_ENABLED) return
  shadowsAvailable = enabled && lights.some((light) => light.castShadow && light.intensity > 0)
  pending.set(waiting)
}
