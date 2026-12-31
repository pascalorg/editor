import { expect, spyOn, test } from 'bun:test'
import { REVISION } from 'three'
import { WebGPURenderer } from 'three/webgpu'
import {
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
