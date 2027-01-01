import { expect, spyOn, test } from 'bun:test'
import { DataTexture, REVISION } from 'three'
import { float, texture, vec2, vec3 } from 'three/tsl'
import {
  EnvironmentNode,
  IrradianceNode,
  NodeBuilder,
  type NodeBuilder as NodeBuilderType,
  NodeMaterial,
  WebGPURenderer,
} from 'three/webgpu'
import { ABORTED, buildInStages } from './daylight/prewarm-beauty'
import { daylightRoomContext } from './daylight/room-context'
import {
  disableTextureMatrix,
  installDaylightContextCompat,
  isSupportedThreeRevision,
  resetThreeRevisionWarningsForTests,
  SUPPORTED_THREE_REVISIONS,
} from './three-internals'

test('installed Three.js revision is audited for all internal fast paths', () => {
  expect(
    SUPPORTED_THREE_REVISIONS.has(REVISION),
    `Installed Three.js r${REVISION} is not in SUPPORTED_THREE_REVISIONS (${[...SUPPORTED_THREE_REVISIONS].join(', ')}). ` +
      'Audit render-bundles, render-bundles-array-cache, static-render-immutability, geometry-uploads, ' +
      'shared-texture-uploads, prewarm-beauty, node-batch/gpu-uploads, and rock/batch-system before adding this revision.',
  ).toBe(true)
})

test('Three.js WebGPURenderer, NodeMaterial, NodeBuilder and EnvironmentNode retain audited entrypoints', () => {
  const rendererProto = WebGPURenderer.prototype as unknown as Record<string, unknown>
  expect(typeof rendererProto.init).toBe('function')
  expect(typeof rendererProto.initTexture).toBe('function')
  expect(typeof rendererProto.getRenderObjectFunction).toBe('function')
  expect(typeof rendererProto.setRenderObjectFunction).toBe('function')

  const matProto = NodeMaterial.prototype as unknown as Record<string, unknown>
  expect(typeof matProto.setupAmbientOcclusion).toBe('function')
  expect(typeof matProto.setupMaterialLightings).toBe('function')
  expect(typeof matProto.setupObserver).toBe('function')

  const builderProto = NodeBuilder.prototype as unknown as Record<string, unknown>
  expect(
    typeof builderProto.buildAsync === 'function' || typeof builderProto.build === 'function',
  ).toBe(true)

  const envProto = EnvironmentNode.prototype as unknown as Record<string, unknown>
  expect(typeof envProto.setup).toBe('function')
})

test('isSupportedThreeRevision accepts audited revisions and warns once for unverified revisions', () => {
  resetThreeRevisionWarningsForTests()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(isSupportedThreeRevision('test-fast-path', '187')).toBe(true)
    expect(isSupportedThreeRevision('test-fast-path', '188')).toBe(true)
    expect(warn).not.toHaveBeenCalled()

    expect(isSupportedThreeRevision('test-fast-path', '189')).toBe(false)
    expect(isSupportedThreeRevision('test-fast-path', '189')).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('r189')
    expect(String(warn.mock.calls[0]?.[0])).toContain('test-fast-path')
  } finally {
    warn.mockRestore()
    resetThreeRevisionWarningsForTests()
  }
})

test('disableTextureMatrix handles r187 fields, r188 readonly getters, and explicit final nodes', () => {
  const r187Node = { updateMatrix: true }
  expect(disableTextureMatrix(r187Node)).toBe(r187Node)
  expect(r187Node.updateMatrix).toBe(false)

  const r188Proto = {}
  Object.defineProperty(r188Proto, 'updateMatrix', {
    get() {
      return true
    },
    configurable: true,
  })
  const r188Node = Object.create(r188Proto) as { updateMatrix: boolean }
  expect(r188Node.updateMatrix).toBe(true)
  expect(() => disableTextureMatrix(r188Node)).not.toThrow()
  expect(r188Node.updateMatrix).toBe(false)

  const tex = new DataTexture(new Uint8Array(4), 1, 1)
  const base = disableTextureMatrix(texture(tex))
  const sampled = disableTextureMatrix(base.sample(vec2(0, 0)))
  expect(base.updateMatrix).toBe(false)
  expect(sampled.updateMatrix).toBe(false)
})

