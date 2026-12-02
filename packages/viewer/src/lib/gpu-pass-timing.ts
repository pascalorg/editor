// Per-pass GPU time for `?perf`: splits three's per-frame WebGPU timestamp total (`gpu-render`)
// into the scene, shadow, outline and post-processing passes, so a slower frame shows which
// pass grew. Each render pass three encodes gets a timestamp uid; the renderer's inspector hook
// sees that uid with the pass's camera and target before the pass draws, which is where it is
// classified. After a resolve, the pool's per-uid durations are summed per class for the frame
// three reported. Without timestamp queries nothing is installed and no pass sample exists.

import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import {
  type GpuUploadRegistry,
  gpuResourceLabel,
  installGpuUploadSources,
  recordGpuUpload,
  resetGpuUploads,
  type UploadRenderer,
} from './gpu-upload-sources'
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
  if (name === 'ShadowMap' || name === 'PointShadowMap' || name?.startsWith('VSM')) return 'shadow'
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

/**
 * Cumulative GPU work counters for `?perf`: WebGPU pipeline builds, buffer/texture uploads,
 * and node-batch churn. Gesture receipts diff snapshots around each action so a slow settle
 * shows whether GPU-queue waits came from new pipelines, re-uploads, or batch rebuilds.
 * Nothing is wrapped and batch hooks return immediately when `?perf` is off.
 */
export type GpuWorkCounters = {
  renderPipelines: number
  computePipelines: number
  buffersCreated: number
  bytesUploaded: number
  batchReleases: number
  batchMerges: number
  batchRebuilds: number
}

type BufferSourceLike = { byteLength: number }
type GpuBufferDescriptorLike = { size?: number; mappedAtCreation?: boolean } | null | undefined
type GpuImageDataLayoutLike =
  | { offset?: number; bytesPerRow?: number; rowsPerImage?: number }
  | null
  | undefined
type GpuExtent3DLike =
  | Iterable<number>
  | { width?: number; height?: number; depthOrArrayLayers?: number }
  | null
  | undefined

export type GpuWorkQueueLike = {
  writeBuffer?: (
    buffer: unknown,
    bufferOffset: number,
    data: BufferSourceLike,
    dataOffset?: number,
    size?: number,
  ) => unknown
  writeTexture?: (
    destination: unknown,
    data: BufferSourceLike,
    dataLayout: GpuImageDataLayoutLike,
    size: GpuExtent3DLike,
  ) => unknown
  copyExternalImageToTexture?: (
    source: unknown,
    destination: { texture?: { format?: string } } | null | undefined,
    copySize: GpuExtent3DLike,
  ) => unknown
}

export type GpuWorkDeviceLike = {
  createRenderPipeline?: (descriptor: unknown) => unknown
  createRenderPipelineAsync?: (descriptor: unknown) => unknown
  createComputePipeline?: (descriptor: unknown) => unknown
  createComputePipelineAsync?: (descriptor: unknown) => unknown
  createBuffer?: (descriptor: GpuBufferDescriptorLike) => unknown
  queue?: GpuWorkQueueLike | null
}

export type GpuWorkTarget =
  | GpuWorkDeviceLike
  | (UploadRenderer & { backend?: { device?: GpuWorkDeviceLike | null } | null })

let gpuWorkActive = PERF_OVERLAY_ENABLED
const gpuWorkCounters: GpuWorkCounters = {
  renderPipelines: 0,
  computePipelines: 0,
  buffersCreated: 0,
  bytesUploaded: 0,
  batchReleases: 0,
  batchMerges: 0,
  batchRebuilds: 0,
}
const wrappedWorkDevices = new WeakSet<object>()
const wrappedWorkQueues = new WeakSet<object>()

export function zeroGpuWorkCounters(): GpuWorkCounters {
  return {
    renderPipelines: 0,
    computePipelines: 0,
    buffersCreated: 0,
    bytesUploaded: 0,
    batchReleases: 0,
    batchMerges: 0,
    batchRebuilds: 0,
  }
}

/** Snapshot of cumulative GPU work counters since page load (or last reset). */
export function readGpuWorkCounters(): GpuWorkCounters {
  return { ...gpuWorkCounters }
}

/** Non-negative per-counter delta between two snapshots. */
export function diffGpuWorkCounters(
  before: GpuWorkCounters,
  after: GpuWorkCounters,
): GpuWorkCounters {
  return {
    renderPipelines: Math.max(0, after.renderPipelines - before.renderPipelines),
    computePipelines: Math.max(0, after.computePipelines - before.computePipelines),
    buffersCreated: Math.max(0, after.buffersCreated - before.buffersCreated),
    bytesUploaded: Math.max(0, after.bytesUploaded - before.bytesUploaded),
    batchReleases: Math.max(0, after.batchReleases - before.batchReleases),
    batchMerges: Math.max(0, after.batchMerges - before.batchMerges),
    batchRebuilds: Math.max(0, after.batchRebuilds - before.batchRebuilds),
  }
}

