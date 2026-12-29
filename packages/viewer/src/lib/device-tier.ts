import type { RenderQuality } from '../store/use-viewer'
import { ULTRA_SAMPLED_TEXTURES } from './daylight/sampler-budget'

/** What the browser tells us about the device: capabilities, never measured frame rate. */
export type DeviceSignals = {
  backend: 'webgpu' | 'webgl'
  /** GPU identity: WebGPU adapter info plus the WebGL renderer string, lower-cased. */
  gpu: string
  /** WebGPU fell back to a software adapter. */
  fallbackAdapter: boolean
  /** `navigator.deviceMemory` in GB (Chromium only, capped at 8). */
  memoryGb?: number
  cores?: number
  /** A phone or tablet: coarse primary pointer, or an iPad passing as a Mac. */
  touch: boolean
  /** The screen's short side in CSS px. */
  screenShortSide: number
  mac: boolean
  /** `maxSampledTexturesPerShaderStage` of the WebGPU device, not of its adapter. */
  sampledTextures?: number
}

const SOFTWARE = /swiftshader|llvmpipe|softpipe|software|basic render/
// Every model number is read behind its family's name: ANGLE strings also carry device ids and
// shader models. Patterns see the string without its (R) and (TM).
/** RTX 3070 / 4070 / 5060 and up, RTX A4000 / 4000 Ada and up, RX 6800 / 7800 / 9070 and up. */
const HIGH_END =
  /\brtx (30[789]0|40[789]0|50[6-9]0|a[456]\d00|[456]\d\d0 (sff )?ada|pro [456]\d00)|\brx (6[89][05]0|7[89]00|9070)(?![\dms])|\bradeon pro w7[89]00/
/** A laptop's chip is a class below the desktop card of the same number: only its x80 and x90 count. */
const LAPTOP = /laptop|mobile|max-q/
const LAPTOP_HIGH_END = /\brtx \d0[89]0/
/** Discrete GPUs too old or too small for High. Firefox calls every recent GeForce a "GTX 980, or similar". */
const ENTRY =
  /\bgtx\b(?! (1660 (ti|super)|10[78]0|980\b.*or similar))|geforce (mx|gt) ?\d|quadro (p(\d{3}|1000)\b|[kmt]\d)|\brx (4[5-8]0\b|5[5-9]0\b|5[35]00|6[345][05]0|vega (\d|1\d)\b)|radeon pro [45]\d\dx?\b/
const DISCRETE = /nvidia|geforce|quadro|radeon (rx|pro|r9|vii)|\barc (a7|b5)\d\d/
const OLD_INTEL = /intel.*(hd graphics|uhd graphics)|gen-(7|8|9)\b/
/** The chip Chromium names. Firefox calls every one of them an "Apple M1, or similar". */
const APPLE_CHIP = /apple m(\d+)(?!\d|.*or similar)(?: (pro|max|ultra))?/

/**
 * The quality tier a device starts on, from what it is rather than how fast it ran a frame:
 * - Low: no WebGPU, software rendering, 4 GB or less, phones, older Intel integrated graphics.
 * - Ultra: high-end discrete GPUs, Apple Max/Ultra, and Apple Pro from M4 on, with 8 GB or more.
 * - High: other discrete GPUs, older Apple Pro (M1–M3), and base Apple chips from the M3 on, with 6 GB or more.
 * - Medium: tablets, entry-level discrete and other integrated GPUs, M1/M2, anything unrecognized.
 *
 * Ultra also takes more textures than WebGPU promises: a device without them starts on High.
 *
 * `memoryGb` is unknown outside Chromium, and does not count against a device then.
 */
export function classifyDevice(signals: DeviceSignals): RenderQuality {
  const { memoryGb = Number.POSITIVE_INFINITY, sampledTextures = Number.POSITIVE_INFINITY } =
    signals
  if (signals.backend === 'webgl' || isSoftwareRenderer(signals)) return 'low'
  if (memoryGb <= 4) return 'low'
  if (signals.touch) return signals.screenShortSide < 600 ? 'low' : 'medium'
  const tier = gpuTier(signals)
  if (tier === 'ultra' && memoryGb < 8) return memoryGb < 6 ? 'medium' : 'high'
  if (tier === 'ultra' && sampledTextures < ULTRA_SAMPLED_TEXTURES) return 'high'
  return tier === 'high' && memoryGb < 6 ? 'medium' : tier
}