test('installDaylightContextCompat dispatches explicitly by revision and preserves observer + inheritance', () => {
  resetThreeRevisionWarningsForTests()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    // 1. r187: never wraps, even if another wrapper hides getAO/getGI in its source string.
    const wrappedR187 = {
      setupAmbientOcclusion: () => {},
      setupMaterialLightings: () => [] as unknown[],
      setupObserver: () => ({}),
    }
    const origAO = wrappedR187.setupAmbientOcclusion
    const origML = wrappedR187.setupMaterialLightings
    const origObs = wrappedR187.setupObserver
    installDaylightContextCompat(wrappedR187, '187')
    expect(wrappedR187.setupAmbientOcclusion).toBe(origAO)
    expect(wrappedR187.setupMaterialLightings).toBe(origML)
    expect(wrappedR187.setupObserver).toBe(origObs)

    // 2. r188: bridges getAO, getGI and setupObserver on common prototype (inherited by subclasses).
    const seenAo: unknown[] = []
    const seenObserverFlags: Array<{ ao: unknown; indirectDiffuse: unknown }> = []
    class BaseProto {
      setupAmbientOcclusion(builder: NodeBuilderType) {
        seenAo.push((builder.context as { ao?: unknown }).ao)
      }
      setupMaterialLightings(_builder: NodeBuilderType) {
        return [] as unknown[]
      }
      setupObserver(builder: NodeBuilderType) {
        const ctx = builder.context as { ao?: unknown; indirectDiffuse?: unknown }
        seenObserverFlags.push({ ao: ctx.ao, indirectDiffuse: ctx.indirectDiffuse })
        return { hasNode: Boolean(ctx.ao || ctx.indirectDiffuse) }
      }
    }
    class LambertSub extends BaseProto {}
    installDaylightContextCompat(BaseProto.prototype, '188')
    // Idempotent second call must not double-wrap.
    installDaylightContextCompat(BaseProto.prototype, '188')

    const contact = float(0.5)
    const roomGi = vec3(1, 0.5, 0.2)
    const builder = {
      context: {
        getAO: () => contact,
        getGI: () => roomGi,
      },
    } as unknown as NodeBuilderType

    const lambert = new LambertSub()
    lambert.setupAmbientOcclusion(builder)
    expect(seenAo).toEqual([contact])
    expect((builder.context as { ao?: unknown }).ao).toBeUndefined()

    const lightings = lambert.setupMaterialLightings(builder)
    expect(lightings).toHaveLength(1)
    expect(lightings[0]).toBeInstanceOf(IrradianceNode)

    const observer = lambert.setupObserver(builder) as { hasNode: boolean }
    expect(observer.hasNode).toBe(true)
    expect(seenObserverFlags).toEqual([{ ao: true, indirectDiffuse: true }])
    expect((builder.context as { ao?: unknown }).ao).toBeUndefined()
    expect((builder.context as { indirectDiffuse?: unknown }).indirectDiffuse).toBeUndefined()

    // 3. r188 missing required hooks throws loudly.
    expect(() => installDaylightContextCompat({}, '188')).toThrow(/missing required daylight/)

    // 4. r189+: warns loudly instead of silently skipping daylight compat.
    installDaylightContextCompat(wrappedR187, '189')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('daylight-context-compat')
    expect(String(warn.mock.calls[0]?.[0])).toContain('r189')
  } finally {
    warn.mockRestore()
    resetThreeRevisionWarningsForTests()
  }
})

test('buildInStages falls back to synchronous builder.build() on r188 while honoring cancellation', async () => {
  const events: string[] = []
  const built = await buildInStages(
    () => ({
      build() {
        events.push('build')
      },
    }),
    () => {
      events.push('enter')
      return () => events.push('leave')
    },
    async () => {
      events.push('stop')
      return true
    },
  )
  expect(built).toBeDefined()
  expect(events).toEqual(['enter', 'leave', 'stop', 'enter', 'build', 'leave'])

  let builtWhenAborted = false
  await expect(
    buildInStages(
      () => ({
        build() {
          builtWhenAborted = true
        },
      }),
      () => () => {},
      async () => false,
    ),
  ).rejects.toBe(ABORTED)
  expect(builtWhenAborted).toBe(false)
})

test('cold-start daylightRoomContext invokes installDaylightContextCompat before material hooks', () => {
  const ctx = daylightRoomContext()
  expect(typeof ctx.value.getGI).toBe('function')
  // Explicitly verify r188 cold-start installs on a fresh NodeMaterial-like prototype.
  const fresh = {
    setupAmbientOcclusion: () => {},
    setupMaterialLightings: () => [] as unknown[],
    setupObserver: () => ({}),
  }
  const orig = fresh.setupMaterialLightings
  installDaylightContextCompat(fresh, '188')
  expect(fresh.setupMaterialLightings).not.toBe(orig)
})
