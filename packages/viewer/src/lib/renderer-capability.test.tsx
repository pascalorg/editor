// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// include Bun ambient types in its production declaration build.
import { describe, expect, mock, spyOn, test } from 'bun:test'
import { supportsRoomProbes } from './daylight/room-context'
import {
  initializeGpuRenderer,
  type RendererBackendParameters,
  type RendererCapabilityCanvas,
} from './renderer-capability'

function canvasWithContexts(contexts: Partial<Record<'webgl2', unknown>>) {
  return {
    getContext: (contextId: 'webgl2') => contexts[contextId] ?? null,
  } satisfies RendererCapabilityCanvas
}

describe('GPU renderer capability and initialization', () => {
  test('forces WebGL without requesting a WebGPU adapter', async () => {
    const requestAdapter = mock(async () => ({ requestDevice: async () => ({}) }))
    const createRenderer = mock(() => ({ init: async () => undefined }))
    const result = await initializeGpuRenderer({
      createRenderer,
      forceWebGL: true,
      gpu: { requestAdapter },
      probeCanvas: canvasWithContexts({ webgl2: {} }),
    })
    expect(result.status).toBe('ready')
    if (result.status === 'ready') expect(result.backend).toBe('webgl')
    expect(requestAdapter).not.toHaveBeenCalled()
    expect(createRenderer).toHaveBeenCalledWith({ forceWebGL: true })
  })

  test('uses a working WebGPU device without requiring WebGL', async () => {
    const device = {}
    const createRenderer = mock(() => ({ init: async () => undefined }))

    const result = await initializeGpuRenderer({
      createRenderer,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => device,
        }),
      },
    })

    expect(result.status).toBe('ready')
    expect(createRenderer).toHaveBeenCalledWith({ device })
  })

  test('reports unsupported when neither WebGPU nor WebGL is available', async () => {
    const createRenderer = mock(() => ({ init: async () => undefined }))

    const result = await initializeGpuRenderer({
      createRenderer,
      gpu: null,
      probeCanvas: canvasWithContexts({}),
    })

    expect(result.status).toBe('unsupported')
    expect(createRenderer).not.toHaveBeenCalled()
  })

  test('falls back to WebGL when WebGPU cannot provide a device', async () => {
    const webglContext = {}
    const init = mock(async () => undefined)
    const createRenderer = mock(() => ({ init }))

    const result = await initializeGpuRenderer({
      createRenderer,
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => {
            throw new Error('device unavailable')
          },
        }),
      },
      probeCanvas: canvasWithContexts({ webgl2: webglContext }),
    })

    expect(result.status).toBe('ready')
    expect(createRenderer).toHaveBeenCalledWith({ forceWebGL: true })
    expect(init).toHaveBeenCalledTimes(1)
  })

  test('falls back to WebGL when WebGPU renderer initialization fails', async () => {
    const device = {}
    const webglContext = {}
    const displayGetContext = mock((_contextId: 'webgl2', attributes?: { antialias?: boolean }) =>
      attributes?.antialias ? webglContext : null,
    )
    const webgpuDispose = mock(() => undefined)
    const webglInit = mock(async () => undefined)
    const parameters: RendererBackendParameters[] = []

    const result = await initializeGpuRenderer({
      createRenderer: (backendParameters) => {
        parameters.push(backendParameters)
        if (backendParameters.device) {
          return {
            dispose: webgpuDispose,
            init: async () => {
              throw new Error('WebGPU renderer init failed')
            },
          }
        }
        return {
          init: async () => {
            if (!displayGetContext('webgl2', { antialias: true })) {
              throw new Error('WebGL context unavailable')
            }
            await webglInit()
          },
        }
      },
      gpu: {
        requestAdapter: async () => ({
          requestDevice: async () => device,
        }),
      },
    })

    expect(result.status).toBe('ready')
    if (result.status === 'ready') expect(result.backend).toBe('webgl')
    expect(parameters).toEqual([{ device }, { forceWebGL: true }])
    expect(displayGetContext).toHaveBeenCalledWith('webgl2', { antialias: true })
    expect(webgpuDispose).toHaveBeenCalledTimes(1)
    expect(webglInit).toHaveBeenCalledTimes(1)
  })

  test('isolates WebGL capability probing from the display canvas', async () => {
    const probeContext = {}
    const displayContext = {}
    const probeGetContext = mock(() => probeContext)
    const displayGetContext = mock((_contextId: 'webgl2', attributes?: { antialias?: boolean }) =>
      attributes?.antialias ? displayContext : null,
    )

    const result = await initializeGpuRenderer({
      createRenderer: (backendParameters) => ({
        init: async () => {
          expect(backendParameters).toEqual({ forceWebGL: true })
          expect(displayGetContext('webgl2', { antialias: true })).toBe(displayContext)
        },
      }),
      gpu: null,
      probeCanvas: { getContext: probeGetContext },
    })

    expect(result.status).toBe('ready')
    expect(probeGetContext).toHaveBeenCalledTimes(1)
    expect(probeGetContext).toHaveBeenCalledWith('webgl2')
    expect(displayGetContext).toHaveBeenCalledTimes(1)
    expect(displayGetContext).toHaveBeenCalledWith('webgl2', { antialias: true })
  })

  test('times out a hung WebGPU adapter request and falls back to WebGL', async () => {
    const createRenderer = mock(() => ({ init: async () => undefined }))

    const result = await initializeGpuRenderer({
      createRenderer,
      gpu: {
        requestAdapter: () => new Promise<never>(() => undefined),
      },
      probeCanvas: canvasWithContexts({ webgl2: {} }),
      webgpuTimeoutMs: 10,
    })

    expect(result.status).toBe('ready')
    if (result.status === 'ready') expect(result.backend).toBe('webgl')
    expect(createRenderer).toHaveBeenCalledWith({ forceWebGL: true })
  })

  test('reports unsupported after a hung WebGPU adapter times out without WebGL', async () => {
    const result = await initializeGpuRenderer({
      createRenderer: () => ({ init: async () => undefined }),
      gpu: {
        requestAdapter: () => new Promise<never>(() => undefined),
      },
      probeCanvas: canvasWithContexts({}),
      webgpuTimeoutMs: 10,
    })

    expect(result.status).toBe('unsupported')
  })

  test('times out hung WebGPU renderer initialization and falls back to WebGL', async () => {
    const device = {}
    const webgpuDispose = mock(() => undefined)
    const parameters: RendererBackendParameters[] = []

    const result = await initializeGpuRenderer({
      createRenderer: (backendParameters) => {
        parameters.push(backendParameters)
        return backendParameters.device
          ? {
              dispose: webgpuDispose,
              init: () => new Promise<never>(() => undefined),
            }
          : { init: async () => undefined }
      },
      gpu: {
        requestAdapter: async () => ({ requestDevice: async () => device }),
      },
      webgpuTimeoutMs: 10,
    })

    expect(result.status).toBe('ready')
    if (result.status === 'ready') expect(result.backend).toBe('webgl')
    expect(parameters).toEqual([{ device }, { forceWebGL: true }])
    expect(webgpuDispose).toHaveBeenCalledTimes(1)
  })

  test('reports unsupported when WebGPU device and WebGL are unavailable', async () => {
    const result = await initializeGpuRenderer({
      createRenderer: () => ({ init: async () => undefined }),
      gpu: {
        requestAdapter: async () => null,
      },
      probeCanvas: canvasWithContexts({}),
    })

    expect(result.status).toBe('unsupported')
  })

  test('catches renderer initialization failure and selects the fallback UI', async () => {
    const dispose = mock(() => undefined)

    const result = await initializeGpuRenderer({
      createRenderer: () => ({
        dispose,
        init: async () => {
          throw new Error('getSupportedExtensions on null context')
        },
      }),
      gpu: null,
      probeCanvas: canvasWithContexts({ webgl2: {} }),
    })

    expect(result.status).toBe('unsupported')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('forwards powerPreference to the adapter request', async () => {
    const requestAdapter = mock(async () => ({ requestDevice: async () => ({}) }))

    const result = await initializeGpuRenderer({
      createRenderer: () => ({ init: async () => undefined }),
      gpu: { requestAdapter },
      powerPreference: 'high-performance',
    })

    expect(result.status).toBe('ready')
    // Supplying `device` makes three skip its own requestAdapter, so losing the
    // hint here means dual-GPU users silently get the integrated GPU.
    expect(requestAdapter).toHaveBeenCalledWith({
      featureLevel: 'compatibility',
      powerPreference: 'high-performance',
    })
  })

  test('omits powerPreference when the caller does not supply one', async () => {
    const requestAdapter = mock(async () => ({ requestDevice: async () => ({}) }))

    await initializeGpuRenderer({
      createRenderer: () => ({ init: async () => undefined }),
      gpu: { requestAdapter },
    })

    expect(requestAdapter).toHaveBeenCalledWith({ featureLevel: 'compatibility' })
  })

  test('destroys the owned device when the WebGPU renderer falls back to WebGL', async () => {
    const destroy = mock(() => undefined)
    const device = { destroy }

    const result = await initializeGpuRenderer({
      createRenderer: (backendParameters) =>
        backendParameters.device
          ? {
              init: async () => {
                throw new Error('WebGPU renderer init failed')
              },
            }
          : { init: async () => undefined },
      gpu: { requestAdapter: async () => ({ requestDevice: async () => device }) },
    })

    expect(result.status).toBe('ready')
    if (result.status === 'ready') expect(result.backend).toBe('webgl')
    // three never destroys a caller-supplied device, and dispose() is a no-op
    // after a failed init, so this is the only thing reclaiming it.
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  test('destroys a device that resolves after the request timed out', async () => {
    const destroy = mock(() => undefined)
    let resolveDevice: (device: unknown) => void = () => undefined

    const result = await initializeGpuRenderer({
      createRenderer: () => ({ init: async () => undefined }),
      gpu: {
        requestAdapter: async () => ({
          requestDevice: () =>
            new Promise((resolve) => {
              resolveDevice = resolve
            }),
        }),
      },
      probeCanvas: canvasWithContexts({ webgl2: {} }),
      webgpuTimeoutMs: 10,
    })

    expect(result.status).toBe('ready')
    if (result.status === 'ready') expect(result.backend).toBe('webgl')

    resolveDevice({ destroy })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(destroy).toHaveBeenCalledTimes(1)
  })

  test('reports unsupported when the probe canvas has a context but the display canvas does not', async () => {
    const dispose = mock(() => undefined)

    const result = await initializeGpuRenderer({
      createRenderer: () => ({
        dispose,
        // Chrome's live-context cap means the probe can succeed while the
        // display canvas — created with different attributes — returns null.
        init: async () => {
          throw new TypeError("Cannot read properties of null (reading 'getSupportedExtensions')")
        },
      }),
      gpu: null,
      probeCanvas: canvasWithContexts({ webgl2: {} }),
    })

    expect(result.status).toBe('unsupported')
    if (result.status === 'unsupported') expect(result.error).toBeInstanceOf(TypeError)
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('room lighting checks the granted sampled texture budget independently of samplers', () => {
    const supports = (maxSampledTexturesPerShaderStage?: number) =>
      supportsRoomProbes({
        backend: {
          device: { limits: { maxSampledTexturesPerShaderStage, maxSamplersPerShaderStage: 16 } },
        },
      })
    expect(supportsRoomProbes({})).toBe(false)
    expect(supportsRoomProbes({ backend: { device: {} } })).toBe(true)
    expect(supports()).toBe(true)
    expect(supports(16)).toBe(false)
    expect(supports(19)).toBe(false)
    expect(supports(20)).toBe(true)
    expect(supports(32)).toBe(true)
  })

  test('requests higher shader-stage texture and sampler limits up to 32 when supported', async () => {
    const requestDevice = mock(async () => ({}))
    const result = await initializeGpuRenderer({
      createRenderer: () => ({ init: async () => undefined }),
      gpu: {
        requestAdapter: async () => ({
          features: ['timestamp-query'],
          limits: {
            maxSampledTexturesPerShaderStage: 48,
            maxSamplersPerShaderStage: 48,
          },
          requestDevice,
        }),
      },
    })
    expect(result.status).toBe('ready')
    expect(requestDevice).toHaveBeenCalledWith({
      requiredFeatures: ['timestamp-query'],
      requiredLimits: {
        maxSampledTexturesPerShaderStage: 32,
        maxSamplersPerShaderStage: 32,
      },
    })
  })
})

describe('WebGPU descriptor negotiation and fallback diagnostics', () => {
  const limits = { maxSampledTexturesPerShaderStage: 24, maxSamplersPerShaderStage: 32 }
  const features = new Set([
    'chromium-experimental-test',
    'timestamp-query',
    'unknown',
    'core-features-and-limits',
  ])
  const probeCanvas = canvasWithContexts({ webgl2: {} })
  const createRenderer = () => ({ init: async () => undefined })

  test('requests only recognized features, including core features for MSAA', async () => {
    const requestDevice = mock(async () => ({}))
    await initializeGpuRenderer({
      createRenderer,
      gpu: { requestAdapter: async () => ({ features, limits, requestDevice }) },
    })
    expect(requestDevice).toHaveBeenCalledTimes(1)
    expect(requestDevice).toHaveBeenCalledWith({
      requiredLimits: limits,
      requiredFeatures: ['timestamp-query', 'core-features-and-limits'],
    })
  })

  test('retries core, limits only, then default without a spurious WebGL fallback', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      for (const failures of [1, 2, 3]) {
        const calls: unknown[] = []
        const requestDevice = async (descriptor?: unknown) => {
          calls.push(descriptor)
          if (calls.length <= failures) throw new Error('Rejected descriptor')
          return {}
        }
        const result = await initializeGpuRenderer({
          createRenderer,
          probeCanvas,
          gpu: { requestAdapter: async () => ({ features, limits, requestDevice }) },
        })
        expect(result.status === 'ready' && result.backend).toBe('webgpu')
        expect(calls).toEqual(
          [
            {
              requiredLimits: limits,
              requiredFeatures: ['timestamp-query', 'core-features-and-limits'],
            },
            { requiredLimits: limits, requiredFeatures: ['core-features-and-limits'] },
            { requiredLimits: limits },
            undefined,
          ].slice(0, failures + 1),
        )
      }
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  test('warns once per actual fallback, including Three internal fallback, never for a forced backend', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const prefix = '[viewer] WebGPU unavailable, falling back to WebGL2:'
      await initializeGpuRenderer({ createRenderer, probeCanvas, forceWebGL: true })
      expect(warn).not.toHaveBeenCalled()
      await initializeGpuRenderer({
        createRenderer,
        probeCanvas,
        gpu: { requestAdapter: async () => null },
      })
      expect(warn).toHaveBeenCalledWith(prefix, 'No WebGPU adapter or device')
      await initializeGpuRenderer({
        createRenderer: () => ({ ...createRenderer(), backend: { isWebGLBackend: true } }),
        probeCanvas,
        gpu: { requestAdapter: async () => ({ requestDevice: async () => ({}) }) },
      })
      expect(warn).toHaveBeenCalledWith(prefix, 'Three.js initialized its WebGL backend')
      await initializeGpuRenderer({
        createRenderer,
        probeCanvas,
        webgpuTimeoutMs: 5,
        gpu: { requestAdapter: () => new Promise<never>(() => {}) },
      })
      expect(warn.mock.calls[2][1].message).toContain('timed out')
      const failure = new Error('init failed')
      await initializeGpuRenderer({
        createRenderer: ({ device }) =>
          device
            ? {
                init: async () => {
                  throw failure
                },
              }
            : createRenderer(),
        probeCanvas,
        gpu: { requestAdapter: async () => ({ requestDevice: async () => ({}) }) },
      })
      expect(warn).toHaveBeenCalledWith(prefix, failure)
      expect(warn).toHaveBeenCalledTimes(4)
    } finally {
      warn.mockRestore()
    }
  })
})
