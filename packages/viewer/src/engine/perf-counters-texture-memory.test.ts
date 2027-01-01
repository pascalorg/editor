import { describe, expect, spyOn, test } from 'bun:test'
import { HalfFloatType, RenderTarget, Scene, Texture } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { createRecordedRenderer } from './__tests__/gpu-recorder'
import { gpuTextureBytes } from './gpu-texture-memory'
import { EnginePerfCollector } from './perf-counters'

const DEMAND = {} as Parameters<EnginePerfCollector['snapshot']>[2]
/** 2048 x 2048 rgba8 with its twelve mips. */
const LOADED = Array.from({ length: 12 }, (_, level) => (2048 >> level) ** 2 * 4).reduce(
  (sum, bytes) => sum + bytes,
)

async function hud() {
  const { renderer } = await createRecordedRenderer()
  // The mips are allocated with the texture. What is written to them does not count.
  renderer.backend.generateMipmaps = () => {}
  const scene = new Scene()
  const perf = new EnginePerfCollector()
  perf.recordFrame(0, 0, scene)
  const read = () => perf.snapshot(renderer, scene, DEMAND)
  return { renderer, scene, perf, read, memory: renderer.info.memory }
}

describe('texture memory of the perf counters', () => {
  test('an image counts at its loaded size, though three sized its one-texel placeholder', async () => {
    const { renderer, read, memory } = await hud()
    const map = new Texture()
    // What binding the texture does, before and after its image has loaded.
    renderer.initTexture(map)
    const before = read()
    expect(memory.texturesSize).toBe(4)

    map.image = { width: 2048, height: 2048, complete: true }
    map.needsUpdate = true
    renderer.initTexture(map)
    expect(memory.texturesSize).toBe(4)
    const after = read()
    expect(memory.texturesSize).toBe(LOADED)
    expect(after.gpuBytes - before.gpuBytes).toBe(LOADED - 4)
    expect(after.gpuBytes).toBe(memory.total)
    expect(after.textures).toBe(before.textures)

    // Reading again adds nothing, and a disposal takes off what was added.
    expect(read().gpuBytes).toBe(after.gpuBytes)
    map.dispose()
    expect(memory.texturesSize).toBe(0)
  })

  test('a multisampled target counts all its samples', async () => {
    const { renderer, read, memory } = await hud()
    const target = new RenderTarget(1440, 810, { samples: 4, type: HalfFloatType })
    target.texture.generateMipmaps = false
    const base = read().gpuBytes
    renderer.initRenderTarget(target)
    expect(memory.total - base).toBeLessThan(1440 * 810 * (8 + 4 * 8 + 4 * 4))
    expect(read().gpuBytes - base).toBe(1440 * 810 * (8 + 4 * 8 + 4 * 4))
    target.dispose()
    expect(memory.total).toBe(base)
  })

  test('frames visit the textures twice a second, and only while the HUD is shown', async () => {
    const { renderer, scene, perf } = await hud()
    renderer.initTexture(new Texture())
    const textures = (renderer as unknown as { _textures: { _tracked: Iterable<unknown> } })
      ._textures
    const tracked = textures._tracked
    let visits = 0
    textures._tracked = {
      [Symbol.iterator]() {
        visits++
        return tracked[Symbol.iterator]()
      },
    }
    const walks = () => {
      const count = visits
      visits = 0
      return count
    }
    let clock = 0
    const now = spyOn(performance, 'now').mockImplementation(() => clock)
    const second = () => {
      for (let i = 0; i < 64; i++) {
        clock += 1000 / 64
        perf.beforeRender(renderer)
        perf.afterRender(renderer, 1)
        perf.recordFrame(1 / 64, 1, scene)
      }
    }
    second()
    expect(walks()).toBe(0)
    renderer.info.autoReset = false
    second()
    expect(walks()).toBe(2)
    second()
    expect(walks()).toBe(2)
    now.mockRestore()
    perf.dispose()
  })

  test('leaves a renderer without those internals as it is', () => {
    const memory = { geometries: 1, textures: 2, total: 1234 }
    const renderer = { info: { autoReset: false, memory } } as unknown as WebGPURenderer
    const scene = new Scene()
    const perf = new EnginePerfCollector()
    perf.recordFrame(0.1, 1, scene)
    perf.afterRender(renderer, 1)
    expect(perf.snapshot(renderer, scene, DEMAND).gpuBytes).toBe(1234)
    perf.dispose()
  })
})

const texture = (format: string, size: number, extra: object = {}) =>
  gpuTextureBytes({
    format,
    width: size,
    height: size,
    depthOrArrayLayers: 1,
    mipLevelCount: 1,
    sampleCount: 1,
    ...extra,
  })

test.each([
  ['r8unorm', 1],
  ['rg16float', 4],
  ['bgra8unorm-srgb', 4],
  ['rgba16float', 8],
  ['rgba32float', 16],
  ['rg11b10ufloat', 4],
  ['rgb10a2unorm', 4],
  ['depth24plus', 4],
  ['depth16unorm', 2],
  ['bc1-rgba-unorm', 0.5],
  ['bc7-rgba-unorm-srgb', 1],
  ['etc2-rgb8a1unorm', 0.5],
  ['etc2-rgba8unorm', 1],
  ['eac-r11unorm', 0.5],
  ['eac-rg11unorm', 1],
  ['astc-4x4-unorm', 1],
  ['astc-8x8-unorm-srgb', 0.25],
])('%s holds %d bytes a texel', (format, bytes) => {
  expect(texture(format, 64)).toBe(64 * 64 * bytes)
})

test('mips stop at one block, layers repeat and the depth of a volume halves', () => {
  expect(texture('bc7-rgba-unorm', 16, { mipLevelCount: 5 })).toBe((16 + 4 + 1 + 1 + 1) * 16)
  expect(texture('rgba8unorm', 4, { mipLevelCount: 3, depthOrArrayLayers: 6 })).toBe(
    (16 + 4 + 1) * 6 * 4,
  )
  expect(texture('r8unorm', 4, { mipLevelCount: 3, depthOrArrayLayers: 4, dimension: '3d' })).toBe(
    64 + 8 + 1,
  )
})
