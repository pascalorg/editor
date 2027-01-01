import { DefaultLoadingManager } from 'three'
import {
  areViewerFramesHeld,
  createFrameDemand,
  FRAME_SETTLE_MS,
  type FrameDemand,
  noteFrameMode,
  noteFrameRest,
  noteFrameWake,
  PENDING_WORK_STALL_MS,
  subscribeViewerFrameRequests,
} from '../lib/frame-demand'
import { offerViewerKey } from '../lib/walkthrough-keys'
import { createEngineFrameClock, type EngineFrameClock } from './frame-clock'
import { RestLoop, type RestWork } from './rest-loop'
import type { EngineFrameDemandState, EngineRenderMode, EngineWakeSource } from './types'

export const DEFAULT_MAX_FPS = 50
export const DEFAULT_REST_POLL_MS = 250

const POINTER_WAKE_EVENTS = ['pointerdown', 'pointermove', 'pointerup', 'wheel'] as const

type CameraControlsLike = {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
  _needsUpdate?: boolean
}

function isCameraControls(value: unknown): value is CameraControlsLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_needsUpdate' in value &&
    typeof (value as CameraControlsLike).addEventListener === 'function'
  )
}

/**
 * Wakes the engine for every move of a camera-controls instance: intercepts `_needsUpdate`
 * writes (for instant/code-driven moves that emit no event before `update()`)
 * and holds engine frames across smooth transitions without mutating global holds.
 */
export function watchEngineCameraControls(
  controls: unknown,
  wake: (reason: string) => void,
  holdFrames: (reason: string) => () => void,
): (() => void) | null {
  if (!isCameraControls(controls)) return null
  const own = Object.getOwnPropertyDescriptor(controls, '_needsUpdate')
  if (own && !('value' in own)) return null

  let needsUpdate = controls._needsUpdate === true
  Object.defineProperty(controls, '_needsUpdate', {
    configurable: true,
    enumerable: true,
    get: () => needsUpdate,
    set: (value: boolean) => {
      needsUpdate = value
      if (value) wake('camera')
    },
  })

  let release: (() => void) | null = null
  const hold = () => {
    release ??= holdFrames('camera')
  }
  const settle = () => {
    release?.()
    release = null
  }
  const events = { transitionstart: hold, wake: hold, rest: settle, sleep: settle }
  for (const [type, listener] of Object.entries(events)) controls.addEventListener(type, listener)
  if (needsUpdate) wake('camera')

  return () => {
    for (const [type, listener] of Object.entries(events))
      controls.removeEventListener(type, listener)
    settle()
    Object.defineProperty(controls, '_needsUpdate', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: needsUpdate,
    })
  }
}

// Shared refcounted fan-out on Three's DefaultLoadingManager so multiple engines
// can start and dispose in any order without clobbering each other's hooks.
const loadingManagerListeners = new Set<() => void>()
let savedOnLoad: (() => void) | undefined
let savedOnProgress: ((url: string, loaded: number, total: number) => void) | undefined

function subscribeDefaultLoadingManager(listener: () => void): () => void {
  if (loadingManagerListeners.size === 0) {
    savedOnLoad = DefaultLoadingManager.onLoad
    savedOnProgress = DefaultLoadingManager.onProgress
    DefaultLoadingManager.onLoad = () => {
      savedOnLoad?.()
      for (const fn of loadingManagerListeners) fn()
    }
    DefaultLoadingManager.onProgress = (url, loaded, total) => {
      savedOnProgress?.(url, loaded, total)
      for (const fn of loadingManagerListeners) fn()
    }
  }
  loadingManagerListeners.add(listener)
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    loadingManagerListeners.delete(listener)
    if (loadingManagerListeners.size === 0) {
      DefaultLoadingManager.onLoad = savedOnLoad as () => void
      DefaultLoadingManager.onProgress = savedOnProgress as (
        url: string,
        loaded: number,
        total: number,
      ) => void
      savedOnLoad = undefined
      savedOnProgress = undefined
    }
  }
}

export function isDrawDisabledByQuery(search?: string): boolean {
  const raw = search ?? (typeof window !== 'undefined' ? (window.location?.search ?? '') : '')
  if (!raw) return false
  const flags = new URLSearchParams(raw).get('disable') ?? ''
  for (const part of flags.split(',')) {
    if (part.trim() === 'draw') return true
  }
  return false
}

export function normalizeMaxFps(fps: number | undefined): number {
  return typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_MAX_FPS
}

