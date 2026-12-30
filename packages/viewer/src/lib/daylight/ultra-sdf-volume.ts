import { sceneRegistry, useInteractive, useScene } from '@pascal-app/core'
import {
  DataTexture,
  FloatType,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  type Object3D,
  RGBAFormat,
  Vector3,
} from 'three'
import {
  computeKernel,
  Fn,
  globalId,
  texture,
  texture3D,
  textureStore,
  uniform,
  velocity,
} from 'three/tsl'
import { NodeUpdateType, type PassNode, Storage3DTexture } from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { pendingCompiledFrameCount } from '../compiled-frame-sync'
import { materialTextureLoadState } from '../materials'
import { scenePendingWork } from '../perf-pending-work'
import { sectionActive, sectionSignature } from '../section'
import { projectionChanged } from './frame-history'
import type { DaylightAtmosphereSource } from './look'
import { openingsSwinging } from './opening-swing'
import { daylightRooms } from './rooms'
import {
  makeAirLightKernel,
  makeBakeBoxesKernel,
  makeInjectKernel,
  makePrefilterKernel,
} from './ultra-sdf-kernels'
import { AsyncSdfProducer, type SdfSceneSnapshot } from './ultra-sdf-producer'
import {
  CELL_FAR,
  CELL_NEAR,
  clipCenter,
  clipCenterFar,
  GRID_FAR,
  GRID_NEAR,
  MAX_BOXES_FAR,
  MAX_BOXES_NEAR,
  MAX_LAMPS,
  MAX_PORTALS,
  packBoxesFar,
  packBoxesNear,
  packLamps,
  packPortals,
  type SdfCoverageStats,
  type SdfPackResult,
} from './ultra-sdf-scene'

type KeyLight = Pick<DaylightAtmosphereSource, 'sunIntensity' | 'sunDirection' | 'sunColor'>

const EMPTY_PACK: SdfPackResult = {
  count: 0,
  inBounds: 0,
  structuralInBounds: 0,
  packedStructural: 0,
  packedProps: 0,
  packedStairs: 0,
}

let liveSdfStats: SdfCoverageStats | null = null

export function getUltraSdfStats(): SdfCoverageStats | null {
  return liveSdfStats
    ? { ...liveSdfStats, near: { ...liveSdfStats.near }, far: { ...liveSdfStats.far } }
    : null
}

function volume(name: string, grid: readonly [number, number, number], divisor = 1) {
  const v = new Storage3DTexture(grid[0] / divisor, grid[1] / divisor, grid[2] / divisor)
  v.name = name
  v.type = HalfFloatType
  v.minFilter = v.magFilter = LinearFilter
  v.generateMipmaps = false
  return v
}

function table(size: number) {
  const values = new Float32Array(size * 12)
  const map = new DataTexture(values, 3, size, RGBAFormat, FloatType)
  return { values, map, node: texture(map), count: uniform(0, 'int') }
}

function kernel(
  name: string,
  grid: readonly [number, number, number],
  divisor: number,
  gpuPassLabel: 'bake' | 'inject' | 'prefilter',
  write: () => void,
) {
  const node = computeKernel(Fn(write)(), [4, 4, 4]).setName(name)
  node.dispatchSize = grid.map((n) => n / (divisor * 4))
  ;(node as unknown as { userData: Record<string, unknown> }).userData = { gpuPassLabel }
  return node
}

// A registered item can still hold a loading placeholder. ItemSystem clears the dirty
// mark only when the model has loaded or terminally failed, without a second registration.
function awaitingModels() {
  const { dirtyNodes } = useScene.getState()
  for (const id of dirtyNodes) {
    if (sceneRegistry.nodes.get(id)?.userData.itemModelSettled === false) return true
  }
  return false
}

/**
 * Wait for the hydrated graph. Registry membership changes cover late item mounts.
 * Baked GLBs mount a scene child after Suspense resolves. Geometry publications
 * (including animated doors) alone cannot reopen a settled snapshot.
 */
