import { artifactUrl, type ItemNode, isFullDetailCaptureSessionOn } from '@pascal-app/core'
import type { ManifestLodsV1 } from '@pascal-app/core/schema'
import {
  Box3,
  type Camera,
  Euler,
  Frustum,
  Matrix4,
  type Mesh,
  type Object3D,
  Quaternion,
  Vector3,
} from 'three'
import { CameraLoadQueue } from './camera-load-priority'
import { shadowReachesView } from './visual-lod-shadow'

export type VisualLevel = 0 | 1 | 2
export function itemVisualBounds(node: ItemNode) {
  const bounds = node.source?.manifest.bounds ?? node.asset.visualLods?.bounds
  if (!bounds) throw new Error('Missing item visual bounds')
  const transform = new Matrix4()
    .compose(
      new Vector3(...(node.asset.offset ?? [0, 0, 0])),
      new Quaternion().setFromEuler(new Euler(...(node.asset.rotation ?? [0, 0, 0]))),
      new Vector3(...(node.asset.scale ?? [1, 1, 1])),
    )
    .premultiply(new Matrix4().makeScale(...node.scale))
  return new Box3(new Vector3(...bounds.min), new Vector3(...bounds.max)).applyMatrix4(transform)
}

/** Below this height the far mesh is too small to tell from the full one. */
const FAR_PIXELS = 16
/** Up to this height one that is on screen may stay. */
const FAR_HOLD_PIXELS = 24
/** The same for one that reads as blocks. */
const CHUNKY_PIXELS = 20

export function levelForPixels(height: number, previous: VisualLevel): VisualLevel {
  if (previous === 2 && height <= FAR_HOLD_PIXELS) return 2
  if (height < FAR_PIXELS) return 2
  if (previous !== 0 && height <= 112) return 1
  return height < 80 ? 1 : 0
}

// Single-draw box sidecars have no intermediate silhouette. Keep their base mesh until
// the whole prop is small, including when a turn takes it just outside the frustum.
export function isCoarseBoxFallback(lods?: ManifestLodsV1) {
  if (lods?.lod1.kind !== 'reuse' || lods.lod1.level !== 0 || lods.lod2.kind !== 'mesh')
    return false
  const { drawnTriangles, drawGroups } = lods.lod2.cost
  return (
    drawGroups === 1 &&
    drawnTriangles <= 64 &&
    lods.lod0.drawnTriangles >= 500 &&
    lods.lod0.drawnTriangles > 15 * drawnTriangles
  )
}

/** So few triangles are left, or so many went, that the far mesh reads as blocks when large. */
const isChunky = (full: number, far: number) => far <= 128 || (full >= 2000 && full > 40 * far)
const hasChunkyFar = (lods?: ManifestLodsV1) =>
  lods?.lod2.kind === 'mesh' && isChunky(lods.lod0.drawnTriangles, lods.lod2.cost.drawnTriangles)

/** A model this small loads as fast as its sidecar. */
const DIRECT_BYTES = 128 * 1024

/**
 * The tier an item that needs `level` shows first: its middle mesh, since the far one reads as
 * blocks once it covers more than a few of the `pixels` the item stands tall.
 */
export function bootstrapLevel(node: ItemNode, level: VisualLevel, pixels: number): VisualLevel {
  const lods = node.source?.manifest.lods
  const { base, mid, far } = node.asset.visualLods ?? {}
  if (level === 2 || (!level && lods && lods.lod0.storedBytes <= DIRECT_BYTES)) return level
  const chunky = lods ? hasChunkyFar(lods) : base && far && isChunky(base.triangles, far.triangles)
  const usable = lods ? lods.lod2.kind === 'mesh' && !isCoarseBoxFallback(lods) : far && !far.proxy
  if (usable && pixels < (level ? (chunky ? CHUNKY_PIXELS : FAR_HOLD_PIXELS) : FAR_PIXELS)) return 2
  return (lods ? lods.lod1.kind === 'mesh' : mid) ? 1 : level
}

export const FOREGROUND_DISTANCE_SQ = 35 ** 2
export const FOREGROUND_UPGRADES = 8
/** On-screen height from which a visual counts as foreground at any distance. */
export const LANDMARK_PIXELS = 80
/** Diagonal in metres from which an item is a landmark: it keeps its tier off view, and its
 * middle mesh as long as it can be made out. */