export type FrameSchedulerOptions = {
  mode: EngineRenderMode
  maxFps: number
  disableDraw: boolean
  paused: boolean
  externalLoop: boolean
  settleMs?: number
  stallMs?: number
  restPollMs?: number
  pendingWork?: () => number
  wakeSources?: readonly EngineWakeSource[]
  bridgeGlobalDemand: boolean
  publishGlobalDiagnostics: boolean
  inputTarget: EventTarget | null
  now: () => number
  onBreakFrameRun?: () => void
  onTick: (dt: number, engineTimeSeconds: number, wallTimeMs: number) => void
}

/**
 * Owns frame pacing, on-demand rest/wake scheduling, nested holds, stalled-work
 * cutoff, `?disable=draw` timer stepping, and wake source subscriptions for one
 * `ViewerEngine` instance.
 */
export class FrameScheduler {
  private readonly clock: EngineFrameClock = createEngineFrameClock(0)
  private readonly now: () => number
  private readonly settleMs: number
  private readonly stallMs: number
  private readonly restPollMs: number
  private readonly pendingWork: () => number
  private readonly wakeSources: readonly EngineWakeSource[]
  private readonly bridgeGlobalDemand: boolean
  private readonly publishGlobalDiagnostics: boolean
  private readonly inputTarget: EventTarget | null
  private readonly onBreakFrameRun?: () => void
  private readonly onTick: (dt: number, engineTimeSeconds: number, wallTimeMs: number) => void
  private readonly disableDraw: boolean

  private mode: EngineRenderMode
  private maxFps: number
  private intervalMs: number
  private paused: boolean
  private externalLoop: boolean
  private started = false
  private disposed = false

  private demand: FrameDemand | null = null
  private interaction = false
  private holds = 0
  private rafId: number | null = null
  private intervalId: ReturnType<typeof setInterval> | null = null
  private restPollId: ReturnType<typeof setInterval> | null = null

  private resting = false
  private readonly restLoop: RestLoop
  private resumeFromRest = false
  /** When the frame drawn last began, until the next tick reads it. */
  private drawnAt: number | null = null
  private restCount = 0
  private readonly wakeCounts: Record<string, number> = {}
  private lastStepWallMs: number | null = null

  private stopWatchers: Array<() => void> = []
  private readonly controlsCleanups = new Set<() => void>()

  constructor(options: FrameSchedulerOptions) {
    this.mode = options.mode
    this.maxFps = normalizeMaxFps(options.maxFps)
    this.intervalMs = 1000 / this.maxFps
    this.disableDraw = options.disableDraw
    this.paused = options.paused
    this.externalLoop = options.externalLoop
    this.settleMs = options.settleMs ?? FRAME_SETTLE_MS
    this.stallMs = options.stallMs ?? PENDING_WORK_STALL_MS
    this.restPollMs = options.restPollMs ?? DEFAULT_REST_POLL_MS
    this.pendingWork = options.pendingWork ?? (() => 0)
    this.wakeSources = options.wakeSources ?? []
    this.bridgeGlobalDemand = options.bridgeGlobalDemand
    this.publishGlobalDiagnostics = options.publishGlobalDiagnostics
    this.inputTarget = options.inputTarget
    this.now = options.now
    this.onBreakFrameRun = options.onBreakFrameRun
    this.onTick = options.onTick
    this.restLoop = new RestLoop(this.now)
  }

  /** Steps `work` while the on-demand loop rests, until it wants no more. */
  onRest(work: RestWork): () => void {
    return this.restLoop.add(work)
  }

  get currentTime(): number {
    return this.clock.currentTime
  }

  get effectiveMaxFps(): number {
    return this.maxFps
  }

  get isDisableDraw(): boolean {
    return this.disableDraw
  }

  get isResting(): boolean {
    return this.resting
  }

  get isScheduled(): boolean {
    return this.rafId !== null || this.intervalId !== null
  }

  getDemandState(): EngineFrameDemandState {
    const reportedMode =
      !this.started || this.disposed || this.paused || this.externalLoop
        ? null
        : this.demand
          ? 'on-demand'
          : 'continuous'
    return {
      mode: reportedMode,
      resting: this.resting,
      rests: this.restCount,
      wakes: { ...this.wakeCounts },
    }
  }

  start(): void {
    if (this.disposed || this.started) return
    this.started = true
    this.syncLoopState()
  }

  setMode(mode: EngineRenderMode): void {
    if (this.mode === mode) return
    this.mode = mode
    if (this.started && !this.disposed) {
      this.syncLoopState()
    }
  }

