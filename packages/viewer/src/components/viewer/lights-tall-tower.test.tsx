import { describe, expect, test } from 'bun:test'
import * as THREE from 'three'
import { rendererMaxTextureSize, resolveDirectionalShadowConfig } from './lights'

describe('tall-tower directional shadow scaling (lights.tsx)', () => {
  test('upgrades mapSize to min(4096, maxTexSize) for shadowRadius > 60 on high/ultra quality', () => {
    const cam = new THREE.OrthographicCamera(-200, 200, 200, -200, 1, 800)
    cam.updateProjectionMatrix()

    const high4k = resolveDirectionalShadowConfig({
      shadowRadius: 180,
      renderQuality: 'high',
      maxTexSize: 8192,
      cam,
    })
    expect(high4k.mapSize).toBe(4096)
    expect(high4k.bias).toBeLessThan(-0.0005)
    expect(high4k.bias).toBeGreaterThanOrEqual(-0.002)
    // Frustum 400 m / 4096 = 0.0976 m texel -> normalBias scales proportionally past 0.08 cap
    expect(high4k.normalBias).toBeCloseTo(400 / 4096, 4)

    const ultraCapped = resolveDirectionalShadowConfig({
      shadowRadius: 180,
      renderQuality: 'ultra',
      maxTexSize: 2048,
      cam,
    })
    expect(ultraCapped.mapSize).toBe(2048)
    expect(ultraCapped.normalBias).toBeCloseTo(400 / 2048, 4)

    // Respect lower daylightShadow cap (e.g. medium/low tier daylight)
    const daylightLower = resolveDirectionalShadowConfig({
      shadowRadius: 180,
      renderQuality: 'high',
      maxTexSize: 8192,
      daylightShadow: { mapSize: 1024, bias: -0.0002, normalBias: 0.08, radius: 2 },
      cam,
    })
    expect(daylightLower.mapSize).toBe(1024)

    // Medium quality does not upgrade non-daylight mapSize past 2048
    const mediumTier = resolveDirectionalShadowConfig({
      shadowRadius: 180,
      renderQuality: 'medium',
      maxTexSize: 8192,
      cam,
    })
    expect(mediumTier.mapSize).toBe(2048)

    // Ordinary residential scene (shadowRadius <= 60) keeps default 2048 & -0.0005 bias
    const houseCam = new THREE.OrthographicCamera(-20, 20, 20, -20, 1, 100)
    houseCam.updateProjectionMatrix()
    const house = resolveDirectionalShadowConfig({
      shadowRadius: 25,
      renderQuality: 'high',
      maxTexSize: 8192,
      cam: houseCam,
    })
    expect(house.mapSize).toBe(2048)
    expect(house.bias).toBe(-0.0005)
  })

  test('rendererMaxTextureSize reads WebGPU limits, WebGL capabilities, and falls back cleanly', () => {
    expect(
      rendererMaxTextureSize({ backend: { device: { limits: { maxTextureDimension2D: 8192 } } } }),
    ).toBe(8192)
    expect(rendererMaxTextureSize({ capabilities: { maxTextureSize: 4096 } })).toBe(4096)
    expect(rendererMaxTextureSize(null)).toBe(2048)
  })
})
