// What the pipelines and buffers counted by `gpu-pass-timing.ts` are, for `?perf`: buffers by
// WebGPU usage, render pipelines built more than once from the same state, and the share of both
// that a probe capture asked for. Only the creation calls of the device are wrapped, so a frame
// that creates nothing runs none of this.

export const GPU_BUFFER_BUCKETS = [
  'vertex',
  'index',
  'uniform',
  'storage',
  'copy',
  'other',
] as const
export type GpuBufferBucket = (typeof GPU_BUFFER_BUCKETS)[number]
export type GpuBufferTally = {
  count: number
  bytes: number
  /** Included in the two above. */
  captureCount: number
  captureBytes: number
}
export type DuplicatePipeline = { hash: string; label: string; count: number }
export type GpuPipelineDiagnostics = {
  renderPipelines: {
    created: number
    /** Distinct shaders + fixed state + vertex layout + targets. `created - unique` were rebuilt. */
    unique: number
    duplicates: number
    /** `createRenderPipeline`, which stalls the first submission that uses it. */
    sync: number
    async: number
    /** Asked for by a probe capture, or by anything else (beauty, shadow, post, prewarm). */
    capture: number
    live: number
  }
  buffersByUsage: Record<GpuBufferBucket, GpuBufferTally>
  /** The most rebuilt states first, at most `MAX_DUPLICATES`. */
  duplicatePipelineHashes: DuplicatePipeline[]
}

const MAX_DUPLICATES = 20

// GPUBufferUsage, https://www.w3.org/TR/webgpu/#buffer-usage. Not every host has the global.
const MAP_READ = 0x1
const MAP_WRITE = 0x2
const COPY_SRC = 0x4
const COPY_DST = 0x8
const INDEX = 0x10
const VERTEX = 0x20
const UNIFORM = 0x40
const STORAGE = 0x80
const COPY_ONLY = MAP_READ | MAP_WRITE | COPY_SRC | COPY_DST

/** One bucket per buffer. Three adds VERTEX to every storage attribute: the rarer usage wins. */
export function gpuBufferBucket(usage: number | undefined): GpuBufferBucket {
  if (!usage) return 'other'
  if (usage & STORAGE) return 'storage'
  if (usage & INDEX) return 'index'
  if (usage & VERTEX) return 'vertex'
  if (usage & UNIFORM) return 'uniform'
  return usage & ~COPY_ONLY ? 'other' : 'copy'
}

type Method = (this: unknown, descriptor: unknown) => unknown
type DiagnosedDevice = Partial<
  Record<
    'createShaderModule' | 'createRenderPipeline' | 'createRenderPipelineAsync' | 'createBuffer',
    unknown
  >
>
type RenderTargetSource = { getRenderTarget?: () => unknown }
type Stage = { module?: object; entryPoint?: string; constants?: unknown } | null | undefined
type PipelineDescriptor = {
  label?: string
  vertex?: Stage & { buffers?: unknown }
  fragment?: Stage & { targets?: unknown }
  primitive?: unknown
  depthStencil?: unknown
  multisample?: unknown
}

