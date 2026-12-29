import { expect, test } from 'bun:test'
import {
  computeMaterialSamplerBudget,
  getMaxFragmentTextures,
  isConstrainedSamplerBackend,
  maxRoomShadowSpotsForRenderer,
} from './sampler-budget'

test('uses the active backend limit even after WebGPU initialization falls back to WebGL', () => {
  const renderer = { backend: { isWebGLBackend: true, capabilities: { maxTextures: 16 } } }
  expect(isConstrainedSamplerBackend(renderer)).toBe(true)
  expect(maxRoomShadowSpotsForRenderer(renderer)).toBe(1)
  expect(computeMaterialSamplerBudget(renderer, 8)).toBe(8)
  expect(computeMaterialSamplerBudget(renderer, 17)).toBe(0)
  expect(computeMaterialSamplerBudget(renderer, -1)).toBe(16)
  const gl = {
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    getParameter: (key: number) => (key === 0x8872 ? 24 : 0),
  }
  expect(getMaxFragmentTextures({ backend: { isWebGLBackend: true, gl } })).toBe(24)
  expect(
    getMaxFragmentTextures({ backend: { isWebGLBackend: true, state: { maxTextures: 20 } } }),
  ).toBe(20)
  expect(getMaxFragmentTextures({ backend: { isWebGLBackend: true } })).toBe(16)
  const gpu = {
    backend: {
      isWebGPUBackend: true,
      device: { limits: { maxSampledTexturesPerShaderStage: 32 } },
    },
  }
  expect(maxRoomShadowSpotsForRenderer(gpu)).toBe(3)
  expect(computeMaterialSamplerBudget(gpu, 11)).toBe(21)
  gpu.backend.device.limits.maxSampledTexturesPerShaderStage = 16
  expect(maxRoomShadowSpotsForRenderer(gpu)).toBe(1)
})
