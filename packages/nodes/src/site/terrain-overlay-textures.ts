import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  NoColorSpace,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
} from 'three'

export interface TerrainGenFogOverlay {
  /** Compact linear (`NoColorSpace`) RGBA DataTexture whose R channel stores terrain-coupled valley fog weight `[0..1]`. */
  fogMaskTexture: DataTexture
  fogColorHex?: string
  sunScatterHex?: string
  sunDirection?: readonly [number, number, number]
  /** Overall mist intensity `[0..1]` (default 0.45). */
  intensity?: number
  /** Camera distance where valley mist begins fading in (metres, default 24). */
  startDistanceM?: number
  /** Camera distance where valley mist reaches full weight (metres, default 200). */
  endDistanceM?: number
  /** Reference valley floor elevation for exponential altitude decay (metres, default 0). */
  altitudeBaseM?: number
  /** Exponential decay rate per metre above `altitudeBaseM` (default 0.08). */
  altitudeFalloff?: number
}

export interface TerrainGenOverlayBase {
  originX: number
  originZ: number
  spanX: number
  spanZ: number
  /**
   * Optional world-space NB3 orthophoto albedo RGBA DataTexture.
   * Must use `SRGBColorSpace` (configured automatically by `createTerrainGenOverlayTextures`) so GPU
   * hardware decodes sRGB bytes into linear working space without washing out mid-tones.
   */
  albedoTexture?: DataTexture | null
  /** Blend strength for NB3 orthophoto albedo `[0..1]` (default 0.85). */
  albedoStrength?: number
  /**
   * Optional packed linear (`NoColorSpace`) erosion channels DataTexture
   * (`R: flow, G: sediment, B: slope, A: cavity`).
   */
  erosionTexture?: DataTexture | null
  /** Erosion flow/crevice/sediment modulation strength `[0..1]` (default 0.65). */
  erosionStrength?: number
  /**
   * Optional packed linear (`NoColorSpace`) biome splat DataTexture
   * (`R: undergrowth/grass, G: moss, B: snow, A: road`).
   */
  biomeSplatTexture?: DataTexture | null
  /** Ground undergrowth/grass splat blend strength `[0..1]` (default 0.55). */
  undergrowthStrength?: number
  /** NB3 snow mask blend strength `[0..1]` applied from `biomeSplatTexture.b` (default 0.92). */
  snowStrength?: number
  /** Close-up procedural micro-grain amplitude keeping orthophotos sharp up close (default 0.22). */
  microGrainStrength?: number
  /** Optional 1-lookup terrain-coupled valley fog / aerial mist overlay. */
  fog?: TerrainGenFogOverlay | null
}

/**
 * Strongly-typed generated terrain overlay requiring at least one actual data layer
 * (`albedoTexture`, `erosionTexture`, `biomeSplatTexture`, or `fog`).
 * Use `createTerrainGenOverlayTextures` to convert a `TerrainSplatDescriptor` into GPU textures
 * with enforced `SRGBColorSpace` (albedo) and `NoColorSpace` (data masks) plus `.dispose()`.
 */
export type TerrainGenOverlay = TerrainGenOverlayBase &
  (
    | { albedoTexture: DataTexture }
    | { erosionTexture: DataTexture }
    | { biomeSplatTexture: DataTexture }
    | { fog: TerrainGenFogOverlay }
  )

/** Structural descriptor matching `TerrainSplatDescriptor` from `terrain-gen/heightmap-to-tiles`. */
export interface TerrainGenOverlayDescriptor {
  originX: number
  originZ: number
  spanX: number
  spanZ: number
  width: number
  height: number
  /** sRGB RGBA orthophoto bytes (`width * height * 4`). */
  albedoRgba?: Uint8Array | null
  /** Linear RGBA erosion channels (`R: flow, G: sediment, B: slope, A: cavity`). */
  erosionChannelsRgba?: Uint8Array | null
  /** Linear RGBA biome splat (`R: undergrowth, G: moss, B: snow, A: road`). */
  biomeSplatRgba?: Uint8Array | null
  /** Linear RGBA fog mask (`R: fogWeight, G: waterProximity, B: basinDepression, A: 255`). */
  fogMaskRgba?: Uint8Array | null
  fogParams?: {
    fogColorHex?: string
    sunScatterHex?: string
    sunDirection?: readonly [number, number, number]
    intensity?: number
    startDistanceM?: number
    endDistanceM?: number
    altitudeBaseM?: number
    altitudeFalloff?: number
  } | null
}

export interface TerrainGenOverlayHandle {
  overlay: TerrainGenOverlay
  dispose: () => void
}

export function finiteOr(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

export function safeHexColor(hex: string | undefined, fallback: string): string {
  if (typeof hex === 'string' && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex.trim())) {
    return hex.trim()
  }
  return fallback
}

function makeConfiguredOverlayDataTexture(
  bytes: Uint8Array,
  width: number,
  height: number,
  isSrgb: boolean,
  label: string,
): DataTexture {
  const expected = width * height * 4
  if (bytes.byteLength !== expected) {
    throw new Error(
      `createTerrainGenOverlayTextures(${label}) expected ${expected} RGBA bytes (${width}x${height}x4), got ${bytes.byteLength}`,
    )
  }
  const tex = new DataTexture(bytes, width, height, RGBAFormat, UnsignedByteType)
  tex.colorSpace = isSrgb ? SRGBColorSpace : NoColorSpace
  tex.minFilter = LinearFilter
  tex.magFilter = LinearFilter
  tex.wrapS = ClampToEdgeWrapping
  tex.wrapT = ClampToEdgeWrapping
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return tex
}