const LANDMARK_SIZE = 12
// Jump admissions stay bounded until a second, matching pose confirms rest.
export function tierJump(last: Matrix4, current: Matrix4) {
  const a = last.elements,
    b = current.elements
  return (
    (a[12] - b[12]) ** 2 + (a[13] - b[13]) ** 2 + (a[14] - b[14]) ** 2 >= FOREGROUND_DISTANCE_SQ
  )
}

// Optional viewport measurements for admission. A held picture can refine the tier, but
// must not overwrite the viewport's priority. Owners reuse this object across scans.
type ProjectionInfo = { foreground: boolean; distanceSq: number; pixels: number }

const projection = new Matrix4(),
  frustum = new Frustum(),
  eye = new Vector3(),
  point = new Vector3(),
  world = new Box3()
const lastProjection = new Matrix4(),
  lastView = new Matrix4()
let lastCamera: Camera | undefined,
  lastReversed: boolean | undefined,
  lastSystem: number | undefined
function inFrustum(local: Box3, matrix: Matrix4, camera: Camera) {
  if (
    camera !== lastCamera ||
    camera.reversedDepth !== lastReversed ||
    camera.coordinateSystem !== lastSystem ||
    !lastView.equals(camera.matrixWorldInverse) ||
    !lastProjection.equals(camera.projectionMatrix)
  ) {
    lastCamera = camera
    lastReversed = camera.reversedDepth
    lastSystem = camera.coordinateSystem
    lastProjection.copy(camera.projectionMatrix)
    lastView.copy(camera.matrixWorldInverse)
    projection.multiplyMatrices(lastProjection, lastView)
    frustum.setFromProjectionMatrix(projection, camera.coordinateSystem, camera.reversedDepth)
  }
  return frustum.intersectsBox(world.copy(local).applyMatrix4(matrix))
}

/** A picture's own camera and pixel height, while a capture holds its view (see acquireLod0Lock). */
export type LodCaptureView = { camera: Camera; height: number }
let captureView: LodCaptureView | null = null
export const hasLodCaptureView = () => captureView !== null
export const getLodCaptureView = () => captureView

/** In the viewport's view, or in the view of the capture being taken. */
export function boundsInView(local: Box3, matrix: Matrix4, camera: Camera) {
  if (inFrustum(local, matrix, camera)) return true
  return (
    captureView !== null &&
    captureView.camera !== camera &&
    inFrustum(local, matrix, captureView.camera)
  )
}

// A linked storey's visual scan may be needed even when its eye gate is closed.
export function needsVisualScan(local: Box3, matrix: Matrix4, camera: Camera) {
  if (inFrustum(local, matrix, camera) || shadowReachesView(camera, frustum, world)) return true
  return (
    captureView !== null &&
    captureView.camera !== camera &&
    (inFrustum(local, matrix, captureView.camera) || shadowReachesView(camera, frustum, world))
  )
}

/**
 * The tier `camera` needs. While a capture holds its view the answer is the finer of that and the
 * picture's own need: what the viewport has culled or coarsened still draws whole where the
 * picture looks, and nothing the viewport shows is coarsened for it.
 */
export function projectedLevel(
  local: Box3,
  matrix: Matrix4,
  camera: Camera,
  logicalHeight: number,
  previous: VisualLevel,
  lods?: ManifestLodsV1,
  info?: ProjectionInfo,
): VisualLevel {
  if (visualLod0Required()) return 0
  const coarse = isCoarseBoxFallback(lods)
  const chunky = hasChunkyFar(lods)
  const level = cameraLevel(local, matrix, camera, logicalHeight, previous, coarse, chunky, info)
  if (
    !level ||
    !captureView ||
    (captureView.camera === camera && captureView.height <= logicalHeight)
  )
    return level
  const captured = cameraLevel(
    local,
    matrix,
    captureView.camera,
    captureView.height,
    0,
    coarse,
    chunky,
    undefined,
    camera,
  )
  return Math.min(level, captured) as VisualLevel
}