export function createPresentationTopology(scene: Object3D, invalidate?: () => void) {
  let project: string | null | undefined
  let hydration: object | null | undefined
  let membership = -1
  let geometry = -1
  let waitedFrames = 0
  let locked = false
  let unpainted = false
  let generation = 0
  return () => {
    const { projectId, geometryRevision } = useViewer.getState()
    const { rootNodeIds, hydrationId } = useScene.getState()
    const next = rootNodeIds.length ? sceneRegistry.revision : scene.children.length
    if (project !== projectId || hydration !== hydrationId || membership !== next) {
      project = projectId
      hydration = hydrationId
      membership = next
      locked = false
      unpainted = false
      waitedFrames = 0
      geometry = -1
    }
    const painting = materialTextureLoadState().pending > 0
    // The snapshot averages the maps, so one that lands after the limit is worth a second one.
    if (locked && unpainted && !painting) locked = unpainted = false
    if (locked) return generation
    // Match SceneReadyTracker's limit on stale dirty marks. Compiler queues are finite.
    const settling = ++waitedFrames < 180
    if (
      scenePendingWork.size ||
      pendingCompiledFrameCount() ||
      (settling && (painting || awaitingModels()))
    ) {
      geometry = -1
      invalidate?.()
      return null
    }
    if (settling && geometry !== geometryRevision) {
      geometry = geometryRevision
      invalidate?.()
      return null
    }
    locked = true
    unpainted = painting
    return ++generation
  }
}

/** Relative change of the lamp gain that refreshes the cached radiance. */
const LAMP_GAIN_STEP = 0.02

export type SdfVolumeOptions = {
  staticPresentation?: boolean
  reversedDepth?: boolean
  onSnapshotReady?: () => void
  createWorker?: () => Worker | null
  allowTestFallback?: boolean
}

/**
 * Dual-cascade 3D SDF + Radiance Cache volume manager:
 * - Cascade 0 (Near): 12.5 cm voxels over 12 m × 6 m × 12 m (interior/bathroom detail).
 * - Cascade 1 (Far): 50 cm voxels over 48 m × 32 m × 48 m (atrium + exterior terrace reach).
 * - Async coalescing SDF geometry extraction via `AsyncSdfProducer` (Astra P0 #1).
 * - Separate `bake`, `inject`, and `prefilter` compute dispatches for `gpu-compute-timing.ts`.
 */