  setMaxFps(fps: number): void {
    this.maxFps = normalizeMaxFps(fps)
    this.intervalMs = 1000 / this.maxFps
    // Note: unlike FrameLimiter's React effect, resize and FPS changes do not
    // reset the frame clock's wall-time baseline here; see engine/README.md.
    if (this.started && !this.disposed && this.disableDraw && this.intervalId !== null) {
      this.stopTimers()
      this.startDrawDisabledTimer()
    }
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    if (this.started && !this.disposed) {
      this.syncLoopState()
    }
  }

  setExternalLoop(external: boolean): void {
    if (this.externalLoop === external) return
    this.externalLoop = external
    if (this.started && !this.disposed) {
      this.syncLoopState()
    }
  }

  attachCameraControls(controls: unknown): () => void {
    if (this.disposed) return () => {}
    const stop = watchEngineCameraControls(
      controls,
      (reason) => this.requestFrame(reason),
      (reason) => this.holdFrames(reason),
    )
    if (!stop) return () => {}
    let released = false
    const cleanup = () => {
      if (released) return
      released = true
      this.controlsCleanups.delete(cleanup)
      stop()
    }
    this.controlsCleanups.add(cleanup)
    return cleanup
  }

  /** Consume input once, independently of demand. Loading and background holds are not motion. */
  consumeInteraction(): boolean {
    const active = this.interaction
    this.interaction = false
    return active
  }

  requestFrame(reason = 'request'): void {
    if (this.disposed) return
    if (reason === 'pointer' || reason === 'key' || reason === 'interactive')
      this.interaction = true
    if (!this.demand) return
    this.demand.request(this.now())
    if (!this.canSchedule() || this.rafId !== null) return
    this.wakeCounts[reason] = (this.wakeCounts[reason] ?? 0) + 1
    this.setResting(false)
    if (this.publishGlobalDiagnostics) noteFrameWake(reason)
    this.onBreakFrameRun?.()
    this.scheduleRaf()
  }

  holdFrames(reason = 'hold'): () => void {
    if (this.disposed) return () => {}
    this.holds += 1
    this.requestFrame(reason)
    let released = false
    return () => {
      if (released) return
      released = true
      this.holds = Math.max(0, this.holds - 1)
      if (!this.disposed) this.requestFrame(reason)
    }
  }

  /**
   * Synchronously advances exactly one frame, independent of rAF/idle state.
   * When `nowMs` is supplied, the first call establishes the baseline (dt = 0)
   * and subsequent calls advance by `(nowMs - previousNowMs) / 1000`.
   * When omitted, advances by one `1 / maxFps` interval.
   */
  step(nowMs?: number): void {
    if (this.disposed) return
    let dt: number
    let wallMs: number
    if (typeof nowMs === 'number' && Number.isFinite(nowMs)) {
      if (this.lastStepWallMs === null) {
        dt = 0
      } else {
        dt = Math.max(0, (nowMs - this.lastStepWallMs) / 1000)
      }
      this.lastStepWallMs = nowMs
      wallMs = nowMs
    } else {
      dt = this.intervalMs / 1000
      if (this.lastStepWallMs !== null) this.lastStepWallMs += this.intervalMs
      wallMs = this.now()
    }
    const nextTime = this.clock.step(dt)
    this.onTick(dt, nextTime, wallMs)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopAllScheduling()
    for (const cleanup of [...this.controlsCleanups]) cleanup()
    this.controlsCleanups.clear()
    this.holds = 0
    this.demand = null
  }

  private canSchedule(): boolean {
    return this.started && !this.disposed && !this.paused && !this.externalLoop
  }

  private isHeld(): boolean {
    return this.holds > 0 || (this.bridgeGlobalDemand && areViewerFramesHeld())
  }

  private setResting(next: boolean): void {
    if (next && !this.resting) this.restCount += 1
    this.resting = next
    if (next) this.restLoop.start()
    else this.restLoop.stop()
    if (this.publishGlobalDiagnostics) noteFrameRest(next)
  }

  private syncLoopState(): void {
    this.stopAllScheduling()
    if (!this.canSchedule()) return

    this.clock.resetBaseline()
    this.onBreakFrameRun?.()
    const useOnDemand = this.mode === 'on-demand' && !this.disableDraw
    this.demand = useOnDemand ? createFrameDemand(this.settleMs, this.stallMs) : null
    if (this.publishGlobalDiagnostics) noteFrameMode(useOnDemand ? 'on-demand' : 'continuous')

    if (this.disableDraw) {
      // `?disable=draw`: Chromium throttles rAF to 1 Hz on headless no-damage
      // pages, so step on a plain timer instead. Note: ViewerEngine skips
      // drawing completely rather than submitting an empty-scene clear; verify
      // headless bake parity when hosting the island (see engine/README.md).
      this.startDrawDisabledTimer()
      return
    }

    this.installResumeListeners()
    this.installInputWatchers()
    if (useOnDemand) {
      this.installDemandWatchers()
      // Match FrameLimiter: start with an initial settle window (`start`) and
      // honour any holds placed before start().
      this.demand!.request(this.now())
      this.setResting(false)
      this.scheduleRaf()
    } else {
      this.setResting(false)
      this.scheduleRaf()
    }
  }