function cameraLevel(
  local: Box3,
  matrix: Matrix4,
  camera: Camera,
  logicalHeight: number,
  previous: VisualLevel,
  coarse: boolean,
  chunky: boolean,
  info?: ProjectionInfo,
  lightOwner = camera,
): VisualLevel {
  const visible = inFrustum(local, matrix, camera)
  // Use the nearest face, including a little scan headroom on approach. A wide lens or
  // a quick turn must never demote foreground detail. Ortho has no distance falloff.
  eye.setFromMatrixPosition(camera.matrixWorld)
  const distanceSq = world.clampPoint(eye, point).distanceToSquared(eye)
  const hold =
    'isPerspectiveCamera' in camera &&
    distanceSq <= (coarse ? 40 : previous === 0 ? 17 : 15.25) ** 2
  if (info) {
    info.distanceSq = distanceSq
    info.foreground = visible && distanceSq <= FOREGROUND_DISTANCE_SQ
    info.pixels = 0
  }
  if (!visible && (hold || !shadowReachesView(lightOwner, frustum, world))) {
    if (hold) return 0
    if (previous === 2 || !('isPerspectiveCamera' in camera)) return 2
    // Looking back must not show the blocks of a far mesh, nor wait for a landmark once loaded.
    const size = world.getSize(point).length()
    const seen =
      (size * camera.projectionMatrix.elements[5]! * logicalHeight) / 2 / Math.sqrt(distanceSq)
    if (seen < FAR_HOLD_PIXELS) return 2
    return size >= LANDMARK_SIZE && seen >= LANDMARK_PIXELS ? previous : 1
  }
  // Only an upgrade candidate needs the pixel tie-breaker within the hold radius.
  if (hold && (!info || previous === 0)) return 0
  let low = Infinity,
    high = -Infinity,
    left = Infinity,
    right = -Infinity
  const { min, max } = world
  for (let i = 0; i < 8; i++) {
    point
      .set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z)
      .applyMatrix4(camera.matrixWorldInverse)
    if (point.z >= 0) {
      if (info) {
        info.pixels = logicalHeight
        info.foreground = visible
      }
      return 0
    }
    point.applyMatrix4(camera.projectionMatrix)
    low = Math.min(low, point.y)
    high = Math.max(high, point.y)
    left = Math.min(left, point.x)
    right = Math.max(right, point.x)
  }
  const pixels = ((high - low) * logicalHeight) / 2
  if (info) {
    info.pixels = pixels
    info.foreground ||= visible && pixels >= LANDMARK_PIXELS
  }
  if (hold) return 0
  if (coarse) return pixels >= 12 ? 0 : 2
  // A roof seen from afar is a few pixels tall and hundreds wide.
  const [scaleX, scaleY] = [
    camera.projectionMatrix.elements[0]!,
    camera.projectionMatrix.elements[5]!,
  ]
  const width = ((right - left) * logicalHeight * scaleY) / scaleX / 2
  const landmark =
    Math.max(pixels, width) >= FAR_PIXELS && world.getSize(point).length() >= LANDMARK_SIZE
  if (landmark || (chunky && previous === 2 && pixels > CHUNKY_PIXELS))
    return levelForPixels(Math.max(pixels, FAR_PIXELS), previous && 1)
  return levelForPixels(pixels, previous)
}
type ItemVisualUrls = readonly [base: string, mid: string | null, far: string | null]

/** Item owners use loadable URLs. The script compiler still addresses artifacts by digest. */
export function visualArtifact(node: ItemNode): ItemVisualUrls | undefined
export function visualArtifact(
  lods: ManifestLodsV1,
  base: string,
  level: VisualLevel,
): string | null
export function visualArtifact(
  ...args: [ItemNode] | [ManifestLodsV1, string, VisualLevel]
): ItemVisualUrls | string | null | undefined {
  if (args.length === 1) {
    const { source, asset } = args[0]
    if (asset.interactive) return
    if (source) {
      const { manifest, artifact } = source
      const { lods: tiers, animations, lights, cutout, collider } = manifest
      // Walk collides with the mesh on screen, so a base that carries a collider stays on screen.
      // The generator makes no sidecars for one either.
      if (!tiers || animations.length || lights.length || cutout || collider) return
      const url = (level: VisualLevel) => {
        const hash = visualArtifact(tiers, artifact, level)
        return hash && artifactUrl(hash)
      }
      return [artifactUrl(artifact), url(1), url(2)]
    }
    const tiers = asset.visualLods
    if (!tiers || tiers.base.url !== asset.src) return
    const url = (tier: typeof tiers.mid, limit: number) => {
      if (!tier || !(tier.triangles > 0 && tier.triangles < limit) || tier.hash === tiers.base.hash)
        return
      const src = tier.url ?? (tier.hash && artifactUrl(tier.hash))
      if (src && src !== asset.src && src !== artifactUrl(tiers.base.hash)) return src
    }
    const mid = url(tiers.mid, tiers.base.triangles)
    const far = url(tiers.far, mid ? tiers.mid!.triangles : tiers.base.triangles)
    if (mid || far || tiers.cullFar)
      return [asset.src, mid ?? asset.src, tiers.cullFar ? null : (far ?? mid ?? asset.src)]
    return
  }
  const [lods, base, level] = args
  if (!level) return base
  const tier = level === 1 ? lods.lod1 : lods.lod2
  if (tier.kind === 'mesh') return tier.artifact
  if (tier.kind === 'cull') return null
  return level === 2 && tier.level === 1 ? visualArtifact(lods, base, 1) : base
}

