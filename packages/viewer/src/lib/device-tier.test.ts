// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, test } from 'bun:test'
import {
  classifyDevice,
  type DeviceSignals,
  isSoftwareRenderer,
  type TierCapabilities,
  tierCapabilities,
} from './device-tier'

const desktop = (gpu: string, extra: Partial<DeviceSignals> = {}): DeviceSignals => ({
  backend: 'webgpu',
  gpu: gpu.toLowerCase(),
  fallbackAdapter: false,
  memoryGb: 8,
  cores: 8,
  touch: false,
  screenShortSide: 1080,
  mac: false,
  ...extra,
})
/** The strings as the browsers write them: adapter vendor and architecture, then the WebGL name. */
const d3d = (vendor: string, name: string) =>
  `ANGLE (${vendor}, ${name} (0x00002684) Direct3D11 vs_5_0 ps_5_0, D3D11)`
const nvidia = (name: string) => desktop(`nvidia lovelace ${d3d('NVIDIA', `NVIDIA ${name}`)}`)
const amd = (name: string) => desktop(`amd rdna-3 ${d3d('AMD', `AMD ${name}`)}`)
const intel = (name: string) => desktop(`intel xe-hpg ${d3d('Intel', `Intel(R) ${name}`)}`)
const apple = (chip: string) =>
  desktop(`apple metal-3 ANGLE (Apple, ANGLE Metal Renderer: Apple ${chip}, Unspecified Version)`, {
    mac: true,
  })
const masked = (cores: number, gpu = 'apple metal-3 Apple GPU') =>
  desktop(gpu, { mac: true, cores, memoryGb: undefined })

const TIERS = {
  ultra: {
    nvidia: [
      'GeForce RTX 3070',
      'GeForce RTX 3080',
      'GeForce RTX 3090 Ti',
      'GeForce RTX 4070 SUPER',
      'GeForce RTX 4080',
      'GeForce RTX 4090',
      'GeForce RTX 5060',
      'GeForce RTX 5070 Ti',
      'GeForce RTX 5090',
      'GeForce RTX 4090 Laptop GPU',
      'GeForce RTX 3080 Laptop GPU',
      'RTX A4000',
      'RTX A6000',
      'RTX 4000 SFF Ada Generation',
      'RTX 5000 Ada Generation',
      'RTX 6000 Ada Generation',
      'RTX PRO 6000 Blackwell Workstation Edition',
    ],
    amd: [
      'Radeon RX 6800',
      'Radeon RX 6800 XT',
      'Radeon RX 6950 XT',
      'Radeon RX 7800 XT',
      'Radeon RX 7900 XTX',
      'Radeon RX 9070 XT',
      'Radeon PRO W7800',
      'Radeon(TM) PRO W7900',
    ],
    intel: [],
    apple: ['M1 Max', 'M1 Ultra', 'M2 Max', 'M3 Ultra', 'M4 Pro', 'M4 Max', 'M5 Pro', 'M10 Max'],
  },
  high: {
    nvidia: [
      'GeForce RTX 2060',
      'GeForce RTX 2080 Ti',
      'GeForce RTX 3050',
      'GeForce RTX 3060 Ti',
      'GeForce RTX 4050 Laptop GPU',
      'GeForce RTX 4060',
      'GeForce RTX 5050',
      'GeForce RTX 3070 Ti Laptop GPU',
      'GeForce RTX 4070 Laptop GPU',
      'GeForce RTX 5060 Laptop GPU',
      'GeForce GTX 1660 Ti',
      'GeForce GTX 1660 SUPER',
      'GeForce GTX 1070',
      'GeForce GTX 1080 Ti',
      'RTX A2000 12GB',
      'RTX 2000 Ada Generation',
      'Quadro RTX 4000',
      'Quadro RTX 6000',
      'TITAN RTX',
    ],
    amd: [
      'Radeon RX 5700 XT',
      'Radeon RX 6600',
      'Radeon RX 6750 XT',
      'Radeon RX 6800M',
      'Radeon RX 6800S',
      'Radeon RX 7600',
      'Radeon RX 7700 XT',
      'Radeon RX 9060 XT',
      'Radeon RX Vega 64',
      'Radeon Pro 5500M',
      'Radeon VII',
    ],
    intel: ['Arc(TM) A750 Graphics', 'Arc(TM) A770 Graphics', 'Arc(TM) B580 Graphics'],
    apple: ['M1 Pro', 'M2 Pro', 'M3 Pro', 'M3', 'M4', 'M5', 'M10'],
  },
  medium: {
    nvidia: [
      'GeForce GTX 960',
      'GeForce GTX 1050',
      'GeForce GTX 1050 Ti',
      'GeForce GTX 1060 6GB',
      'GeForce GTX 1650 SUPER',
      'GeForce GTX 1660',
      'GeForce GT 1030',
      'GeForce MX450',
      'Quadro P400',
      'Quadro P1000',
    ],
    amd: [
      'Radeon RX 550',
      'Radeon (TM) RX 580',
      'Radeon RX 590',
      'Radeon RX 6500 XT',
      'Radeon Pro 560X',
      'Radeon(TM) Graphics',
      'Radeon(TM) RX Vega 11 Graphics',
      'Radeon(TM) 780M Graphics',
    ],
    intel: [
      'Iris(R) Xe Graphics',
      'Arc(TM) Graphics',
      'Arc(TM) 140V GPU (16GB)',
      'Arc(TM) A380 Graphics',
      'Arc(TM) A580 Graphics',
    ],
    apple: ['M1', 'M2'],
  },
  low: {
    nvidia: [],
    amd: [],
    intel: ['HD Graphics 520', 'UHD Graphics 620', 'UHD Graphics 630'],
    apple: [],
  },
} as const