/** Resets cumulative counters and restores the `?perf` gate (for tests). */
export function resetGpuWorkCounters(): void {
  resetGpuUploads()
  gpuWorkActive = PERF_OVERLAY_ENABLED
  gpuWorkCounters.renderPipelines = 0
  gpuWorkCounters.computePipelines = 0
  gpuWorkCounters.buffersCreated = 0
  gpuWorkCounters.bytesUploaded = 0
  gpuWorkCounters.batchReleases = 0
  gpuWorkCounters.batchMerges = 0
  gpuWorkCounters.batchRebuilds = 0
}

/** Increments the node-batch release counter; no-op when `?perf` is off. */
export function recordPerfBatchRelease(count = 1): void {
  if (!gpuWorkActive || count <= 0) return
  gpuWorkCounters.batchReleases += count
}

/** Increments the node-batch merge counter; no-op when `?perf` is off. */
export function recordPerfBatchMerge(count = 1): void {
  if (!gpuWorkActive || count <= 0) return
  gpuWorkCounters.batchMerges += count
}

/** Increments the BatchedMesh rebuild counter; no-op when `?perf` is off. */
export function recordPerfBatchRebuild(count = 1): void {
  if (!gpuWorkActive || count <= 0) return
  gpuWorkCounters.batchRebuilds += count
}

