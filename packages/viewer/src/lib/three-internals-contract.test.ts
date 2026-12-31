import { expect, spyOn, test } from 'bun:test'
import { REVISION } from 'three'
import { float, vec3 } from 'three/tsl'
import { IrradianceNode, type NodeBuilder, WebGPURenderer } from 'three/webgpu'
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

test('Three.js WebGPURenderer retains the internal entrypoints used by our fast paths', () => {
  const proto = WebGPURenderer.prototype as unknown as Record<string, unknown>
  expect(typeof proto.init).toBe('function')
  expect(typeof proto.initTexture).toBe('function')
  expect(typeof proto.getRenderObjectFunction).toBe('function')
  expect(typeof proto.setRenderObjectFunction).toBe('function')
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

test('disableTextureMatrix handles both r187 writable fields and r188 readonly getters', () => {
  const r187Node = { updateMatrix: true }
  disableTextureMatrix(r187Node)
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
})

test('installDaylightContextCompat bridges r188 getAO/getGI without double-applying on r187', () => {
  const seenAo: unknown[] = []
  const r188Proto = {
    setupAmbientOcclusion(builder: NodeBuilder) {
      seenAo.push((builder.context as { ao?: unknown }).ao)
    },
    setupMaterialLightings(_builder: NodeBuilder) {
      return [] as unknown[]
    },
  }
  installDaylightContextCompat(r188Proto)

  const contact = float(0.5)
  const roomGi = vec3(1, 0.5, 0.2)
  const builder = {
    context: {
      getAO: () => contact,
      getGI: () => roomGi,
    },
  } as unknown as NodeBuilder

  r188Proto.setupAmbientOcclusion(builder)
  expect(seenAo).toEqual([contact])
  expect((builder.context as { ao?: unknown }).ao).toBeUndefined()

  const lightings = r188Proto.setupMaterialLightings(builder)
  expect(lightings).toHaveLength(1)
  expect(lightings[0]).toBeInstanceOf(IrradianceNode)

  // r187-style methods already referencing getAO / getGI must not be wrapped.
  const r187SetupAO = (b: NodeBuilder) => (b.context as { getAO?: () => unknown }).getAO?.()
  const r187MaterialLightings = (b: NodeBuilder) => [
    (b.context as { getGI?: () => unknown }).getGI?.(),
  ]
  const r187Proto = {
    setupAmbientOcclusion: r187SetupAO,
    setupMaterialLightings: r187MaterialLightings,
  }
  installDaylightContextCompat(r187Proto)
  expect(r187Proto.setupAmbientOcclusion).toBe(r187SetupAO)
  expect(r187Proto.setupMaterialLightings).toBe(r187MaterialLightings)
})