/** Whether an item node carries valid tiered LODs (script manifest or catalog `asset.visualLods`). */
export function hasVisualLods(node: { type: string } | undefined): node is ItemNode {
  return node?.type === 'item' && Boolean(visualArtifact(node as ItemNode))
}

/**
 * Resolves the cache key (`hash` or URL) and loadable `src` URL for a tiered item's LOD level, or
 * for what it shows first while nothing of it is on screen and it stands `firstPixels` tall.
 */
export function resolveVisualTierSource(
  node: ItemNode,
  level: VisualLevel,
  firstPixels?: number,
): { key: string | null; src: string | null } {
  if (firstPixels !== undefined)
    return resolveVisualTierSource(node, bootstrapLevel(node, level, firstPixels))
  if (node.source?.manifest.lods) {
    const key = visualArtifact(node.source.manifest.lods, node.source.artifact, level)
    return { key, src: key ? artifactUrl(key) : null }
  }
  const urls = visualArtifact(node)
  const src = urls ? urls[level] : null
  return { key: src, src }
}

const owners = new Set<() => Promise<void>>()
const viewOwners = new Set<() => Promise<void>>()
const wakes = new Set<() => void>()
let holds = 0
export const lod0Locked = () => holds > 0
export const visualLod0Required = () => lod0Locked() || isFullDetailCaptureSessionOn()

const TURN_DISTANCE_SQ = 4 * (1 - Math.cos((10 * Math.PI) / 180))

/** Missing visuals follow the fine scan. Resident swaps accumulate motion from the last admission. */
export function tierPoseChanged(last: Matrix4, current: Matrix4, resident = false): boolean {
  if (last.equals(current)) return false
  const a = last.elements,
    b = current.elements
  const distanceSq = (a[12] - b[12]) ** 2 + (a[13] - b[13]) ** 2 + (a[14] - b[14]) ** 2
  if (distanceSq >= (resident ? 2.5 ** 2 : 0.05 ** 2)) return true
  // The sum of squared basis changes is 4(1 - cos θ) for a turn around any axis.
  let turnSq = 0
  for (let i = 0; i <= 8; i += 4) {
    const dx = a[i]! - b[i]!,
      dy = a[i + 1]! - b[i + 1]!,
      dz = a[i + 2]! - b[i + 2]!
    const chordSq = dx * dx + dy * dy + dz * dz
    if (!resident && chordSq >= 0.00436 ** 2) return true
    turnSq += chordSq
  }
  return resident && turnSq + 4 * Number.EPSILON >= TURN_DISTANCE_SQ
}

export type VisualAdmissionPriority = 'missing' | 'upgrade' | 'downgrade'
export type VisualAdmissionBudget = {
  beginFrame(frameId: number, cameraMoved: boolean): void
  tryAdmit(cost: number, priority: VisualAdmissionPriority, foreground?: boolean): boolean
  remaining(): number
}

type ViewerVisualBudget = VisualAdmissionBudget & {
  withLinkedCopies(sync: () => void): void
  tryTier(
    priority: VisualAdmissionPriority,
    foreground: boolean,
    hash: string | null,
    jump?: boolean,
  ): boolean
  loaded(hash: string, root: Object3D): void
  /** The first mesh of each empty place. */
  readonly outlines: CameraLoadQueue
  /** Full models that a lighter one is on screen for. */
  readonly models: CameraLoadQueue
}

