import { type ItemNode, useScene } from '@pascal-app/core'
import {
  boundsInView,
  getLodCaptureView,
  type LodCaptureView,
  lod0Locked,
  projectedLevel,
  registerVisualOwner,
  tierPoseChanged,
  useViewer,
  type VisualLevel,
  visualBudgetForCamera,
} from '@pascal-app/viewer'
import { type RootState, useStore } from '@react-three/fiber'
import { type RefObject, useLayoutEffect } from 'react'
import { type Box3, type Group, Matrix4 } from 'three'

export type TierProjection = { foreground: boolean; distanceSq: number; pixels: number }

export type TierEngineLike = {
  frameBudget?: {
    pendingTiers: number
    coldFrame?: boolean
    tryAdmitInitialTier?: () => boolean
  } | null
} | null

export interface TierModelRegistration {
  group: RefObject<Group>
  bounds: Box3
  urls: readonly [string, string | null, string | null]
  lods: NonNullable<ItemNode['source']>['manifest']['lods']
  failedSidecars: Set<string>
  base: string
  projection: TierProjection
  isActive: () => boolean
  getDisplayed: () => string | null | undefined
  getRequestedSrc: () => string | null | undefined
  getTier: () => VisualLevel
  setTier: (level: VisualLevel) => void
  getEngine: () => TierEngineLike
  triggerChange: (src: string | null) => Promise<void> | void
}

type ManagedEntry = TierModelRegistration & {
  needsMatrixUpdate: boolean
}

type R3FStore = ReturnType<typeof useStore>

const MOVING_SLICE_LIMIT = 64

type StoreScheduler = {
  entries: Set<ManagedEntry>
  pending: Set<ManagedEntry>
  cursor: IterableIterator<ManagedEntry> | null
  rescanQueued: boolean
  refCount: number
  unsubscribe: (() => void) | null
  unregisterVisualOwner: (() => void) | null
  callbackRef: { current: (state: RootState, delta: number) => void }
  lastCameraMatrix: Matrix4
  lastProjMatrix: Matrix4
  lastScanMatrix: Matrix4
  lastHeight: number
  lastLod0Locked: boolean
  lastCaptureView: LodCaptureView | null
  lastGeometryRevision: number
  lastDirtySize: number
  step: (state: RootState) => void
}

const schedulers = new WeakMap<R3FStore, StoreScheduler>()

function evaluateEntry(
  entry: ManagedEntry,
  state: RootState,
  locked: boolean,
  pendingSet: Set<ManagedEntry>,
  bypassBudget = false,
): Promise<void> | undefined {
  const group = entry.group.current
  if (!group || !entry.isActive()) {
    pendingSet.delete(entry)
    return undefined
  }
  const { camera, size, gl, clock, invalidate } = state
  entry.needsMatrixUpdate = false
  group.updateWorldMatrix(true, false)

  const level = locked
    ? 0
    : projectedLevel(
        entry.bounds,
        group.matrixWorld,
        camera,
        size.height,
        entry.getTier(),
        entry.lods,
        entry.projection,
      )
  const desired = entry.urls[level]
  const src = desired && entry.failedSidecars.has(desired) ? entry.base : desired
  const displayed = entry.getDisplayed()
  const requested = entry.getRequestedSrc()
  if (displayed === src && requested === src) {
    entry.setTier(level)
    pendingSet.delete(entry)
    return undefined
  }

  const budget = entry.getEngine()?.frameBudget
  const initial = !locked && budget && useScene.getState().hydrationToken
  if (initial && displayed !== src) budget.pendingTiers++

  if (
    !bypassBudget &&
    !locked &&
    requested !== src &&
    displayed !== src &&
    (src !== null || displayed != null) &&
    !visualBudgetForCamera(gl, clock.elapsedTime, camera).tryAdmit(
      1,
      !displayed && src && (level < 2 || boundsInView(entry.bounds, group.matrixWorld, camera))
        ? 'missing'
        : level < entry.getTier()
          ? 'upgrade'
          : 'downgrade',
      entry.projection.foreground,
    ) &&
    !(initial && budget.coldFrame && budget.tryAdmitInitialTier?.())
  ) {
    pendingSet.add(entry)
    invalidate()
    return undefined
  }

  entry.setTier(level)
  if (requested === src && displayed !== src) {
    // Load is already in flight; keep in pending until commit settles or fails.
    pendingSet.add(entry)
    return undefined
  }
  pendingSet.add(entry)
  const done = entry.triggerChange(src)
  return done ?? undefined
}

