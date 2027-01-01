import { ACESFilmicToneMapping, type BufferGeometry, PCFShadowMap, type ToneMapping } from 'three'
import { WebGPURenderer } from 'three/webgpu'
import { disposeBackgroundPipelines, installBackgroundPipelines } from '../lib/background-pipelines'
import { installDepthCutTest } from '../lib/cut-by-depth'
import { installDeferredPrograms } from '../lib/deferred-programs'
import { hasDrawableGeometry } from '../lib/drawable-geometry'
import { installGpuPassTiming, installGpuWorkCounters } from '../lib/gpu-pass-timing'
import { PERF_OVERLAY_ENABLED } from '../lib/gpu-perf'
import { holdShaderBuilds, releaseHeldShaderBuilds } from '../lib/held-shader-builds'
import { ensureKtx2Support } from '../lib/ktx2-loader'
import { retainPrograms } from '../lib/program-retention'
import {
  initializeGpuRenderer,
  type RendererCapabilityCanvas,
  type RendererPowerPreference,
} from '../lib/renderer-capability'
import { shareBatchBuilds } from '../lib/shared-batch-builds'
import { installTextureNodeNullGuard } from '../lib/texture-node-guard'
import { freeUnusedRenderObjects } from '../lib/unused-render-objects'
import type {
  EngineBackend,
  EngineBackendPreference,
  EngineDeviceLossInfo,
  EngineGpuDeviceLike,
  EngineGpuLike,
  EngineRendererFactory,
} from './types'

const warnedEmptyDraw = new WeakSet<object>()

function isDevEnvironment(): boolean {
  return typeof process !== 'undefined' && process.env?.NODE_ENV !== 'production'
}

/**
 * Renderer-level safety net against empty-vertex-buffer draws that poison
 * WebGPU command encoders. Mirrors `<Viewer>`'s guard for standalone engine use.
 */
export function installEngineEmptyDrawGuard(renderer: WebGPURenderer): void {
  const backend = (
    renderer as unknown as {
      backend?: { draw?: (...args: unknown[]) => unknown; __pascalDrawGuard?: boolean }
    }
  ).backend
  if (backend && typeof backend.draw === 'function' && !backend.__pascalDrawGuard) {
    const draw = backend.draw.bind(backend)
    backend.draw = (renderObject: unknown, ...rest: unknown[]) => {
      const geometry = (renderObject as { geometry?: BufferGeometry } | null)?.geometry
      const range = geometry?.drawRange
      if (!hasDrawableGeometry(geometry) || (range && range.count === 0)) {
        if (isDevEnvironment() && geometry && !warnedEmptyDraw.has(geometry)) {
          warnedEmptyDraw.add(geometry)
          console.warn('[viewer-engine] dropped a zero-vertex draw at the backend', {
            name: (renderObject as { object?: { name?: string; type?: string } } | null)?.object
              ?.name,
            type: (renderObject as { object?: { name?: string; type?: string } } | null)?.object
              ?.type,
          })
        }
        return
      }
      return draw(renderObject, ...rest)
    }
    backend.__pascalDrawGuard = true
  }

  const candidate = renderer as unknown as {
    setRenderObjectFunction?: (fn: (...args: unknown[]) => void) => void
    renderObject?: (...args: unknown[]) => void
  }
  if (
    typeof candidate.setRenderObjectFunction === 'function' &&
    typeof candidate.renderObject === 'function'
  ) {
    candidate.setRenderObjectFunction(
      (
        object: unknown,
        scene: unknown,
        camera: unknown,
        geometry: unknown,
        material: unknown,
        group: unknown,
        lightsNode: unknown,
        clippingContext: unknown,
        passId: unknown,
      ) => {
        if (!hasDrawableGeometry(geometry as BufferGeometry | undefined)) {
          const key = (geometry ?? object) as object | undefined
          if (isDevEnvironment() && key && !warnedEmptyDraw.has(key)) {
            warnedEmptyDraw.add(key)
            console.warn('[viewer-engine] skipped a draw with an empty position buffer', {
              name: (object as { name?: string } | null)?.name,
              type: (object as { type?: string } | null)?.type,
              material: (material as { name?: string } | null)?.name,
            })
          }
          return
        }
        // The opt-in upload probe can wrap renderObject after this guard is installed.
        candidate.renderObject!.call(
          renderer,
          object,
          scene,
          camera,
          geometry,
          material,
          group,
          lightsNode,
          clippingContext,
          passId,
        )
      },
    )
  }
}

