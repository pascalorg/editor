export type RendererCapabilityCanvas = {
  getContext(contextId: 'webgl2'): unknown
}

/** Mirrors `GPUPowerPreference` without pulling WebGPU ambient types into the declaration build. */
export type RendererPowerPreference = 'high-performance' | 'low-power'

type RendererGpuAdapter = {
  features?: Iterable<string>
  limits?: {
    maxSampledTexturesPerShaderStage?: number
    maxSamplersPerShaderStage?: number
  }
  requestDevice(descriptor?: {
    requiredFeatures?: string[]
    requiredLimits?: Record<string, number>
  }): Promise<unknown>
}

type RendererGpu = {
  requestAdapter(options?: Record<string, unknown>): Promise<RendererGpuAdapter | null>
}

export type RendererCapability =
  | { backend: 'webgpu'; device: unknown; status: 'supported' }
  | { backend: 'webgl'; status: 'supported' }
  | { error?: unknown; status: 'unsupported' }

export type RendererBackendParameters = {
  device?: unknown
  forceWebGL?: boolean
}

type InitializableRenderer = {
  dispose?: () => unknown
  init: () => Promise<unknown>
}

function resolveActualBackend(
  renderer: InitializableRenderer,
  requested: 'webgpu' | 'webgl',
): 'webgpu' | 'webgl' {
  const backend = (
    renderer as {
      backend?: {
        isWebGLBackend?: boolean
        isWebGPUBackend?: boolean
      }
    }
  ).backend
  if (backend?.isWebGLBackend === true) return 'webgl'
  if (backend?.isWebGPUBackend === true) return 'webgpu'
  return requested
}

export type RendererInitializationResult<Renderer> =
  | { backend: 'webgpu' | 'webgl'; renderer: Renderer; status: 'ready' }
  | { error?: unknown; status: 'unsupported' }

const WEBGPU_INITIALIZATION_TIMEOUT_MS = 4000

function browserGpu(): RendererGpu | null {
  if (typeof navigator === 'undefined') return null
  return (navigator as Navigator & { gpu?: RendererGpu }).gpu ?? null
}

function browserCanvas(): RendererCapabilityCanvas | null {
  if (typeof document === 'undefined') return null
  return document.createElement('canvas')
}

/**
 * Because we hand the device to `WebGPURenderer` ourselves, three treats it as
 * caller-owned and never destroys it, and `Renderer.dispose()` is a no-op when
 * `init()` failed. Any device we request and then abandon has to be released
 * here or it counts against the browser's concurrent-device limit for the rest
 * of the page's life.
 */
function releaseDevice(device: unknown) {
  try {
    ;(device as { destroy?: () => void } | null)?.destroy?.()
  } catch {}
}