const budgets = new WeakMap<object, ViewerVisualBudget>()
export function getViewerVisualBudget(scope: object): ViewerVisualBudget {
  let budget = budgets.get(scope)
  if (budget) return budget
  let frame = NaN
  let limit = 3
  let spent = 0
  let missing = 0
  let foregroundUpgrades = 0
  let linked = false
  let linkedMisses = 0
  let linkedAllowance = 0
  let downgrades: number | undefined
  let cameraSampled = false
  let settled = false
  let navigating = false
  const loaded = new Set<string>()
  const cold = new Set<string>()
  budget = {
    outlines: new CameraLoadQueue(96, 96, 100),
    models: new CameraLoadQueue(),
    beginFrame(id, moved) {
      if (frame === id) return
      frame = id
      const camera = viewFrames.get(scope)?.id === id
      settled = camera && !moved && cameraSampled
      navigating = camera && moved
      cameraSampled ||= camera
      cold.clear()
      downgrades = camera ? 8 : undefined
      foregroundUpgrades = FOREGROUND_UPGRADES
      // Large towers can have thousands of copies of already loaded prototypes.
      // Each frame installing a new caster requires another full shadow pass.
      // Burst only after a stationary backlog, never for ordinary asset loads.
      linkedAllowance = !moved && linkedMisses >= 32 ? 48 : 0
      linkedMisses = 0
      limit = moved ? 2 : 3
      spent = 0
      missing = 0
    },
    withLinkedCopies(sync) {
      const previous = linked
      linked = true
      try {
        sync()
      } finally {
        linked = previous
      }
    },
    loaded(hash, root) {
      // Static copies share GLTF geometry. The item cache disposes that geometry
      // on eviction, at which point this URL must compete for a cold slot again.
      if (loaded.has(hash)) return
      const mesh = root.getObjectByProperty('isMesh', true) as Mesh | undefined
      if (!mesh?.geometry) return
      const geometry = mesh.geometry
      const evicted = () => {
        loaded.delete(hash)
        geometry.removeEventListener('dispose', evicted)
      }
      geometry.addEventListener('dispose', evicted)
      loaded.add(hash)
    },
    tryTier(priority, foreground, hash, jump = false) {
      if (visualLod0Required()) return true
      // Reusing an installed prototype (including a return from cull) starts
      // no new fetch. Bound distinct cold URLs, not their number of copies.
      if (settled && (!hash || loaded.has(hash))) return true
      if (settled && hash) {
        if (cold.has(hash)) return true
        if (cold.size >= limit) return false
        if (priority === 'missing' && !admit(1, priority, foreground, jump)) return false
        cold.add(hash)
        return true
      }
      return admit(1, priority, foreground, jump)
    },
    tryAdmit(cost, priority, foreground) {
      return admit(cost, priority, foreground, viewFrames.get(scope)?.jump === true)
    },
    remaining: () => limit - spent,
  }
  function admit(
    cost: number,
    priority: VisualAdmissionPriority,
    foreground: boolean | undefined,
    jump: boolean,
  ) {
    if (visualLod0Required()) return true
    if (!Number.isFinite(cost) || cost <= 0) return false
    if (priority !== 'missing' && downgrades !== undefined) {
      if (navigating && !foreground && !jump) return false
      if (settled && cost === 1) return true
    }
    // Close-ups leave the general allowance intact, but respect a viewer already
    // saturated by missing draws from other owners.
    if (foreground && priority === 'upgrade') {
      if (spent === limit || cost > foregroundUpgrades) return false
      foregroundUpgrades -= cost
      return true
    }
    // Camera-driven coarsening has its own bounded allowance. Keep the general
    // admission contract for callers that supply no camera frame.
    if (priority === 'downgrade' && downgrades !== undefined) {
      if (cost > downgrades) return false
      downgrades -= cost
      return true
    }
    // Leave one unit for visible holes even when upgrades are visited first.
    const reserve = priority !== 'missing' && missing === 0 ? 1 : 0
    if (cost > limit - spent - reserve) {
      if (!linked || priority !== 'missing' || cost !== 1) return false
      if (!linkedAllowance) {
        linkedMisses++
        return false
      }
      linkedAllowance--
      return true
    }
    spent += cost
    if (priority === 'missing') missing += cost
    return true
  }
  budgets.set(scope, budget)
  return budget
}