export type ManagedRendererOptions = {
  canvas: HTMLCanvasElement
  backend?: EngineBackendPreference
  alpha?: boolean
  antialias?: boolean
  shadows?: boolean
  toneMapping?: ToneMapping
  toneMappingExposure?: number
  trackTimestamp?: boolean
  powerPreference?: RendererPowerPreference
  webgpuTimeoutMs?: number
  createRenderer?: EngineRendererFactory
  gpu?: EngineGpuLike | null
  probeCanvas?: RendererCapabilityCanvas | null
  onDeviceLost?: (info: EngineDeviceLossInfo) => void
  onError?: (cause: unknown) => void
}

export type ManagedRenderer = {
  readonly renderer: WebGPURenderer
  readonly backend: EngineBackend
  readonly device: EngineGpuDeviceLike | null
  dispose(): Promise<void>
}

function releaseOwnedDevice(device: EngineGpuDeviceLike | null): void {
  if (!device) return
  try {
    device.destroy?.()
  } catch {
    // Ignore errors from destroying an already-lost or torn-down device.
  }
}

function supportsKtx2Detection(renderer: unknown): boolean {
  const candidate = renderer as {
    hasFeature?: unknown
    extensions?: { has?: unknown }
  } | null
  return (
    typeof candidate?.hasFeature === 'function' || typeof candidate?.extensions?.has === 'function'
  )
}

/**
 * Initializes a `WebGPURenderer` (with WebGL2 fallback under `'auto'`), installs
 * engine guards, watches for device or context loss, and returns an explicit async
 * disposal handle that releases both the renderer and any caller-owned device.
 */