describe('device quality tier', () => {
  for (const [tier, families] of Object.entries(TIERS)) {
    const named = [
      ...families.nvidia.map((name) => [name, nvidia(name)] as const),
      ...families.amd.map((name) => [name, amd(name)] as const),
      ...families.intel.map((name) => [name, intel(name)] as const),
      ...families.apple.map((name) => [`Apple ${name}`, apple(name)] as const),
    ]
    test(`${tier}: every named GPU of the tier`, () => {
      const got = named.map(([name, signals]) => [name, classifyDevice(signals)])
      expect(got).toEqual(named.map(([name]) => [name, tier]))
    })
  }

  test('Low whatever the GPU: no WebGPU, software rendering, 4 GB, phones', () => {
    const best = nvidia('GeForce RTX 4090')
    expect(classifyDevice({ ...best, backend: 'webgl' })).toBe('low')
    expect(classifyDevice({ ...best, fallbackAdapter: true })).toBe('low')
    expect(classifyDevice({ ...best, memoryGb: 4 })).toBe('low')
    expect(classifyDevice(desktop('Google SwiftShader'))).toBe('low')
    expect(classifyDevice(desktop('intel gen-9'))).toBe('low')
    expect(classifyDevice(desktop('apple gpu', { touch: true, screenShortSide: 393 }))).toBe('low')
  })

  test('Medium on a tablet, however many cores it has, and on the unknown', () => {
    const ipad = { ...masked(16), touch: true, screenShortSide: 820 }
    expect(classifyDevice(ipad)).toBe('medium')
    expect(classifyDevice({ ...apple('M4 Max'), touch: true, screenShortSide: 1024 })).toBe(
      'medium',
    )
    expect(classifyDevice(desktop('qualcomm adreno x1-85'))).toBe('medium')
    expect(classifyDevice(desktop(''))).toBe('medium')
  })

  test('Ultra needs 8 GB and High 6, where the browser tells', () => {
    const at = (signals: DeviceSignals, memoryGb?: number) =>
      classifyDevice({ ...signals, memoryGb })
    const [ultra, high] = [nvidia('GeForce RTX 4090'), nvidia('GeForce RTX 4060')]
    expect([undefined, 32, 8, 6, 5].map((gb) => at(ultra, gb))).toEqual([
      'ultra',
      'ultra',
      'ultra',
      'high',
      'medium',
    ])
    expect([undefined, 8, 6, 5].map((gb) => at(high, gb))).toEqual([
      'high',
      'high',
      'high',
      'medium',
    ])
    expect(at(intel('UHD Graphics 630'), 5)).toBe('low')
  })

  test('Ultra needs a device that binds its textures; without them the same GPU is High', () => {
    const gpus = [nvidia('GeForce RTX 4090'), apple('M5 Pro'), masked(16)]
    const at = (sampledTextures?: number) =>
      gpus.map((signals) => classifyDevice({ ...signals, sampledTextures }))
    expect(at(16)).toEqual(['high', 'high', 'high'])
    expect(at(32)).toEqual(['ultra', 'ultra', 'ultra'])
    expect(at()).toEqual(['ultra', 'ultra', 'ultra'])
    // Nothing else depends on them.
    expect(classifyDevice({ ...apple('M1'), sampledTextures: 16 })).toBe('medium')
  })

  test('a Mac whose chip the browser hides goes by its cores', () => {
    expect([8, 10, 12, 14, 16, 24].map((cores) => classifyDevice(masked(cores)))).toEqual([
      'medium',
      'high',
      'high',
      'ultra',
      'ultra',
      'ultra',
    ])
    // Firefox names every chip an M1.
    const firefox = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1), or similar'
    expect([8, 12, 16].map((cores) => classifyDevice(masked(cores, firefox)))).toEqual([
      'medium',
      'high',
      'ultra',
    ])
    // The cores say nothing about another machine, nor about a chip that is named.
    expect(classifyDevice(desktop('', { cores: 32 }))).toBe('medium')
    expect(classifyDevice({ ...apple('M2 Pro'), cores: 16 })).toBe('high')
  })

  test('the names Firefox gives to a whole range of cards are High, never Ultra', () => {
    for (const name of [
      'ANGLE (NVIDIA, NVIDIA GeForce GTX 980 Direct3D11 vs_5_0 ps_5_0), or similar',
      'NVIDIA GeForce GTX 980, or similar',
      'AMD Radeon R9 200 Series, or similar',
    ])
      expect([name, classifyDevice(desktop(name, { memoryGb: undefined }))]).toEqual([name, 'high'])
  })

  test('a hybrid laptop goes by its discrete adapter when WebGL names the integrated GPU', () => {
    const webgl = d3d('Intel', 'Intel(R) UHD Graphics 630')
    expect(classifyDevice(desktop(`nvidia ampere ${webgl}`))).toBe('high')
  })

  test('software renderers are told apart from GPUs (their frame rate is capped)', () => {
    expect(isSoftwareRenderer(desktop('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))'))).toBe(
      true,
    )
    expect(isSoftwareRenderer(desktop('llvmpipe (LLVM 17.0.6, 256 bits)'))).toBe(true)
    expect(isSoftwareRenderer(desktop('', { fallbackAdapter: true }))).toBe(true)
    expect(isSoftwareRenderer(desktop('ANGLE Metal Renderer: Apple M2 Pro'))).toBe(false)
    expect(isSoftwareRenderer(desktop('NVIDIA GeForce RTX 3070', { backend: 'webgl' }))).toBe(false)
  })
})

test('the capability matrix: polish from Medium and High on, heavy passes on Ultra alone', () => {
  const matrix: Record<keyof TierCapabilities, string> = {
    microTile: 'medium high ultra',
    interiorParallax: 'medium high ultra',
    weathering: 'high ultra',
    walkthroughLens: 'high ultra',
    volumetricClouds: 'high ultra',
    csm: 'ultra',
    sdfGi: 'ultra',
    ultraAoSvgf: 'ultra',
    ssrHybrid: 'ultra',
    volumetricGodrays: 'ultra',
  }
  const tiers = ['low', 'medium', 'high', 'ultra'] as const
  for (const tier of tiers)
    expect(tierCapabilities(tier)).toEqual(
      Object.fromEntries(
        Object.entries(matrix).map(([name, on]) => [name, on.split(' ').includes(tier)]),
      ) as unknown as TierCapabilities,
    )
})