function withTimeout<Result>(promise: Promise<Result>, timeoutMs: number, operation: string) {
  let timeout: ReturnType<typeof setTimeout>
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`${operation} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })

  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timeout))
}

async function requestWebGpuDevice(gpu: RendererGpu, powerPreference?: RendererPowerPreference) {
  const adapter = await gpu.requestAdapter({
    featureLevel: 'compatibility',
    ...(powerPreference ? { powerPreference } : {}),
  })
  if (!adapter) return null

  const requiredFeatures = adapter.features ? Array.from(adapter.features) : undefined
  const requiredLimits: Record<string, number> = {}
  const maxSampledTextures = adapter.limits?.maxSampledTexturesPerShaderStage
  if (typeof maxSampledTextures === 'number' && maxSampledTextures > 16) {
    requiredLimits.maxSampledTexturesPerShaderStage = Math.min(32, maxSampledTextures)
  }
  const maxSamplers = adapter.limits?.maxSamplersPerShaderStage
  if (typeof maxSamplers === 'number' && maxSamplers > 16) {
    requiredLimits.maxSamplersPerShaderStage = Math.min(32, maxSamplers)
  }
  const descriptor = {
    ...(requiredFeatures?.length ? { requiredFeatures } : {}),
    ...(Object.keys(requiredLimits).length ? { requiredLimits } : {}),
  }
  return adapter.requestDevice(Object.keys(descriptor).length ? descriptor : undefined)
}

export async function detectRendererCapability({
  canvas = browserCanvas(),
  gpu = browserGpu(),
  powerPreference,
  webgpuTimeoutMs = WEBGPU_INITIALIZATION_TIMEOUT_MS,
}: {
  canvas?: RendererCapabilityCanvas | null
  gpu?: RendererGpu | null
  powerPreference?: RendererPowerPreference
  webgpuTimeoutMs?: number
} = {}): Promise<RendererCapability> {
  let capabilityError: unknown

  if (gpu) {
    const pending = requestWebGpuDevice(gpu, powerPreference)
    try {
      const device = await withTimeout(pending, webgpuTimeoutMs, 'WebGPU adapter/device request')
      if (device) return { backend: 'webgpu', device, status: 'supported' }
    } catch (error) {
      capabilityError = error
      // Losing the race means a device may still arrive after we have given up
      // on it, so reclaim it. Attaching the handler only on this path keeps
      // ownership of a device we did return unambiguous.
      pending.then(releaseDevice).catch(() => {})
    }
  }

  if (canvas) {
    try {
      const context = canvas.getContext('webgl2')
      if (context) return { backend: 'webgl', status: 'supported' }
    } catch (error) {
      capabilityError ??= error
    }
  }

  return { error: capabilityError, status: 'unsupported' }
}

export async function initializeGpuRenderer<Renderer extends InitializableRenderer>({
  allowWebGLFallback = true,
  createRenderer,
  forceWebGL = false,
  gpu,
  powerPreference,
  probeCanvas = browserCanvas(),
  webgpuTimeoutMs = WEBGPU_INITIALIZATION_TIMEOUT_MS,
}: {
  allowWebGLFallback?: boolean
  createRenderer: (parameters: RendererBackendParameters) => Renderer
  forceWebGL?: boolean
  gpu?: RendererGpu | null
  powerPreference?: RendererPowerPreference
  probeCanvas?: RendererCapabilityCanvas | null
  webgpuTimeoutMs?: number
}): Promise<RendererInitializationResult<Renderer>> {
  const capability = await detectRendererCapability({
    canvas: probeCanvas,
    gpu: forceWebGL ? null : gpu,
    powerPreference,
    webgpuTimeoutMs,
  })
  if (capability.status === 'unsupported') return capability

  let renderer: Renderer | undefined
  let initPromise: Promise<unknown> | undefined
  let initSettled = false
  try {
    renderer = createRenderer(
      capability.backend === 'webgpu' ? { device: capability.device } : { forceWebGL: true },
    )
    initPromise = renderer.init()
    const trackedInit = initPromise.then(
      (value) => {
        initSettled = true
        return value
      },
      (err) => {
        initSettled = true
        throw err
      },
    )
    await (capability.backend === 'webgpu'
      ? withTimeout(trackedInit, webgpuTimeoutMs, 'WebGPU renderer initialization')
      : trackedInit)
    const actualBackend = resolveActualBackend(renderer, capability.backend)
    if (capability.backend === 'webgpu' && actualBackend !== 'webgpu') {
      // Three's WebGPURenderer can internally fall back to WebGLBackend inside
      // init() while still resolving. Release our unused WebGPU device now and
      // report the backend actually in use.
      releaseDevice(capability.device)
      if (!allowWebGLFallback) {
        try {
          await renderer.dispose?.()
        } catch {}
        return {
          error: new Error(
            'WebGPU backend was requested explicitly, but WebGPU initialization fell back to WebGL.',
          ),
          status: 'unsupported',
        }
      }
    }
    return { backend: actualBackend, renderer, status: 'ready' }
  } catch (error) {
    const failedRenderer = renderer
    if (failedRenderer) {
      if (initPromise && !initSettled) {
        // Three's Renderer.dispose() awaits its own in-flight init(), so awaiting
        // disposal after a WebGPU init timeout would hang fallback, device
        // destruction, and caller teardown indefinitely. Kick off disposal
        // without blocking so cleanup runs once the abandoned init settles.
        try {
          Promise.resolve(failedRenderer.dispose?.()).catch(() => {})
        } catch {}
      } else {
        try {
          // r186 made dispose() async: let it finish before the device is released
          // and the WebGL fallback starts on the same canvas.
          await failedRenderer.dispose?.()
        } catch {}
      }
    }
    if (capability.backend !== 'webgpu') return { error, status: 'unsupported' }

    releaseDevice(capability.device)
    if (!allowWebGLFallback) return { error, status: 'unsupported' }

    renderer = undefined
    try {
      renderer = createRenderer({ forceWebGL: true })
      await renderer.init()
      return { backend: 'webgl', renderer, status: 'ready' }
    } catch (fallbackError) {
      try {
        await renderer?.dispose?.()
      } catch {}
      return { error: fallbackError, status: 'unsupported' }
    }
  }
}