export async function acquireEngineRenderer(
  options: ManagedRendererOptions,
): Promise<ManagedRenderer> {
  installTextureNodeNullGuard()

  const backendPreference = options.backend ?? 'auto'
  const alpha = options.alpha ?? true
  const antialias = options.antialias ?? true
  const shadows = options.shadows ?? true
  const toneMapping = options.toneMapping ?? ACESFilmicToneMapping
  const toneMappingExposure = options.toneMappingExposure ?? 0.9

  let ownedDevice: EngineGpuDeviceLike | null = null

  const probeCanvas =
    backendPreference === 'webgpu'
      ? null
      : options.probeCanvas !== undefined
        ? options.probeCanvas
        : typeof document !== 'undefined' && typeof document.createElement === 'function'
          ? undefined
          : null

  const result = await initializeGpuRenderer<WebGPURenderer>({
    allowWebGLFallback: backendPreference !== 'webgpu',
    forceWebGL: backendPreference === 'webgl',
    gpu: options.gpu,
    powerPreference: options.powerPreference,
    probeCanvas,
    webgpuTimeoutMs: options.webgpuTimeoutMs,
    createRenderer: (backendParameters) => {
      // `initializeGpuRenderer` reclaims any failed WebGPU device before trying
      // WebGL fallback, so tracking the latest `device` here leaves `ownedDevice`
      // pointing strictly at the winning renderer's caller-owned device.
      ownedDevice = (backendParameters.device as EngineGpuDeviceLike | undefined) ?? null
      const params = {
        canvas: options.canvas,
        alpha,
        antialias,
        // Device negotiation can retry with fewer features than the adapter advertised.
        trackTimestamp:
          options.trackTimestamp !== false &&
          Array.from(ownedDevice?.features ?? []).includes('timestamp-query'),
        // Float depth keeps millimetre-scale separation at building/site distances.
        // The WebGL fallback cannot assume EXT_clip_control.
        reversedDepthBuffer: !backendParameters.forceWebGL,
        ...backendParameters,
      }
      const renderer = options.createRenderer
        ? options.createRenderer(params)
        : new WebGPURenderer(params as ConstructorParameters<typeof WebGPURenderer>[0])

      if ('toneMapping' in renderer) renderer.toneMapping = toneMapping
      if ('toneMappingExposure' in renderer) renderer.toneMappingExposure = toneMappingExposure
      if (renderer.shadowMap) {
        renderer.shadowMap.enabled = shadows
        renderer.shadowMap.type = PCFShadowMap
      }
      return renderer
    },
  })

  if (result.status === 'unsupported') {
    ownedDevice = null
    const cause = result.error
    const error = new Error(
      cause instanceof Error
        ? `Failed to initialize viewer renderer: ${cause.message}`
        : 'Failed to initialize viewer renderer: neither WebGPU nor WebGL2 is available.',
      { cause },
    )
    throw error
  }

  const renderer = result.renderer
  const rendererBackend = (
    renderer as unknown as {
      backend?: {
        trackTimestamp?: boolean
        isWebGLBackend?: boolean
        isWebGPUBackend?: boolean
        device?: EngineGpuDeviceLike | null
      }
    }
  ).backend
  const backend: EngineBackend =
    rendererBackend?.isWebGLBackend === true
      ? 'webgl'
      : rendererBackend?.isWebGPUBackend === true
        ? 'webgpu'
        : result.backend

  if (backend !== 'webgpu') {
    // r187 can reuse the WebGPU options when it falls back inside init().
    if (rendererBackend?.trackTimestamp) rendererBackend.trackTimestamp = false
    if (result.backend === 'webgpu') {
      releaseOwnedDevice(ownedDevice)
    }
    ownedDevice = null
  }

  if (backendPreference === 'webgpu' && backend !== 'webgpu') {
    try {
      await (renderer.dispose as () => void | Promise<void>)?.()
    } catch {}
    throw new Error('WebGPU backend was requested explicitly, but WebGPU initialization failed.')
  }

  // Watch the GPU device actually backing the renderer. If the renderer bound
  // a different WebGPU device than the one we requested, reclaim the unused one
  // and monitor the active device instead.
  let device: EngineGpuDeviceLike | null = null
  if (backend === 'webgpu') {
    const backendDevice = rendererBackend?.device ?? null
    if (backendDevice) {
      if (ownedDevice && ownedDevice !== backendDevice) {
        releaseOwnedDevice(ownedDevice)
        ownedDevice = null
      }
      device = backendDevice
    } else {
      device = ownedDevice
    }
  }

  installEngineEmptyDrawGuard(renderer)
  installDepthCutTest(renderer)
  installBackgroundPipelines(renderer)
  shareBatchBuilds(renderer)
  holdShaderBuilds(renderer)
  installDeferredPrograms(renderer)
  const releasePrograms = retainPrograms(renderer)
  const stopFreeing = freeUnusedRenderObjects(renderer)
  if (supportsKtx2Detection(renderer)) ensureKtx2Support(renderer)
  if (
    (PERF_OVERLAY_ENABLED || options.trackTimestamp === true) &&
    options.trackTimestamp !== false &&
    rendererBackend?.trackTimestamp === true
  ) {
    installGpuPassTiming(renderer as unknown as Parameters<typeof installGpuPassTiming>[0])
  }
  if (PERF_OVERLAY_ENABLED) {
    installGpuWorkCounters(renderer as unknown as Parameters<typeof installGpuWorkCounters>[0])
  }

  let disposed = false
  let disposePromise: Promise<void> | null = null

  const onUncapturedError = (event: unknown) => {
    if (disposed) return
    const err = (event as { error?: unknown } | null)?.error ?? event
    options.onError?.(err)
  }

  const onContextLost = (event: Event) => {
    if (disposed) return
    const message = (event as WebGLContextEvent).statusMessage
    options.onDeviceLost?.({ reason: 'webglcontextlost', message })
    options.onError?.(new Error(message || 'WebGL2 context lost'))
  }

  if (backend === 'webgl') {
    options.canvas.addEventListener('webglcontextlost', onContextLost, { once: true })
  } else if (device) {
    device.addEventListener?.('uncapturederror', onUncapturedError)
    device.lost?.then((info) => {
      if (disposed) return
      options.onDeviceLost?.(info ?? {})
      const reason = info?.reason ?? 'unknown'
      const message = info?.message ?? ''
      options.onError?.(
        new Error(
          `WebGPU device lost: reason="${reason}"${message ? `, message="${message}"` : ''}`,
        ),
      )
    })
  }

  return {
    renderer,
    backend,
    device,
    dispose() {
      if (disposePromise) return disposePromise
      disposed = true
      if (backend === 'webgl') options.canvas.removeEventListener('webglcontextlost', onContextLost)
      stopFreeing()
      releasePrograms()
      device?.removeEventListener?.('uncapturederror', onUncapturedError)
      disposePromise = (async () => {
        try {
          disposeBackgroundPipelines(renderer)
          await (renderer.dispose as () => void | Promise<void>)?.()
          releaseHeldShaderBuilds(renderer)
        } finally {
          // `WebGPURenderer` treats a caller-supplied device as externally owned
          // and does not destroy it inside `renderer.dispose()`.
          releaseOwnedDevice(ownedDevice)
          ownedDevice = null
        }
      })()
      return disposePromise
    },
  }
}