  private startDrawDisabledTimer(): void {
    this.intervalId = setInterval(() => {
      if (this.disposed) return
      const dt = this.intervalMs / 1000
      const nextTime = this.clock.step(dt)
      this.onTick(dt, nextTime, this.now())
    }, this.intervalMs)
  }

  private scheduleRaf(): void {
    if (this.rafId !== null || typeof requestAnimationFrame !== 'function') return
    this.rafId = requestAnimationFrame(this.handleRaf)
  }

  private readonly handleRaf = (wallTimeMs: DOMHighResTimeStamp): void => {
    this.rafId = null
    if (!this.canSchedule()) return

    if (this.demand) {
      const now = this.now()
      if (this.drawnAt !== null) this.demand.frameTook(now - this.drawnAt)
      this.drawnAt = null
      if (!this.demand.wanted(now, this.pendingWork(), this.isHeld())) {
        this.resumeFromRest = true
        this.setResting(true)
        return
      }
    }

    this.scheduleRaf()

    const previousTime = this.clock.currentTime
    const frameTime = this.resumeFromRest
      ? this.clock.resume(wallTimeMs, this.intervalMs)
      : this.clock.sample(wallTimeMs, this.intervalMs)
    this.resumeFromRest = false
    if (frameTime === null) return

    const dt = Math.max(0, frameTime - previousTime)
    this.drawnAt = this.now()
    this.onTick(dt, frameTime, wallTimeMs)
  }

  private kick(): void {
    if (!this.canSchedule()) return
    const dt = 1 / 1000
    const nextTime = this.clock.step(dt)
    this.onTick(dt, nextTime, this.now())
  }

  private installResumeListeners(): void {
    const onResume = () => {
      if (this.demand) this.requestFrame('visible')
      else this.kick()
    }
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      onResume()
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
      this.stopWatchers.push(() =>
        document.removeEventListener('visibilitychange', onVisibilityChange),
      )
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onResume)
      window.addEventListener('pageshow', onResume)
      this.stopWatchers.push(() => {
        window.removeEventListener('focus', onResume)
        window.removeEventListener('pageshow', onResume)
      })
    }
  }

  private installInputWatchers(): void {
    const onPointer = () => this.requestFrame('pointer')
    if (this.inputTarget && typeof this.inputTarget.addEventListener === 'function') {
      for (const type of POINTER_WAKE_EVENTS) {
        this.inputTarget.addEventListener(type, onPointer, { passive: true })
      }
      this.stopWatchers.push(() => {
        for (const type of POINTER_WAKE_EVENTS) {
          this.inputTarget?.removeEventListener(type, onPointer)
        }
      })
    }

    const onKey = () => this.requestFrame('key')
    const onKeyDown = (event: KeyboardEvent) => {
      onKey()
      offerViewerKey(event)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      // First of the page: a key that the viewer takes is no shortcut of its host.
      window.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('keyup', onKey)
      this.stopWatchers.push(() => {
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('keyup', onKey)
      })
    }
  }

  private installDemandWatchers(): void {
    if (this.bridgeGlobalDemand) {
      this.stopWatchers.push(subscribeViewerFrameRequests((reason) => this.requestFrame(reason)))
    }

    for (const source of this.wakeSources) {
      this.stopWatchers.push(source.subscribe(() => this.requestFrame(source.reason)))
    }

    this.stopWatchers.push(subscribeDefaultLoadingManager(() => this.requestFrame('asset')))

    let lastWork = this.pendingWork()
    this.restPollId = setInterval(() => {
      if (this.disposed) return
      const work = this.pendingWork()
      if (work === lastWork) return
      lastWork = work
      this.requestFrame('builds')
    }, this.restPollMs)
  }

  private stopTimers(): void {
    if (this.rafId !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    if (this.intervalId !== null) {
      clearInterval(this.intervalId)
      this.intervalId = null
    }
    if (this.restPollId !== null) {
      clearInterval(this.restPollId)
      this.restPollId = null
    }
  }

  private stopAllScheduling(): void {
    this.stopTimers()
    for (const stop of this.stopWatchers) stop()
    this.stopWatchers = []
    this.drawnAt = null
    this.resumeFromRest = false
    this.setResting(false)
    if (this.publishGlobalDiagnostics) noteFrameMode(null)
  }
}