export function tryAdmitVisualChange(
  scope: object,
  frameId: number,
  cameraMoved: boolean,
  cost = 1,
  priority: VisualAdmissionPriority = 'upgrade',
): boolean {
  const budget = getViewerVisualBudget(scope)
  budget.beginFrame(frameId, cameraMoved)
  return budget.tryAdmit(cost, priority)
}

const viewFrames = new WeakMap<
  object,
  { id: number; view: Matrix4; projection: Matrix4; jump: boolean }
>()
/** R3F's clock and the engine's compile phase receive the same frame timestamp. */
export function visualBudgetForCamera(scope: object, frameId: number, camera: Camera) {
  const budget = getViewerVisualBudget(scope)
  budget.outlines.camera = budget.models.camera = camera
  let frame = viewFrames.get(scope)
  if (frame?.id === frameId) return budget
  if (!frame) {
    frame = {
      id: frameId,
      view: camera.matrixWorld.clone(),
      jump: false,
      projection: camera.projectionMatrix.clone(),
    }
    viewFrames.set(scope, frame)
  }
  const moved =
    !frame.view.equals(camera.matrixWorld) || !frame.projection.equals(camera.projectionMatrix)
  frame.id = frameId
  frame.jump = tierJump(frame.view, camera.matrixWorld)
  frame.view.copy(camera.matrixWorld)
  frame.projection.copy(camera.projectionMatrix)
  budget.beginFrame(frameId, moved)
  return budget
}
/**
 * `settle` brings the owner to LOD0 for a held lock. `settleView`, for an owner that picks tiers
 * with `projectedLevel`, finishes loading what a held capture view needs; instancing and batches
 * stay as they are.
 */
export function registerVisualOwner(
  settle: () => Promise<void>,
  wake?: () => void,
  settleView?: () => Promise<void>,
) {
  const resume = () => wake?.()
  wakes.add(resume)
  owners.add(settle)
  if (settleView) viewOwners.add(settleView)
  return () => {
    owners.delete(settle)
    if (settleView) viewOwners.delete(settleView)
    wakes.delete(resume)
  }
}
function abortError(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new Error('LOD0 lock aborted')
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/**
 * Holds a picture's view instead of the lock: tiers follow `projectedLevel` for that camera, no
 * owner stands down, and the release hands the viewport its own tiers back. Captures run one at a
 * time, so one view is held at most.
 */
async function holdCaptureView(view: LodCaptureView, signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal)
  captureView = view
  let released = false
  const release = () => {
    if (released) return
    released = true
    if (captureView === view) captureView = null
    for (const resume of wakes) resume()
  }
  signal?.addEventListener('abort', release, { once: true })
  try {
    await awaitWithSignal(Promise.all([...viewOwners].map((settle) => settle())), signal)
    signal?.removeEventListener('abort', release)
    return release
  } catch (error) {
    signal?.removeEventListener('abort', release)
    release()
    throw error
  }
}

/**
 * Every visual at LOD0, instancing and batches stood down, until the returned release: what an
 * export or a hero picture needs. With `view`, a routine picture's lighter hold instead: the scene
 * keeps its instancing and batches and only loads the tiers that camera needs.
 */
export async function acquireLod0Lock(signal?: AbortSignal, view?: LodCaptureView) {
  if (view) return holdCaptureView(view, signal)
  if (signal?.aborted) throw abortError(signal)
  holds++
  let released = false
  const release = () => {
    if (!released) {
      released = true
      holds--
      if (!holds) for (const resume of wakes) resume()
    }
  }
  signal?.addEventListener('abort', release, { once: true })
  try {
    const seen = new Set<() => Promise<void>>()
    for (;;) {
      if (signal?.aborted) throw abortError(signal)
      const pending = [...owners].filter((owner) => !seen.has(owner))
      if (!pending.length) {
        signal?.removeEventListener('abort', release)
        return release
      }
      await awaitWithSignal(
        Promise.all(
          pending.map((owner) => {
            seen.add(owner)
            return owner()
          }),
        ),
        signal,
      )
    }
  } catch (error) {
    signal?.removeEventListener('abort', release)
    release()
    throw error
  }
}
