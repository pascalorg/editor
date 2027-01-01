const SCALES = [1, 0.875, 0.78, 0.75]
const MIN_DPR = 1
const WARMUP_MS = 4000
const COOLDOWN_MS = 500
const IDLE_MS = 350
const SUSTAINED = 5
const GPU_TIMEOUT_MS = 750

export function rcasStrengthForScale(scale: number) {
  if (!(scale > 0 && scale < 0.999)) return 0
  // Ramp from zero to 0.25 at 85%, then add 0.085 for each further 10% reduction.
  return Math.min(0.42, (1 - scale) * (0.25 / 0.15), 0.25 + (0.85 - scale) * 0.85)
}

// Keep the idle counters serializable in their original three-field shape.
// Only active or GPU-limited readings need the additional diagnostic data.
class NativeResolution {
  readonly effectiveScale = 1
  readonly active = false

  constructor(readonly stepCount: number) {}

  get gpuBound() {
    return false
  }

  get rcasStrength() {
    return 0
  }
}

type IdleCounters = Pick<NativeResolution, 'active' | 'effectiveScale' | 'stepCount'> &
  Partial<Pick<NativeResolution, 'gpuBound' | 'rcasStrength'>>

// A single spike cannot sustain pressure. A short sample always vetoes a drop
// on the next frame, without discarding the entire run.
function pressure(previous: number, average: number, sample: number, limit: number) {
  if (average <= limit) return 0
  return sample > limit ? Math.min(SUSTAINED, previous + 1) : Math.max(0, previous - 1)
}

export function isDrsDisabled(
  search = typeof window === 'undefined' ? '' : window.location?.search,
) {
  const params = new URLSearchParams(search)
  return (
    ['0', 'off', 'false'].includes(params.get('drs') ?? '') ||
    params
      .get('disable')
      ?.split(',')
      .some((flag) => flag.trim() === 'drs') === true
  )
}

/** Only successful moving draws contribute. GPU timestamps arrive asynchronously and are
 * consumed once, never replicated at the CPU frame rate. A resize starts a fresh window. */
export class DynamicResolutionController {
  private requested = 1
  private displayDpr = 1
  private native: IdleCounters = Object.freeze(new NativeResolution(0))
  private step = 0
  private changes = 0
  private changedAt = -Infinity
  private movedAt = -Infinity
  private lastDraw = -Infinity
  private lastGpu = -Infinity
  private gpuBound = false
  private sampling = false
  private warmupUntil = WARMUP_MS
  private gpu = 10
  private slowGpu = 0
  private fastGpu = 0
  private epoch = 0

  get sampleEpoch() {
    return this.epoch
  }

  get sampleTime() {
    return this.lastDraw
  }

  get displayPixelRatio() {
    return this.displayDpr
  }

  get pixelRatio() {
    return this.ratioAt(this.step)
  }

  get active() {
    return this.step !== 0
  }

  get telemetry() {
    if (!this.active && !this.gpuBound) return this.native
    return {
      // Culling uses the scale relative to the requested DPR. The resolve sees
      // the capped display, so only the additional reduction needs sharpening.
      effectiveScale: this.active ? this.pixelRatio / this.requested : 1,
      active: this.active,
      stepCount: this.changes,
      gpuBound: this.gpuBound,
      displayDpr: this.displayDpr,
      rcasStrength: rcasStrengthForScale(this.pixelRatio / this.displayDpr),
    } as const
  }

  private ratioAt(step: number) {
    return Math.max(MIN_DPR, this.displayDpr * SCALES[step]!)
  }

  setDisplay(requested: number, maximum: number, now = performance.now()) {
    this.requested = Number.isFinite(requested) && requested > 0 ? requested : 1
    this.displayDpr = Math.max(MIN_DPR, Math.min(maximum, this.requested))
    this.warmupUntil = now + WARMUP_MS
    this.step = 0
    this.sampling = false
    this.movedAt = -Infinity
    this.resetSamples()
    return this.displayDpr
  }

  private resetSamples(keepGpuSignal = false) {
    if (!keepGpuSignal) {
      this.lastGpu = -Infinity
      this.gpuBound = false
    }
    this.gpu = 10
    this.slowGpu = this.fastGpu = 0
    this.lastDraw = -Infinity
    this.epoch++
  }

  private change(step: number, now: number) {
    if (this.step === step) return
    this.step = step
    this.changes++
    this.native = Object.freeze(new NativeResolution(this.changes))
    this.changedAt = now
    this.resetSamples(this.sampling)
  }

  /** Called before the work budget and render targets read this frame's DPR. */
  beginFrame(now: number, moving: boolean, bypass = false) {
    if (bypass || now < this.warmupUntil) {
      this.sampling = false
      this.movedAt = -Infinity
      this.resetSamples()
      this.change(0, now)
      return this.pixelRatio
    }
    this.sampling = moving
    if (moving) {
      if (now - this.movedAt >= IDLE_MS) this.resetSamples()
      this.movedAt = now
    }
    const timed = now - this.lastGpu < GPU_TIMEOUT_MS
    if (!timed && this.lastGpu !== -Infinity) {
      this.resetSamples()
    }
    if (now - this.changedAt < COOLDOWN_MS) return this.pixelRatio
    if (!moving) {
      // Return in a single resize, without stepping through all intermediate targets.
      if (now - this.movedAt >= IDLE_MS) this.change(0, now)
      return this.pixelRatio
    }
    if (!timed) return this.pixelRatio
    const direction = this.slowGpu >= SUSTAINED ? 1 : this.fastGpu >= SUSTAINED ? -1 : 0
    if (direction) {
      // Several rungs can collapse to the same physical floor.
      for (let next = this.step + direction; next >= 0 && next < SCALES.length; next += direction) {
        if (this.ratioAt(next) === this.pixelRatio) continue
        this.change(next, now)
        break
      }
    }
    return this.pixelRatio
  }

  recordDraw(now: number) {
    // Timestamp readback is asynchronous. Age the sample from submission, never
    // from promise completion or the latest CPU frame interval.
    this.lastDraw = this.sampling ? now : -Infinity
  }

  recordGpu(ms: number, epoch = this.epoch, drawnAt = this.lastDraw) {
    if (
      epoch !== this.epoch ||
      !this.sampling ||
      this.movedAt - drawnAt >= GPU_TIMEOUT_MS ||
      !Number.isFinite(ms) ||
      ms <= 0
    )
      return
    this.lastGpu = drawnAt
    this.gpu += 0.2 * (Math.min(ms, 25) - this.gpu)
    // Reserve more time for presentation on high fill-rate displays.
    const budget = this.displayDpr >= 1.5 ? 12 : 14
    this.slowGpu = pressure(this.slowGpu, this.gpu, ms, budget)
    // Keep reporting pressure across the resize until a fresh sample shows relief.
    this.gpuBound = this.slowGpu >= SUSTAINED || (this.gpuBound && ms > budget)
    const headroom = budget * 0.72
    this.fastGpu = this.gpu < headroom && ms < headroom ? this.fastGpu + 1 : 0
  }
}