function getOrCreateScheduler(store: R3FStore): StoreScheduler {
  let scheduler = schedulers.get(store)
  if (scheduler) return scheduler

  const callbackRef = { current: (_state: RootState, _delta: number) => {} }
  const created: StoreScheduler = {
    entries: new Set(),
    pending: new Set(),
    cursor: null,
    rescanQueued: false,
    refCount: 0,
    unsubscribe: null,
    unregisterVisualOwner: null,
    callbackRef,
    lastCameraMatrix: new Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    lastProjMatrix: new Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    lastScanMatrix: new Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
    lastHeight: -1,
    lastLod0Locked: false,
    lastCaptureView: null,
    lastGeometryRevision: -1,
    lastDirtySize: -1,
    step(state) {
      if (created.entries.size === 0) return

      const { camera, size, invalidate } = state
      const locked = lod0Locked()
      const captureView = getLodCaptureView()
      const geometryRevision = useViewer.getState().geometryRevision
      const dirtySize = useScene.getState().dirtyNodes.size
      const worldChanged = !created.lastCameraMatrix.equals(camera.matrixWorld)
      const projChanged = !created.lastProjMatrix.equals(camera.projectionMatrix)
      const cameraChanged = worldChanged || projChanged
      const viewportChanged = created.lastHeight !== size.height
      const lod0Changed = created.lastLod0Locked !== locked
      const captureViewChanged = created.lastCaptureView !== captureView
      const sceneChanged =
        created.lastGeometryRevision !== geometryRevision ||
        dirtySize > 0 ||
        created.lastDirtySize > 0

      created.lastCameraMatrix.copy(camera.matrixWorld)
      created.lastProjMatrix.copy(camera.projectionMatrix)
      created.lastHeight = size.height
      created.lastLod0Locked = locked
      created.lastCaptureView = captureView
      created.lastGeometryRevision = geometryRevision
      created.lastDirtySize = dirtySize

      if (locked || viewportChanged || lod0Changed || projChanged || captureViewChanged) {
        created.lastScanMatrix.copy(camera.matrixWorld)
        created.cursor = null
        created.rescanQueued = false
        for (const entry of created.entries) {
          evaluateEntry(entry, state, locked, created.pending)
        }
        return
      }

      const poseMoved = tierPoseChanged(created.lastScanMatrix, camera.matrixWorld)
      if (poseMoved || sceneChanged) {
        created.lastScanMatrix.copy(camera.matrixWorld)
        if (!created.cursor) created.cursor = created.entries.values()
        else created.rescanQueued = true
      } else if (
        !cameraChanged &&
        !created.cursor &&
        !created.lastScanMatrix.equals(camera.matrixWorld)
      ) {
        // Stationary landing frame after subtle camera motion below `poseMoved` threshold:
        // start one final clean scan so no entry stays behind on the resting pose.
        created.lastScanMatrix.copy(camera.matrixWorld)
        created.cursor = created.entries.values()
      }

      if (created.pending.size === 0 && !created.cursor) return

      if (created.pending.size > 0) {
        for (const entry of [...created.pending]) {
          evaluateEntry(entry, state, false, created.pending)
        }
      }

      if (created.cursor) {
        let budget = cameraChanged ? MOVING_SLICE_LIMIT : created.entries.size
        while (budget-- > 0) {
          const next = created.cursor.next()
          if (next.done) {
            if (created.rescanQueued) {
              created.rescanQueued = false
              created.cursor = created.entries.values()
              invalidate()
            } else {
              created.cursor = null
            }
            break
          }
          if (!created.pending.has(next.value)) {
            evaluateEntry(next.value, state, false, created.pending)
          }
        }
        if (created.cursor) invalidate()
      }
    },
  }
  callbackRef.current = (state) => created.step(state)
  scheduler = created
  schedulers.set(store, scheduler)
  return scheduler
}

/**
 * Registers a `<TierModel>` instance on a single store-wide frame subscription instead of
 * mounting one R3F `useFrame` listener per item.
 */
export function useScheduledTierModel(
  registration: TierModelRegistration,
  node: unknown,
  bounds: Box3,
  urls: readonly [string, string | null, string | null],
  baseFailed: boolean,
  present: string | null | undefined,
): { markPending: () => void } {
  const store = useStore()
  const scheduler = getOrCreateScheduler(store)
  const entry = registration as ManagedEntry

  useLayoutEffect(() => {
    if (entry.needsMatrixUpdate === undefined) entry.needsMatrixUpdate = true
    scheduler.entries.add(entry)
    scheduler.pending.add(entry)
    if (scheduler.refCount++ === 0) {
      const subscribe = store.getState().internal.subscribe
      scheduler.unsubscribe = subscribe(scheduler.callbackRef as never, 0, store)
      scheduler.unregisterVisualOwner = registerVisualOwner(
        () => Promise.resolve(),
        () => {
          scheduler.rescanQueued = true
          if (!scheduler.cursor) scheduler.cursor = scheduler.entries.values()
          store.getState().invalidate()
        },
        async () => {
          const state = store.getState()
          scheduler.lastCaptureView = getLodCaptureView()
          scheduler.cursor = null
          scheduler.rescanQueued = false
          const promises: Promise<void>[] = []
          for (const item of scheduler.entries) {
            const p = evaluateEntry(item, state, lod0Locked(), scheduler.pending, true)
            if (p) promises.push(p)
          }
          state.invalidate()
          if (promises.length > 0) await Promise.all(promises)
        },
      )
    }
    return () => {
      scheduler.entries.delete(entry)
      scheduler.pending.delete(entry)
      if (--scheduler.refCount === 0) {
        scheduler.unsubscribe?.()
        scheduler.unsubscribe = null
        scheduler.unregisterVisualOwner?.()
        scheduler.unregisterVisualOwner = null
        scheduler.cursor = null
        scheduler.rescanQueued = false
      }
    }
  }, [scheduler, store, entry])

  useLayoutEffect(() => {
    entry.needsMatrixUpdate = true
    scheduler.pending.add(entry)
  }, [scheduler, entry, node, bounds, urls, baseFailed, present])

  return {
    markPending: () => {
      entry.needsMatrixUpdate = true
      scheduler.pending.add(entry)
    },
  }
}