export function createSdfVolume(pass: PassNode, source: KeyLight, options: SdfVolumeOptions = {}) {
  const { camera } = pass
  const reversedDepth = options.reversedDepth === true

  const boxesNear = table(MAX_BOXES_NEAR)
  const boxesFar = table(MAX_BOXES_FAR)
  const lampsNear = table(MAX_LAMPS)
  const lampsFar = table(MAX_LAMPS)
  const portals = table(MAX_PORTALS)

  // Cascade 0 (Near: 12.5 cm, 96×48×96)
  const field0 = volume('Ultra_SDF_C0', GRID_NEAR)
  const rad0 = volume('Ultra_Radiance_C0', GRID_NEAR)
  // Cascade 1 (Far: 50 cm, 96×64×96 + half-res prefiltered wide + airLight)
  const field1 = volume('Ultra_SDF_C1', GRID_FAR)
  const rad1 = volume('Ultra_Radiance_C1', GRID_FAR)
  const wide1 = volume('Ultra_RadianceWide_C1', GRID_FAR, 2)
  const air1 = volume('Ultra_Air_C1', GRID_FAR, 2)

  const sdf0 = texture3D(field0)
  const cache0 = texture3D(rad0)
  const sdf1 = texture3D(field1)
  const cache1 = texture3D(rad1)

  const eye = new Vector3()
  const forward = new Vector3()
  const centre0 = uniform(new Vector3())
  const centre1 = uniform(new Vector3())
  const sun = uniform(new Vector3())
  const key = uniform(new Vector3())
  const gain = uniform(1)
  const ready = uniform(0)

  const bakeFn0 = makeBakeBoxesKernel(CELL_NEAR, GRID_NEAR)
  const bakeFn1 = makeBakeBoxesKernel(CELL_FAR, GRID_FAR)
  const hasKeyShare = Boolean(pass.getMRT()?.has('keyRG'))
  const injectFn0 = makeInjectKernel(CELL_NEAR, GRID_NEAR, reversedDepth, hasKeyShare)
  const injectFn1 = makeInjectKernel(CELL_FAR, GRID_FAR, reversedDepth, hasKeyShare)
  const prefilterFn1 = makePrefilterKernel(CELL_FAR, GRID_FAR)
  const airFn1 = makeAirLightKernel(CELL_FAR, GRID_FAR)

  const bake0 = kernel('Ultra_BakeSDF_C0', GRID_NEAR, 1, 'bake', () => {
    textureStore(
      field0,
      globalId,
      bakeFn0({ id: globalId, boxes: boxesNear.node, count: boxesNear.count }),
    ).toWriteOnly()
  })
  const bake1 = kernel('Ultra_BakeSDF_C1', GRID_FAR, 1, 'bake', () => {
    textureStore(
      field1,
      globalId,
      bakeFn1({ id: globalId, boxes: boxesFar.node, count: boxesFar.count }),
    ).toWriteOnly()
  })

  // Bind beauty attachments directly (never re-invoke PassNode from compute).
  const sharedView = {
    key,
    sun,
    gain,
    view: uniform(camera.matrixWorldInverse),
    projection: uniform(camera.projectionMatrix),
    inverse: uniform(camera.projectionMatrixInverse),
    world: uniform(camera.matrixWorld),
    depth: texture(pass.getTexture('depth')),
    beauty: texture(pass.getTexture('output')),
    normal: texture(pass.getTexture('normal')),
    reflection: texture(pass.getTexture('reflection')),
    detail: texture(pass.getTexture('surface')),
    keyRG: texture(pass.getTexture(hasKeyShare ? 'keyRG' : 'surface')),
  }

  const inject0 = kernel('Ultra_InjectRadiance_C0', GRID_NEAR, 1, 'inject', () => {
    textureStore(
      rad0,
      globalId,
      injectFn0({
        ...sharedView,
        id: globalId,
        field: sdf0,
        linear: sdf0,
        lamps: lampsNear.node,
        count: lampsNear.count,
        centre: centre0,
      }),
    ).toWriteOnly()
  })
  const inject1 = kernel('Ultra_InjectRadiance_C1', GRID_FAR, 1, 'inject', () => {
    textureStore(
      rad1,
      globalId,
      injectFn1({
        ...sharedView,
        id: globalId,
        field: sdf1,
        linear: sdf1,
        lamps: lampsFar.node,
        count: lampsFar.count,
        centre: centre1,
      }),
    ).toWriteOnly()
  })

  const prefilter1 = kernel('Ultra_PrefilterAir_C1', GRID_FAR, 2, 'prefilter', () => {
    textureStore(
      wide1,
      globalId,
      prefilterFn1({ id: globalId, cache: cache1, linear: cache1, field: sdf1 }),
    ).toWriteOnly()
    textureStore(
      air1,
      globalId,
      airFn1({
        id: globalId,
        field: sdf1,
        linear: sdf1,
        lamps: lampsFar.node,
        count: lampsFar.count,
        gain,
        sun,
      }),
    ).toWriteOnly()
  })

  const producer = new AsyncSdfProducer({
    createWorker: options.createWorker,
    allowTestFallback: options.allowTestFallback,
    onSnapshot: () => {
      options.onSnapshotReady?.()
    },
  })

  const topology = options.staticPresentation
    ? createPresentationTopology(pass.scene, options.onSnapshotReady)
    : null
  let project: string | null | undefined
  let hydration: object | null | undefined
  let requested = -1
  let revision = 0
  let lampRevision = 0
  let snapshotGeometry = -1
  const lastView = new Matrix4()
  const lastLens = new Matrix4()
  let doors = useInteractive.getState().doors
  let clip = ''
  let appliedSnapshot: SdfSceneSnapshot | null = null
  let snapped0: Vector3 | undefined
  let snapped1: Vector3 | undefined
  let lighting = -1
  let skyVersion = -1
  let lastSunState = -1
  let frameTick = 0
  let lastNearPack: SdfPackResult = EMPTY_PACK
  let lastFarPack: SdfPackResult = EMPTY_PACK
  let lastPackMs = 0
  let disposed = false

  const injectBatch = [inject0, inject1]
  const allKernels = [bake0, bake1, inject0, inject1, prefilter1]

  ready.updateBeforeType = NodeUpdateType.FRAME
  ready.updateBefore = (frame) => {
    if (disposed || !frame.renderer) return
    frame.updateBeforeNode(pass)

    const viewer = useViewer.getState()
    const { hydrationId, nodes } = useScene.getState()
    if (topology && (project !== viewer.projectId || hydration !== hydrationId)) {
      project = viewer.projectId
      hydration = hydrationId
      producer.invalidateProject()
      if (appliedSnapshot) revision++
      appliedSnapshot = null
      liveSdfStats = null
    }
    // Two different hydrations can have the same geometry revision. Use the generation
    // as worker identity so a late reply from the old document cannot win. It is null until the
    // scene settles, and lamps that fade from room to room can hold that off for a whole walk.
    // The last snapshot of the document lights it in the meantime.
    const wanted = topology ? topology() : viewer.geometryRevision
    if (
      wanted !== null &&
      producer.getSnapshot()?.revision !== wanted &&
      (requested !== wanted || !producer.isBuilding())
    ) {
      requested = wanted
      snapshotGeometry = viewer.geometryRevision
      producer.request(wanted, nodes, pass.scene)
    }

    const snapshot = producer.getSnapshot()
    if (!snapshot) {
      // First async snapshot still building; stay cleanly inactive without blocking the main thread.
      ready.value = 0
      return
    }

    const interaction = useInteractive.getState()
    const nextClip = sectionActive(viewer) ? sectionSignature(viewer) : ''
    const lens = velocity.projectionMatrix ?? camera.projectionMatrix
    // The portals follow a door once, when it lands.
    const shownDoors = openingsSwinging(interaction) ? doors : interaction.doors
    const visibilityChanged =
      doors !== shownDoors || clip !== nextClip || projectionChanged(lastLens, lens)
    const snapshotChanged = snapshot !== appliedSnapshot
    const lightingChanged = lighting !== daylightRooms.lightingRevision
    const sunState = source.sunIntensity < 0.05 ? 0 : 1
    const skyChanged = skyVersion !== daylightRooms.skyVersion || sunState !== lastSunState
    // `lampView` eases with the exposure and has no revision of its own.
    const lampGain = daylightRooms.lampGain.value * daylightRooms.lampView.value
    const lampsChanged =
      Math.abs(lampGain - gain.value) > LAMP_GAIN_STEP * Math.max(lampGain, gain.value)
    const changed = lightingChanged || skyChanged || visibilityChanged || lampsChanged
    const moved = !lastView.equals(camera.matrixWorld)
    if (topology && !snapshotChanged && !changed && !moved) return
    lastView.copy(camera.matrixWorld)

    eye.setFromMatrixPosition(camera.matrixWorld)
    camera.getWorldDirection(forward)
    const insideRoom = daylightRooms.isEnclosedAt(eye).inside
    const next0 = clipCenter(eye, snapped0, forward)
    const next1 = clipCenterFar(eye, snapped1, forward, insideRoom)
    const rebake0 = snapshotChanged || next0 !== snapped0
    const rebake1 = snapshotChanged || next1 !== snapped1
    const refresh = rebake0 || rebake1 || changed
    if (topology && !refresh) return

    const tPack0 = performance.now()
    if (rebake0) {
      centre0.value.copy(next0)
      lastNearPack = packBoxesNear(snapshot.spatialIndex, next0, boxesNear.values)
      boxesNear.count.value = lastNearPack.count
      boxesNear.map.needsUpdate = true
    }
    if (rebake1) {
      centre1.value.copy(next1)
      lastFarPack = packBoxesFar(snapshot.spatialIndex, next1, boxesFar.values)
      boxesFar.count.value = lastFarPack.count
      boxesFar.map.needsUpdate = true
    }

    if (rebake0 || lightingChanged) {
      lampsNear.count.value = packLamps(daylightRooms, next0, lampsNear.values)
      lampsNear.map.needsUpdate = true
    }
    if (rebake1 || lightingChanged) {
      lampsFar.count.value = packLamps(daylightRooms, next1, lampsFar.values)
      lampsFar.map.needsUpdate = true
    }

    if (rebake1 || changed) {
      portals.count.value = packPortals(daylightRooms, next1, portals.values)
      portals.map.needsUpdate = true
    }
    if (refresh) {
      lastPackMs = performance.now() - tPack0
    }

    gain.value = lampGain
    sun.value.copy(source.sunDirection).normalize()
    key.value
      .set(source.sunColor.r, source.sunColor.g, source.sunColor.b)
      .multiplyScalar(source.sunIntensity)

    // Dispatch separate compute pass groups so `gpu-compute-timing.ts` attributes
    // bake, inject, and prefilter accurately without RW aliasing.
    // Presentation skips both stages at rest. Dynamic callers stagger background updates.
    if (rebake0 || rebake1) {
      const bakeBatch = rebake0 && rebake1 ? [bake0, bake1] : rebake0 ? [bake0] : [bake1]
      frame.renderer.compute(bakeBatch)
    }
    if (refresh) {
      frame.renderer.compute(injectBatch)
      frame.renderer.compute(prefilter1)
      // An easing gain refreshes many frames in a row, and a walk takes the cascades along every few
      // steps. The light is the same: resetting the history on each would flicker.
      const recentred = (rebake0 || rebake1) && !moved
      if (snapshotChanged || recentred || lightingChanged || skyChanged || visibilityChanged)
        revision++
      else lampRevision++
      frameTick = 1
    } else if ((frameTick++ & 1) === 0) {
      frame.renderer.compute(injectBatch)
    } else {
      frame.renderer.compute(prefilter1)
    }

    ready.value = 1
    appliedSnapshot = snapshot
    snapped0 = next0
    snapped1 = next1
    lighting = daylightRooms.lightingRevision
    skyVersion = daylightRooms.skyVersion
    lastSunState = sunState
    doors = shownDoors
    clip = nextClip
    lastLens.copy(lens)

    liveSdfStats = {
      geometryRevision: topology ? snapshotGeometry : snapshot.revision,
      snapshotReady: true,
      pendingBuild: producer.isBuilding(),
      rawStripCount: snapshot.rawStripCount,
      totalBoxes: snapshot.boxes.length,
      near: lastNearPack,
      far: lastFarPack,
      lampCount: lampsFar.count.value,
      portalCount: portals.count.value,
      lastExtractMs: Number(snapshot.extractMs.toFixed(3)),
      lastPackMs: Number(lastPackMs.toFixed(3)),
    }
  }

  const textures = [
    field0,
    rad0,
    field1,
    rad1,
    wide1,
    air1,
    boxesNear.map,
    boxesFar.map,
    lampsNear.map,
    lampsFar.map,
    portals.map,
  ]

  return {
    ready,
    /** The radiance is new: discard any history. */
    get revision() {
      return revision
    },
    /** The lamps' gain eased or the cascades came along: follow it from the history. */
    get lampRevision() {
      return lampRevision
    },
    centre0,
    centre1,
    sun,
    key,
    cache0,
    cache1,
    wide1: texture3D(wide1),
    air1: texture3D(air1),
    portals: portals.node,
    portalCount: portals.count,
    textures,
    kernels: allKernels,
    producer,
    setLight(light: KeyLight) {
      source = light
    },
    dispose() {
      if (disposed) return
      disposed = true
      producer.dispose()
      appliedSnapshot = null
      liveSdfStats = null
      for (const node of allKernels) node.dispose()
      for (const tex of textures) tex.dispose()
      ready.dispose()
    },
  }
}