/**
 * Converts a `TerrainSplatDescriptor` (`Uint8Array` buffers) into GPU-ready `DataTexture`s
 * with enforced color spaces (`SRGBColorSpace` for `albedoTexture`; linear `NoColorSpace` for
 * `erosionTexture`, `biomeSplatTexture`, and `fogMaskTexture`) and a clean `.dispose()` lifecycle.
 */
export function createTerrainGenOverlayTextures(
  descriptor: TerrainGenOverlayDescriptor,
  overrides?: {
    albedoStrength?: number
    erosionStrength?: number
    undergrowthStrength?: number
    snowStrength?: number
    microGrainStrength?: number
  },
): TerrainGenOverlayHandle {
  const { width, height } = descriptor
  if (!Number.isInteger(width) || width < 1 || !Number.isInteger(height) || height < 1) {
    throw new Error(
      `createTerrainGenOverlayTextures requires positive integer dimensions, got ${width}x${height}`,
    )
  }
  if (!Number.isFinite(descriptor.originX) || !Number.isFinite(descriptor.originZ)) {
    throw new RangeError('createTerrainGenOverlayTextures requires finite originX and originZ.')
  }
  if (
    !Number.isFinite(descriptor.spanX) ||
    descriptor.spanX <= 1e-4 ||
    !Number.isFinite(descriptor.spanZ) ||
    descriptor.spanZ <= 1e-4
  ) {
    throw new RangeError(
      'createTerrainGenOverlayTextures requires finite positive spanX and spanZ.',
    )
  }

  const created: DataTexture[] = []
  let albedoTexture: DataTexture | undefined
  let erosionTexture: DataTexture | undefined
  let biomeSplatTexture: DataTexture | undefined
  let fog: TerrainGenFogOverlay | undefined

  try {
    if (descriptor.albedoRgba) {
      albedoTexture = makeConfiguredOverlayDataTexture(
        descriptor.albedoRgba,
        width,
        height,
        true,
        'albedoRgba',
      )
      created.push(albedoTexture)
    }
    if (descriptor.erosionChannelsRgba) {
      erosionTexture = makeConfiguredOverlayDataTexture(
        descriptor.erosionChannelsRgba,
        width,
        height,
        false,
        'erosionChannelsRgba',
      )
      created.push(erosionTexture)
    }
    if (descriptor.biomeSplatRgba) {
      biomeSplatTexture = makeConfiguredOverlayDataTexture(
        descriptor.biomeSplatRgba,
        width,
        height,
        false,
        'biomeSplatRgba',
      )
      created.push(biomeSplatTexture)
    }
    if (descriptor.fogMaskRgba) {
      const fogMaskTexture = makeConfiguredOverlayDataTexture(
        descriptor.fogMaskRgba,
        width,
        height,
        false,
        'fogMaskRgba',
      )
      created.push(fogMaskTexture)
      const fp = descriptor.fogParams
      fog = {
        fogMaskTexture,
        ...(fp?.fogColorHex ? { fogColorHex: fp.fogColorHex } : {}),
        ...(fp?.sunScatterHex ? { sunScatterHex: fp.sunScatterHex } : {}),
        ...(fp?.sunDirection ? { sunDirection: fp.sunDirection } : {}),
        ...(fp?.intensity !== undefined ? { intensity: fp.intensity } : {}),
        ...(fp?.startDistanceM !== undefined ? { startDistanceM: fp.startDistanceM } : {}),
        ...(fp?.endDistanceM !== undefined ? { endDistanceM: fp.endDistanceM } : {}),
        ...(fp?.altitudeBaseM !== undefined ? { altitudeBaseM: fp.altitudeBaseM } : {}),
        ...(fp?.altitudeFalloff !== undefined ? { altitudeFalloff: fp.altitudeFalloff } : {}),
      }
    }
  } catch (err) {
    for (const tex of created) tex.dispose()
    throw err
  }

  if (!albedoTexture && !erosionTexture && !biomeSplatTexture && !fog) {
    throw new Error(
      'createTerrainGenOverlayTextures requires at least one data buffer (albedoRgba, erosionChannelsRgba, biomeSplatRgba, or fogMaskRgba).',
    )
  }

  const base: TerrainGenOverlayBase = {
    originX: descriptor.originX,
    originZ: descriptor.originZ,
    spanX: descriptor.spanX,
    spanZ: descriptor.spanZ,
    ...(albedoTexture ? { albedoTexture } : {}),
    ...(erosionTexture ? { erosionTexture } : {}),
    ...(biomeSplatTexture ? { biomeSplatTexture } : {}),
    ...(fog ? { fog } : {}),
    ...(overrides?.albedoStrength !== undefined
      ? { albedoStrength: overrides.albedoStrength }
      : {}),
    ...(overrides?.erosionStrength !== undefined
      ? { erosionStrength: overrides.erosionStrength }
      : {}),
    ...(overrides?.undergrowthStrength !== undefined
      ? { undergrowthStrength: overrides.undergrowthStrength }
      : {}),
    ...(overrides?.snowStrength !== undefined ? { snowStrength: overrides.snowStrength } : {}),
    ...(overrides?.microGrainStrength !== undefined
      ? { microGrainStrength: overrides.microGrainStrength }
      : {}),
  }

  let disposed = false
  return {
    overlay: base as TerrainGenOverlay,
    dispose() {
      if (disposed) return
      disposed = true
      for (const tex of created) tex.dispose()
    },
  }
}