function gpuTier({ gpu: name, mac, cores = 0 }: DeviceSignals): RenderQuality {
  const gpu = name.replace(/\((r|tm)\)/g, ' ').replace(/\s+/g, ' ')
  if (HIGH_END.test(gpu) && (!LAPTOP.test(gpu) || LAPTOP_HIGH_END.test(gpu))) return 'ultra'
  if (ENTRY.test(gpu)) return 'medium'
  // Before Intel: on a hybrid laptop the WebGL probe can name the integrated GPU instead.
  if (DISCRETE.test(gpu)) return 'high'
  if (OLD_INTEL.test(gpu) && !/iris|arc/.test(gpu)) return 'low'
  const chip = APPLE_CHIP.exec(gpu)
  if (chip) {
    const gen = Number(chip[1])
    if (chip[2] === 'max' || chip[2] === 'ultra' || (chip[2] === 'pro' && gen >= 4)) return 'ultra'
    return chip[2] === 'pro' || gen >= 3 ? 'high' : 'medium'
  }
  // The browser hides the chip, so its cores stand in for it. Safari reports 8 at most: it gets
  // Medium on every Mac.
  if (mac && /apple/.test(gpu)) return cores >= 14 ? 'ultra' : cores >= 10 ? 'high' : 'medium'
  return 'medium'
}

/** The features a quality tier draws, beyond the three tiers the lighting systems know. */
export interface TierCapabilities {
  /** Per-tile tilt and sheen of floors and walls. No sampler. */
  readonly microTile: boolean
  /** Rooms in perspective behind the panes. No sampler. */
  readonly interiorParallax: boolean
  /** Worn edges, grime and dust on hard surfaces. No sampler. */
  readonly weathering: boolean
  /** The curve of a wide angle, on foot and at the wheel. No pass. */
  readonly walkthroughLens: boolean
  readonly volumetricClouds: boolean
  /** Three shadow cascades. */
  readonly csm: boolean
  readonly sdfGi: boolean
  readonly ultraAoSvgf: boolean
  readonly ssrHybrid: boolean
  readonly volumetricGodrays: boolean
}

const LOW: TierCapabilities = {
  microTile: false,
  interiorParallax: false,
  weathering: false,
  walkthroughLens: false,
  volumetricClouds: false,
  csm: false,
  sdfGi: false,
  ultraAoSvgf: false,
  ssrHybrid: false,
  volumetricGodrays: false,
}
const MEDIUM: TierCapabilities = { ...LOW, microTile: true, interiorParallax: true }
const HIGH: TierCapabilities = {
  ...MEDIUM,
  weathering: true,
  walkthroughLens: true,
  volumetricClouds: true,
}
const ULTRA: TierCapabilities = {
  ...HIGH,
  csm: true,
  sdfGi: true,
  ultraAoSvgf: true,
  ssrHybrid: true,
  volumetricGodrays: true,
}
const CAPABILITIES: Record<RenderQuality, TierCapabilities> = {
  low: LOW,
  medium: MEDIUM,
  high: HIGH,
  ultra: ULTRA,
}

/** What a tier draws. High takes all that costs next to nothing; the heavy passes are Ultra's. */
export function tierCapabilities(quality: RenderQuality): TierCapabilities {
  return CAPABILITIES[quality]
}

/** Rendering on the CPU (a software adapter or rasterizer): every frame competes with the app. */
export function isSoftwareRenderer(signals: DeviceSignals): boolean {
  return signals.fallbackAdapter || SOFTWARE.test(signals.gpu)
}

/**
 * A software renderer can't reach the usual cadence, and chasing it starves the app of the CPU it
 * rasterizes on: frames are capped lower there.
 */
export const SOFTWARE_MAX_FPS = 20

type AdapterInfo = { vendor?: string; architecture?: string; description?: string; device?: string }

/** The device's signals, read once the renderer is up (its backend and WebGPU device). */
export function readDeviceSignals(backend: 'webgpu' | 'webgl', device?: unknown): DeviceSignals {
  const { adapterInfo: info, limits } = (device ?? {}) as {
    adapterInfo?: AdapterInfo & { isFallbackAdapter?: boolean }
    limits?: { maxSampledTexturesPerShaderStage?: number }
  }
  const nav = navigator as Navigator & { deviceMemory?: number }
  const mac = /mac/i.test(nav.platform || nav.userAgent)
  const touch =
    window.matchMedia?.('(pointer: coarse)').matches === true || (mac && nav.maxTouchPoints > 1)
  return {
    backend,
    gpu: [info?.vendor, info?.architecture, info?.device, info?.description, webglRenderer()]
      .filter(Boolean)
      .join(' ')
      .toLowerCase(),
    fallbackAdapter: info?.isFallbackAdapter === true,
    memoryGb: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : undefined,
    cores: nav.hardwareConcurrency || undefined,
    touch,
    screenShortSide: Math.min(window.screen?.width ?? 0, window.screen?.height ?? 0),
    mac,
    sampledTextures: limits?.maxSampledTexturesPerShaderStage,
  }
}

/** The WebGL renderer string (the GPU model on Chromium; masked on Safari and Firefox). */
function webglRenderer(): string {
  try {
    const gl = document.createElement('canvas').getContext('webgl2')
    if (!gl) return ''
    const debug = gl.getExtension('WEBGL_debug_renderer_info')
    const name = String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER))
    gl.getExtension('WEBGL_lose_context')?.loseContext()
    return name
  } catch {
    return ''
  }
}
