// Per-pass GPU time for `?perf`: splits three's per-frame WebGPU timestamp total (`gpu-render`)
// into the scene, shadow, outline and post-processing passes, so a slower frame shows which
// pass grew. Each render pass three encodes gets a timestamp uid; the renderer's inspector hook
// sees that uid with the pass's camera and target before the pass draws, which is where it is
// classified. After a resolve, the pool's per-uid durations are summed per class for the frame
// three reported. Without timestamp queries nothing is installed and no pass sample exists.

import { recordPerfSample } from './perf-tracks'

export const GPU_PASSES = ['scene', 'shadow', 'outline', 'post'] as const
export type GpuPass = (typeof GPU_PASSES)[number]
export type GpuPassTimes = Record<GpuPass, number>

/** The perf-tracks track each pass's samples land on. */
export const GPU_PASS_TRACKS: Record<GpuPass, string> = {
  scene: 'gpu-scene',
  shadow: 'gpu-shadow',
  outline: 'gpu-outline',
  post: 'gpu-post',
}

let label: GpuPass | null = null

/** Attributes the passes encoded until the matching {@link leaveGpuPass} to `pass`. */
export function enterGpuPass(pass: GpuPass): GpuPass | null {
  const previous = label
  label = pass
  return previous
}

export function leaveGpuPass(previous: GpuPass | null): void {
  label = previous
}

type PassCamera = {
  isOrthographicCamera?: boolean
  left?: number
  right?: number
  top?: number
  bottom?: number
  near?: number
  far?: number
}
type PassTarget = { texture?: { name?: string } } | null | undefined

/** A fullscreen quad (three's QuadMesh camera): post-processing, unless a label says otherwise. */
function isQuadCamera(camera: PassCamera | null | undefined): boolean {
  return (
    camera?.isOrthographicCamera === true &&
    camera.left === -1 &&
    camera.right === 1 &&
    camera.top === 1 &&
    camera.bottom === -1 &&
    camera.near === 0 &&
    camera.far === 1
  )
}

/** Which pass a render belongs to, from its camera and target and the active label. */
export function classifyGpuPass(
  camera: PassCamera | null | undefined,
  target: PassTarget,
): GpuPass {
  const name = target?.texture?.name
  // three names its shadow map targets, including the VSM blur targets.
  if (name === 'ShadowMap' || name?.startsWith('VSM')) return 'shadow'
  if (label) return label
  return isQuadCamera(camera) ? 'post' : 'scene'
}

type TimestampPool = { timestamps?: Map<string, number> }
type TimedRenderer = {
  inspector?: {
    beginRender?: (uid: string, scene: unknown, camera: unknown, target: unknown) => unknown
  }
  backend?: { trackTimestamp?: boolean; timestampQueryPool?: { render?: TimestampPool } }
}

const UID = /^r:\d+:.+:f(\d+)$/
const MAX_PENDING = 4096

type Timer = { passes: Map<string, GpuPass>; lastFrame: number }
const timers = new WeakMap<object, Timer>()

/**
 * Classifies every render pass `renderer` encodes from now on. Returns false, and installs
 * nothing, when the backend does not track timestamps.
 */
export function installGpuPassTiming(renderer: TimedRenderer): boolean {
  if (timers.has(renderer)) return true
  const inspector = renderer.inspector
  if (renderer.backend?.trackTimestamp !== true || typeof inspector?.beginRender !== 'function')
    return false
  const timer: Timer = { passes: new Map(), lastFrame: -1 }
  timers.set(renderer, timer)
  const begin = inspector.beginRender.bind(inspector)
  inspector.beginRender = (uid, scene, camera, target) => {
    if (typeof uid === 'string') {
      if (timer.passes.size >= MAX_PENDING) timer.passes.clear()
      timer.passes.set(uid, classifyGpuPass(camera as PassCamera, target as PassTarget))
    }
    return begin(uid, scene, camera, target)
  }
  return true
}

/**
 * Per-pass GPU milliseconds of the latest frame in the pool's last resolve, or null when that
 * frame was already read or nothing was resolved. Forgets the uids of every resolved frame.
 */
export function readGpuPassTimes(renderer: TimedRenderer): GpuPassTimes | null {
  const timer = timers.get(renderer)
  const timestamps = renderer.backend?.timestampQueryPool?.render?.timestamps
  if (!(timer && timestamps instanceof Map)) return null
  let frame = -1
  for (const uid of timestamps.keys()) {
    const match = UID.exec(uid)
    if (match) frame = Math.max(frame, Number(match[1]))
  }
  if (frame <= timer.lastFrame) return null
  timer.lastFrame = frame
  const times: GpuPassTimes = { scene: 0, shadow: 0, outline: 0, post: 0 }
  for (const [uid, ms] of timestamps) {
    const match = UID.exec(uid)
    if (!match) continue
    const pass = timer.passes.get(uid)
    timer.passes.delete(uid)
    if (Number(match[1]) !== frame || !pass || !(Number.isFinite(ms) && ms >= 0)) continue
    times[pass] += ms
  }
  return times
}

/** Records the latest resolved frame's pass times on the `gpu-*` pass tracks. */
export function recordGpuPassTimes(renderer: TimedRenderer): void {
  const times = readGpuPassTimes(renderer)
  if (!times) return
  for (const pass of GPU_PASSES) recordPerfSample(GPU_PASS_TRACKS[pass], times[pass])
}