/** 53 bits (cyrb53): fast enough for a WGSL source, and wide enough not to merge two of them. */
export function fastHash(text: string): string {
  let a = 0xdeadbeef
  let b = 0x41c6ce57
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    a = Math.imul(a ^ code, 2654435761)
    b = Math.imul(b ^ code, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}

const emptyTally = (): GpuBufferTally => ({
  count: 0,
  bytes: 0,
  captureCount: 0,
  captureBytes: 0,
})
const emptyBuffers = () =>
  Object.fromEntries(GPU_BUFFER_BUCKETS.map((bucket) => [bucket, emptyTally()])) as Record<
    GpuBufferBucket,
    GpuBufferTally
  >

let captures = 0
let created = 0
let asynchronous = 0
let captured = 0
let buffers = emptyBuffers()
const pipelines = new Map<string, { label: string; count: number }>()
const wrapped = new WeakSet<object>()
// A module says nothing about its source: it is named when it is created.
const moduleNames = new WeakMap<object, string>()
let unnamedModules = 0

/** Around the renders of a probe capture. Nests: each `true` needs its own `false`. */
export function setGpuCaptureActive(active: boolean): void {
  captures = Math.max(0, captures + (active ? 1 : -1))
}

export function isGpuCaptureActive(): boolean {
  return captures > 0
}

function moduleName(module: object | undefined): string {
  if (!module) return ''
  let name = moduleNames.get(module)
  if (!name) {
    name = `module ${++unnamedModules}`
    moduleNames.set(module, name)
  }
  return name
}

/** Everything that decides the native pipeline. Labels do not, nor do Three's layout objects. */
export function renderPipelineHash(descriptor: unknown): string {
  const { vertex, fragment, primitive, depthStencil, multisample } = (descriptor ??
    {}) as PipelineDescriptor
  const stage = (value: Stage) => [
    moduleName(value?.module),
    value?.entryPoint ?? '',
    value?.constants ?? null,
  ]
  return fastHash(
    JSON.stringify([
      stage(vertex),
      vertex?.buffers ?? [],
      stage(fragment),
      fragment?.targets ?? [],
      primitive ?? null,
      depthStencil ?? null,
      multisample ?? null,
    ]),
  )
}

/**
 * Counts what `device` creates from now on. Once per device. With the `renderer` that owns it,
 * whatever is created while it draws to a cube target also counts as a capture.
 */
export function installGpuPipelineDiagnostics(
  device: DiagnosedDevice,
  renderer?: RenderTargetSource | null,
): void {
  if (wrapped.has(device)) return
  wrapped.add(device)
  const inCapture = () =>
    captures > 0 ||
    (renderer?.getRenderTarget?.() as { isCubeRenderTarget?: boolean } | null | undefined)
      ?.isCubeRenderTarget === true
  const observe = (
    key: keyof DiagnosedDevice,
    observer: (descriptor: unknown, result: unknown) => void,
  ) => {
    const original = device[key] as Method | undefined
    if (typeof original !== 'function') return
    try {
      device[key] = function (this: unknown, descriptor: unknown) {
        const result = original.call(this, descriptor)
        // Three empties its descriptors as soon as the call returns.
        observer(descriptor, result)
        return result
      }
    } catch {}
  }
  const pipeline = (descriptor: unknown) => {
    created++
    if (inCapture()) captured++
    const hash = renderPipelineHash(descriptor)
    const known = pipelines.get(hash)
    if (known) known.count++
    else {
      const label = (descriptor as PipelineDescriptor | null)?.label ?? ''
      pipelines.set(hash, { label, count: 1 })
    }
  }
  observe('createShaderModule', (descriptor, module) => {
    const code = (descriptor as { code?: string } | null)?.code
    if (module && typeof code === 'string')
      moduleNames.set(module, `${code.length}:${fastHash(code)}`)
  })
  observe('createRenderPipeline', pipeline)
  observe('createRenderPipelineAsync', (descriptor) => {
    asynchronous++
    pipeline(descriptor)
  })
  observe('createBuffer', (descriptor) => {
    const { size, usage } = (descriptor ?? {}) as { size?: number; usage?: number }
    const bytes = size && Number.isFinite(size) && size > 0 ? size : 0
    const tally = buffers[gpuBufferBucket(usage)]
    tally.count++
    tally.bytes += bytes
    if (!inCapture()) return
    tally.captureCount++
    tally.captureBytes += bytes
  })
  if (typeof window !== 'undefined')
    (
      window as { __pascalGpuDiagnostics?: typeof readGpuPipelineDiagnostics }
    ).__pascalGpuDiagnostics = readGpuPipelineDiagnostics
}

/** A snapshot since page load, or since the last reset. */
export function readGpuPipelineDiagnostics(): GpuPipelineDiagnostics {
  const unique = pipelines.size
  const buffersByUsage = emptyBuffers()
  for (const bucket of GPU_BUFFER_BUCKETS) Object.assign(buffersByUsage[bucket], buffers[bucket])
  return {
    renderPipelines: {
      created,
      unique,
      duplicates: created - unique,
      sync: created - asynchronous,
      async: asynchronous,
      capture: captured,
      live: created - captured,
    },
    buffersByUsage,
    duplicatePipelineHashes: [...pipelines]
      .filter(([, { count }]) => count > 1)
      .map(([hash, { label, count }]) => ({ hash, label, count }))
      .sort((a, b) => b.count - a.count || a.hash.localeCompare(b.hash))
      .slice(0, MAX_DUPLICATES),
  }
}

export function resetGpuPipelineDiagnostics(): void {
  captures = created = asynchronous = captured = 0
  pipelines.clear()
  buffers = emptyBuffers()
}