function writeBufferBytes(
  data: BufferSourceLike | null | undefined,
  dataOffset?: number,
  size?: number,
): number {
  if (!data || typeof data.byteLength !== 'number' || !Number.isFinite(data.byteLength)) return 0
  // Per WebGPU spec, TypedArrays count dataOffset and size in elements; ArrayBuffer and DataView use bytes.
  const elementSize =
    ArrayBuffer.isView(data) &&
    'BYTES_PER_ELEMENT' in data &&
    typeof (data as { BYTES_PER_ELEMENT?: unknown }).BYTES_PER_ELEMENT === 'number'
      ? (data as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT
      : 1
  const offsetElements =
    typeof dataOffset === 'number' && Number.isFinite(dataOffset) && dataOffset > 0 ? dataOffset : 0
  const available = Math.max(0, data.byteLength - offsetElements * elementSize)
  if (size === undefined) return available
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return 0
  return Math.min(available, size * elementSize)
}

function extentDimensions(extent: GpuExtent3DLike): {
  width: number
  height: number
  depth: number
} {
  if (!extent) return { width: 0, height: 0, depth: 0 }
  if (
    Array.isArray(extent) ||
    typeof (extent as Iterable<number>)[Symbol.iterator] === 'function'
  ) {
    const [w = 0, h = 1, d = 1] = extent as Iterable<number>
    return {
      width: Number.isFinite(w) && w > 0 ? w : 0,
      height: Number.isFinite(h) && h > 0 ? h : 1,
      depth: Number.isFinite(d) && d > 0 ? d : 1,
    }
  }
  const obj = extent as { width?: number; height?: number; depthOrArrayLayers?: number }
  const w = obj.width ?? 0
  const h = obj.height ?? 1
  const d = obj.depthOrArrayLayers ?? 1
  return {
    width: Number.isFinite(w) && w > 0 ? w : 0,
    height: Number.isFinite(h) && h > 0 ? h : 1,
    depth: Number.isFinite(d) && d > 0 ? d : 1,
  }
}

function writeTextureBytes(
  data: BufferSourceLike | null | undefined,
  dataLayout: GpuImageDataLayoutLike,
  size: GpuExtent3DLike,
): number {
  if (!data || typeof data.byteLength !== 'number' || !Number.isFinite(data.byteLength)) return 0
  const offset =
    typeof dataLayout?.offset === 'number' &&
    Number.isFinite(dataLayout.offset) &&
    dataLayout.offset > 0
      ? dataLayout.offset
      : 0
  const available = Math.max(0, data.byteLength - offset)
  if (available === 0) return 0
  const bytesPerRow = dataLayout?.bytesPerRow
  if (typeof bytesPerRow === 'number' && Number.isFinite(bytesPerRow) && bytesPerRow > 0) {
    const { height, depth } = extentDimensions(size)
    // Compressed block uploads pass rowsPerImage in blocks while size.height is in texels.
    const rows =
      typeof dataLayout?.rowsPerImage === 'number' &&
      Number.isFinite(dataLayout.rowsPerImage) &&
      dataLayout.rowsPerImage > 0
        ? dataLayout.rowsPerImage
        : height
    if (rows > 0 && depth > 0) return Math.min(available, bytesPerRow * rows * depth)
  }
  return available
}

function textureFormatBytesPerTexel(format: string | undefined): number {
  if (!format) return 4
  if (format.startsWith('r8')) return 1
  if (format.startsWith('rg8') || format.startsWith('r16')) return 2
  if (format.startsWith('rgba16') || format.startsWith('rg32')) return 8
  if (format.startsWith('rgba32')) return 16
  return 4
}

function externalImageCopyBytes(
  destination: { texture?: { format?: string } } | null | undefined,
  copySize: GpuExtent3DLike,
): number {
  const { width, height, depth } = extentDimensions(copySize)
  if (width <= 0 || height <= 0 || depth <= 0) return 0
  return width * height * depth * textureFormatBytesPerTexel(destination?.texture?.format)
}

function resolveGpuDevice(target: GpuWorkTarget | null | undefined): GpuWorkDeviceLike | null {
  if (!target || typeof target !== 'object') return null
  if ('backend' in target) {
    const device = target.backend?.device
    return device && typeof device === 'object' ? device : null
  }
  return target as GpuWorkDeviceLike
}

/**
 * Wraps the WebGPU device and queue methods on `target` (a renderer or GPUDevice) to count
 * pipeline builds, buffer creations, and buffer/texture upload bytes. Idempotent per device
 * and queue; returns false and wraps nothing when no WebGPU device is present.
 * Callers must gate this on `PERF_OVERLAY_ENABLED` so non-`?perf` sessions pay nothing.
 */
export function installGpuWorkCounters(
  target: GpuWorkTarget | null | undefined,
  registry?: GpuUploadRegistry,
): boolean {
  const device = resolveGpuDevice(target)
  if (!device) return false

  let installed = wrappedWorkDevices.has(device)
  if (!installed) {
    let wrappedAny = false
    if (typeof device.createRenderPipeline === 'function') {
      const original = device.createRenderPipeline
      try {
        device.createRenderPipeline = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.renderPipelines += 1
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createRenderPipelineAsync === 'function') {
      const original = device.createRenderPipelineAsync
      try {
        device.createRenderPipelineAsync = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.renderPipelines += 1
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createComputePipeline === 'function') {
      const original = device.createComputePipeline
      try {
        device.createComputePipeline = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.computePipelines += 1
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createComputePipelineAsync === 'function') {
      const original = device.createComputePipelineAsync
      try {
        device.createComputePipelineAsync = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.computePipelines += 1
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createBuffer === 'function') {
      const original = device.createBuffer
      try {
        device.createBuffer = function (this: unknown, ...args: [GpuBufferDescriptorLike]) {
          const descriptor = args[0]
          const uploadBytes =
            descriptor?.mappedAtCreation === true &&
            typeof descriptor.size === 'number' &&
            Number.isFinite(descriptor.size) &&
            descriptor.size > 0
              ? descriptor.size
              : 0
          const result = original.apply(this, args)
          gpuWorkCounters.buffersCreated += 1
          if (uploadBytes > 0) {
            gpuWorkCounters.bytesUploaded += uploadBytes
            recordGpuUpload(
              uploadBytes,
              `mapped buffer / ${gpuResourceLabel(descriptor, 'unnamed')}`,
            )
          }
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (wrappedAny) {
      wrappedWorkDevices.add(device)
      installed = true
    }
  }

  const queue = device.queue
  if (queue && typeof queue === 'object') {
    if (wrappedWorkQueues.has(queue)) {
      installed = true
    } else {
      let wrappedAny = false
      if (typeof queue.writeBuffer === 'function') {
        const original = queue.writeBuffer
        try {
          queue.writeBuffer = function (
            this: unknown,
            ...args: [unknown, number, BufferSourceLike, number?, number?]
          ) {
            const bytes = writeBufferBytes(args[2], args[3], args[4])
            const result = original.apply(this, args)
            if (bytes > 0) {
              gpuWorkCounters.bytesUploaded += bytes
              recordGpuUpload(bytes, `buffer / ${gpuResourceLabel(args[0], 'unnamed')}`)
            }
            return result
          }
          wrappedAny = true
        } catch {}
      }
      if (typeof queue.writeTexture === 'function') {
        const original = queue.writeTexture
        try {
          queue.writeTexture = function (
            this: unknown,
            ...args: [unknown, BufferSourceLike, GpuImageDataLayoutLike, GpuExtent3DLike]
          ) {
            const bytes = writeTextureBytes(args[1], args[2], args[3])
            const result = original.apply(this, args)
            if (bytes > 0) {
              gpuWorkCounters.bytesUploaded += bytes
              recordGpuUpload(
                bytes,
                `texture / ${gpuResourceLabel((args[0] as { texture?: unknown })?.texture, 'unnamed')}`,
              )
            }
            return result
          }
          wrappedAny = true
        } catch {}
      }
      if (typeof queue.copyExternalImageToTexture === 'function') {
        const original = queue.copyExternalImageToTexture
        try {
          queue.copyExternalImageToTexture = function (
            this: unknown,
            ...args: [
              unknown,
              { texture?: { format?: string } } | null | undefined,
              GpuExtent3DLike,
            ]
          ) {
            const bytes = externalImageCopyBytes(args[1], args[2])
            const result = original.apply(this, args)
            if (bytes > 0) {
              gpuWorkCounters.bytesUploaded += bytes
              recordGpuUpload(
                bytes,
                `external texture / ${gpuResourceLabel(args[1]?.texture, 'unnamed')}`,
              )
            }
            return result
          }
          wrappedAny = true
        } catch {}
      }
      if (wrappedAny) {
        wrappedWorkQueues.add(queue)
        installed = true
      }
    }
  }

  if (installed) {
    if (target && 'backend' in target) installGpuUploadSources(target, classifyGpuPass, registry)
    gpuWorkActive = true
  }
  return installed
}
