import {
  getCatalogMaterialById,
  parseMaterialColor,
  parseMaterialRef,
  pointInPolygon2D,
  type SceneMaterial,
  type SiteTerrainZone,
  type TerrainSurfaceKind,
} from '@pascal-app/core'
import {
  ClampToEdgeWrapping,
  Color,
  DataTexture,
  LinearFilter,
  type Material,
  NoColorSpace,
  RGBAFormat,
  SRGBColorSpace,
  UnsignedByteType,
  Vector2,
  Vector4,
} from 'three'
import {
  cameraPosition,
  cameraProjectionMatrix,
  clamp,
  color,
  dot,
  exp,
  Fn,
  float,
  fwidth,
  If,
  length,
  materialColor,
  max,
  mix,
  mx_fractal_noise_float,
  mx_fractal_noise_float_2d,
  mx_noise_float,
  normalViewGeometry,
  normalWorldGeometry,
  positionWorld,
  smoothstep,
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import { type MeshLambertNodeMaterial, MeshStandardNodeMaterial, type Node } from 'three/webgpu'
import {
  cliffColor,
  cliffGeologyFields,
  cliffReliefHeight,
  DEFAULT_CLIFF_BASE_HEX,
  reliefNormalFromHeight,
  terrainSlopeRockMaskNode,
} from './cliff-rock'
import { biomeVisuals } from './shore-ground'
import type { ResolvedWaterShore } from './terrain-surround'

const CLIFF_SCREE = color('#786f58')

/**
 * Resolves the representative cliff stone sRGB hex from a `slots.rock` or `slots.face` ref.
 * Textured catalog materials carry `#ffffff` in `mapProperties.color` as a neutral map multiplier,
 * so we prefer `previewColor` (and avoid leaking pure `#ffffff` when none is present) rather than
 * turning procedural cliffs stark white.
 */
export function resolveRockColorHex(
  ref: string | undefined,
  sceneMaterials?: Readonly<Record<string, SceneMaterial>>,
  resolvedColorHex?: string,
): string | undefined {
  const plain = parseMaterialColor(ref)
  if (plain) return plain
  const parsed = parseMaterialRef(ref)
  if (!parsed) return undefined
  if (parsed.kind === 'library') {
    const item = getCatalogMaterialById(parsed.id)
    if (!item) return undefined
    const hasMaps = Object.values(item.preset?.maps ?? {}).some(Boolean)
    const mapColor = item.preset?.mapProperties?.color
    if (hasMaps && (!mapColor || /^#(?:fff|ffffff)$/i.test(mapColor))) {
      return item.previewColor
    }
    return mapColor ?? item.previewColor
  }
  const sceneMat = sceneMaterials?.[parsed.id]
  const sceneColor = sceneMat?.material?.properties?.color
  if (typeof sceneColor === 'string' && sceneColor.length > 0) {
    if (sceneMat?.material?.texture?.url && /^#(?:fff|ffffff)$/i.test(sceneColor)) {
      return undefined
    }
    return sceneColor
  }
  return resolvedColorHex && !/^#(?:fff|ffffff)$/i.test(resolvedColorHex)
    ? resolvedColorHex
    : undefined
}

const TERRAIN_SURFACE_PALETTE: Record<TerrainSurfaceKind, string> = {
  grass: '#5f8b3e',
  gravel: '#a9a296',
  sand: '#d8c7a0',
  earth: '#7c5d41',
  mulch: '#5a3d28',
  rock: '#7d7a74',
  moss: '#4f6d36',
  snow: '#e9eef2',
}

export interface TerrainZoneSplat {
  texture: DataTexture
  originX: number
  originZ: number
  spanX: number
  spanZ: number
}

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

function finiteOr(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

function safeHexColor(hex: string | undefined, fallback: string): string {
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

function distToPolygonEdge2D(
  x: number,
  z: number,
  polygon: ReadonlyArray<readonly [number, number]>,
): number {
  let best = Number.POSITIVE_INFINITY
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]!
    const b = polygon[(i + 1) % polygon.length]!
    const dx = b[0] - a[0]
    const dz = b[1] - a[1]
    const lenSq = dx * dx + dz * dz
    const t =
      lenSq > 1e-12 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / lenSq)) : 0
    const d = Math.hypot(x - (a[0] + dx * t), z - (a[1] + dz * t))
    if (d < best) best = d
  }
  return best
}

/**
 * Rasterizes `site.terrainZones` into a compact linear-RGB + coverage RGBA DataTexture so
 * arbitrary gravel, sand, earth, mulch, moss or rock zones blend softly over sculpted slopes
 * directly in the WebGPU TSL terrain shader without extra meshes or z-fighting.
 */
export function buildTerrainZoneSplat(
  zones: readonly SiteTerrainZone[] | undefined,
): TerrainZoneSplat | null {
  if (!zones?.length) return null
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const z of zones) {
    const pad = (z.softnessM ?? 1) + 1
    if (z.area.kind === 'circle') {
      minX = Math.min(minX, z.area.x - z.area.radiusM - pad)
      maxX = Math.max(maxX, z.area.x + z.area.radiusM + pad)
      minZ = Math.min(minZ, z.area.z - z.area.radiusM - pad)
      maxZ = Math.max(maxZ, z.area.z + z.area.radiusM + pad)
    } else {
      for (const [px, pz] of z.area.polygon) {
        minX = Math.min(minX, px - pad)
        maxX = Math.max(maxX, px + pad)
        minZ = Math.min(minZ, pz - pad)
        maxZ = Math.max(maxZ, pz + pad)
      }
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) return null
  const spanX = Math.max(2, maxX - minX)
  const spanZ = Math.max(2, maxZ - minZ)
  const res = 256
  const data = new Uint8Array(res * res * 4)
  const zoneColors = zones.map(
    (zone) =>
      new Color(
        zone.color ??
          (Object.hasOwn(TERRAIN_SURFACE_PALETTE, zone.surface)
            ? TERRAIN_SURFACE_PALETTE[zone.surface as TerrainSurfaceKind]
            : TERRAIN_SURFACE_PALETTE.earth),
      ),
  )

  for (let row = 0; row < res; row++) {
    const wz = minZ + ((row + 0.5) / res) * spanZ
    for (let col = 0; col < res; col++) {
      const wx = minX + ((col + 0.5) / res) * spanX
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let zi = 0; zi < zones.length; zi++) {
        const zone = zones[zi]!
        const strength = zone.strength ?? 1
        if (strength <= 0) continue
        const softness = zone.softnessM ?? 1
        let depth: number
        if (zone.area.kind === 'circle') {
          depth = zone.area.radiusM - Math.hypot(wx - zone.area.x, wz - zone.area.z)
        } else {
          const inside = pointInPolygon2D([wx, wz], zone.area.polygon, { includeBoundary: true })
          const edge = distToPolygonEdge2D(wx, wz, zone.area.polygon)
          depth = inside ? edge : -edge
        }
        if (depth <= 0) continue
        const t = softness > 1e-4 ? Math.min(1, depth / softness) : 1
        const smooth = t * t * (3 - 2 * t)
        const w = strength * smooth
        if (w <= 1e-4) continue
        const c = zoneColors[zi]!
        // Porter-Duff source-over compositing in premultiplied linear RGB, unpremultiplied on write.
        const outA = w + a * (1 - w)
        r = (c.r * w + r * a * (1 - w)) / outA
        g = (c.g * w + g * a * (1 - w)) / outA
        b = (c.b * w + b * a * (1 - w)) / outA
        a = outA
      }
      const idx = (row * res + col) * 4
      data[idx] = Math.round(Math.min(1, Math.max(0, r)) * 255)
      data[idx + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255)
      data[idx + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255)
      data[idx + 3] = Math.round(Math.min(1, Math.max(0, a)) * 255)
    }
  }
  const tex = new DataTexture(data, res, res, RGBAFormat, UnsignedByteType)
  tex.minFilter = LinearFilter
  tex.magFilter = LinearFilter
  tex.wrapS = ClampToEdgeWrapping
  tex.wrapT = ClampToEdgeWrapping
  tex.generateMipmaps = false
  tex.needsUpdate = true
  return { texture: tex, originX: minX, originZ: minZ, spanX, spanZ }
}

// The site creates its material before its children mount. The lot mask and
// apron clone share this shader graph, so moving the focus needs no rebuild.
const terrainFrames = new WeakMap<Material, { center: Vector2; coast: Vector4 }>()

export function setTerrainFocus(
  material: Material,
  focusCenter: readonly [number, number],
  shore?: ResolvedWaterShore,
) {
  const frame = terrainFrames.get(material)
  if (!frame) return
  frame.center.set(...focusCenter)
  if (shore?.mode === 'coast') frame.coast.set(shore.dirX, shore.dirZ, shore.shoreCoord, 1)
  else frame.coast.set(0, 0, 0, 0)
}

/**
 * Augments a sculpted terrain or surround material with:
 * - Automatic fractured cliff rock on steep slopes (> ~32°), leaving flat lots unchanged by default
 * - Optional climate `biome` tinting (`temperate`, `mediterranean`, `alpine` with snow caps,
 *   `desert` sandstone, `tropical`)
 * - Optional shoreline beach sand & wet-waterline darkening near `waterLevelM`
 * - Optional painted ground material zones (`zoneSplat`) with procedural mineral grain
 */
export function applyTerrainSlopeRock(
  material: MeshLambertNodeMaterial | MeshStandardNodeMaterial,
  options: {
    solid: boolean
    /** World XZ of the primary building. Site mounts update the shared uniform via setTerrainFocus. */
    focusCenter?: readonly [number, number]
    shore?: ResolvedWaterShore
    rockColor?: string
    biome?: string
    /** True when tinting off-lot surround or an unpainted site ground with the biome's base ground colour. */
    tintBaseWithBiome?: boolean
    waterLevelM?: number
    shoreStyle?: string
    /** Reference site elevation (for alpine snow-line offset). */
    baseElevationY?: number
    /** Optional painted ground material splatmap (gravel/sand/earth/mulch/rock/moss). */
    zoneSplat?: TerrainZoneSplat | null
    /**
     * Optional generated terrain overlay (NB3 world-space ortho albedo + erosion channels +
     * undergrowth splat + 1-lookup terrain-coupled valley fog). Omitting preserves 100% legacy behavior.
     */
    terrainGenOverlay?: TerrainGenOverlay | null
  },
): void {
  const biomeDef = biomeVisuals(options.biome)
  const rockHex = options.rockColor ?? biomeDef?.rockHex ?? DEFAULT_CLIFF_BASE_HEX
  const mossStrength = biomeDef ? biomeDef.mossStrength : 0.45

  const slopeMask = terrainSlopeRockMaskNode()
  let groundCol: Node<'vec3'> = (material.colorNode ?? materialColor) as Node<'vec3'>

  if (biomeDef && options.tintBaseWithBiome) {
    const broadVar = mx_fractal_noise_float(positionWorld.mul(0.012), 3, 2.05, 0.5)
      .mul(0.5)
      .add(0.5)
    const baseA = new Color(biomeDef.groundHex)
    const baseB = baseA.clone().multiplyScalar(options.biome === 'desert' ? 0.91 : 0.82)
    const biomeColor = mix(
      color(`#${baseB.getHexString()}`),
      color(`#${baseA.getHexString()}`),
      broadVar,
    )
    groundCol = material.colorNode ? mix(groundCol, biomeColor, 0.4) : biomeColor
  }

  // Use world metres on both the lot and its apron. One low-frequency
  // moisture field bends the strandline and shifts the grass transition.
  const footprint = fwidth(positionWorld).length().toVar()
  const moisture = mx_noise_float(positionWorld.xz.mul(0.031))
    .add(mx_noise_float(positionWorld.xz.mul(0.113)).mul(0.38))
    .clamp(-1, 1)
    .toVar()
  const grain = Fn(([visible]: [Node<'float'>]) => {
    const value = float(0).toVar()
    If(visible.greaterThan(0.01), () => {
      const q = positionWorld.xz
      const rotated = vec2(q.dot(vec2(0.8, 0.6)), q.dot(vec2(-0.6, 0.8)))
      value.assign(mx_noise_float(rotated.mul(vec2(2.7, 4.1))).mul(visible))
    })
    return value
  })(smoothstep(0.035, 0.12, footprint).oneMinus()).toVar()
  const h = options.waterLevelM === undefined ? null : positionWorld.y.sub(options.waterLevelM)
  const gentle = smoothstep(0.69, 0.94, normalWorldGeometry.y)
  const wantBeach =
    options.shoreStyle === 'beach' || options.biome === 'tropical' || options.biome === 'desert'
  const wet = h
    ? wantBeach
      ? smoothstep(0, 0.45, h.mul(moisture.mul(0.14).add(1))).oneMinus()
      : smoothstep(0.04, 1.42, h.sub(moisture.mul(0.46))).oneMinus()
    : float(0)
  if (h && wantBeach) {
    const sandZone = smoothstep(0.85, 6.4, h.add(moisture.mul(2.6)))
      .oneMinus()
      .mul(gentle)
    const sand = color(biomeDef?.sandHex ?? '#d8c7a0').mul(moisture.mul(-0.12).add(1))
    groundCol = mix(groundCol, sand, sandZone)
  }
  if (h || biomeDef) {
    groundCol = groundCol.mul(grain.mul(0.15).add(moisture.mul(0.06)).add(1))
  }

  // Optional generated terrain overlay: NB3 world-space orthophoto albedo, hydraulic erosion
  // flow/sediment/cavity modulation, close-up micro-grain, and ground undergrowth/snow splat.
  const overlay = options.terrainGenOverlay ?? null
  let overlayUvClamped: Node<'vec2'> | null = null
  let overlayMask: Node<'float'> | null = null
  let overlayFlowNode: Node<'float'> | null = null
  let overlaySnowNode: Node<'float'> | null = null

  const hasValidOverlayBounds =
    overlay !== null &&
    Number.isFinite(overlay.spanX) &&
    overlay.spanX > 1e-4 &&
    Number.isFinite(overlay.spanZ) &&
    overlay.spanZ > 1e-4
  const hasOverlayLayer =
    hasValidOverlayBounds &&
    Boolean(
      overlay.albedoTexture ||
        overlay.biomeSplatTexture ||
        overlay.erosionTexture ||
        overlay.fog?.fogMaskTexture,
    )

  const originX = finiteOr(overlay?.originX, 0)
  const originZ = finiteOr(overlay?.originZ, 0)
  const overlayCenterX = hasValidOverlayBounds ? originX + overlay.spanX * 0.5 : 0
  const overlayCenterZ = hasValidOverlayBounds ? originZ + overlay.spanZ * 0.5 : 0

  // Continue the survey in world metres. The same broad moisture field
  // shifts both the edge of the survey and the gardens beyond it.
  const frame = { center: new Vector2(), coast: new Vector4(0, 0, 0, 0) }
  terrainFrames.set(material, frame)
  setTerrainFocus(material, options.focusCenter ?? [overlayCenterX, overlayCenterZ], options.shore)
  const center = uniform(frame.center)
  const coast = uniform(frame.coast)
  const broad = mx_fractal_noise_float_2d(positionWorld.xz.mul(0.009), 3, 2.13, 0.48).toVar()
  const warp = broad.add(moisture.mul(0.36)).clamp(-1, 1).toVar()
  const radius = positionWorld.xz.sub(center).length().add(warp.mul(65)).toVar()
  // Preserve the interior of surveys that already span kilometres.
  const extent = hasValidOverlayBounds ? Math.max(960, overlay.spanX, overlay.spanZ) : 960
  const detail = smoothstep(440, extent, radius).oneMinus().toVar()
  if (options.biome === 'desert' && h) {
    const inland = coast.z.sub(positionWorld.xz.dot(coast.xy))
    const dryLand = smoothstep(55, 94, inland.add(warp.mul(16)))
      .mul(smoothstep(0.9, 2.8, h))
      .mul(gentle)
      .mul(coast.w)
    const belt = smoothstep(195, 335, radius).mul(dryLand)
    const quiet = smoothstep(800, 1650, radius).toVar()
    const along = positionWorld.xz.dot(vec2(coast.y.negate(), coast.x))
    const blocks = vec2(along, inland).div(vec2(76, 57)).add(broad.mul(0.055))
    const edge = blocks.fract().sub(0.5).abs()
    const lanes = smoothstep(0.435, 0.49, edge.x.max(edge.y)).mul(
      smoothstep(2, 7, footprint).oneMinus(),
    )
    const pockets = smoothstep(0.045, 0.4, broad.add(moisture.mul(0.8))).mul(
      lanes.mul(-0.45).add(1),
    )
    const gardens = pockets.mul(detail.mul(0.55).add(0.22)).mul(quiet.oneMinus())
    const stone = mix(color('#ddcfb6'), color('#e9deca'), quiet).mul(
      broad.mul(0.085).mul(quiet.oneMinus()).add(1),
    )
    const district = mix(stone, color('#687e47'), gardens)
    const pavement = lanes.mul(quiet.oneMinus()).mul(detail.mul(0.1).add(0.07))
    groundCol = mix(groundCol, mix(district, color('#938f87'), pavement), belt.mul(0.88))
  }

  // Painted local terrain material zones (gravel, sand, earth, mulch, moss, etc.) with fine micro-grain.
  if (options.zoneSplat) {
    const splat = options.zoneSplat
    const uv = positionWorld.xz
      .sub(vec2(splat.originX, splat.originZ))
      .div(vec2(splat.spanX, splat.spanZ))
    const inSplat = uv.x
      .greaterThanEqual(0)
      .and(uv.x.lessThanEqual(1))
      .and(uv.y.greaterThanEqual(0))
      .and(uv.y.lessThanEqual(1))
    const sample = texture(splat.texture, uv)
    const mineral = grain.mul(0.16).add(0.97)
    const zoneMask = inSplat.select(sample.a, float(0))
    const zoneNoise = mx_fractal_noise_float(positionWorld.mul(0.06), 2, 2.0, 0.5).mul(0.28)
    const featheredZone = clamp(
      zoneMask.add(zoneNoise.mul(zoneMask).mul(float(1).sub(zoneMask)).mul(4)),
      0,
      1,
    )
    groundCol = mix(groundCol, sample.rgb.mul(mineral), featheredZone)
  }

  if (overlay && hasOverlayLayer) {
    const rawUv = positionWorld.xz
      .sub(vec2(originX, originZ))
      .div(vec2(overlay.spanX, overlay.spanZ))
    overlayUvClamped = clamp(rawUv, vec2(0, 0), vec2(1, 1))
    // Warp the width, never the outer limit. This ellipse reaches zero
    // with zero slope at or before every UV edge, even at peak noise.
    const inset = rawUv.sub(0.5).length().mul(-2).add(1)
    overlayMask = smoothstep(0, 0.45, inset.mul(warp.mul(0.66).add(1)))
      .mul(detail)
      .toVar()

    const needsMicroGrain = Boolean(
      overlay.albedoTexture || overlay.biomeSplatTexture || overlay.erosionTexture,
    )
    let microGrain: Node<'float'> | null = null
    if (needsMicroGrain) {
      const microGrainAmp = Math.min(0.6, Math.max(0, finiteOr(overlay.microGrainStrength, 0.22)))
      microGrain = grain.mul(microGrainAmp).add(1)
    }

    const albedoStrength = overlay.albedoTexture
      ? Math.min(1, Math.max(0, finiteOr(overlay.albedoStrength, 0.85)))
      : 0
    if (overlay.albedoTexture && microGrain && albedoStrength > 0) {
      const orthoRgb = texture(overlay.albedoTexture, overlayUvClamped).rgb.mul(microGrain)
      groundCol = mix(groundCol, orthoRgb, overlayMask.mul(albedoStrength))
    }

    if (overlay.biomeSplatTexture && microGrain) {
      const undergrowthStrength = Math.min(
        1,
        Math.max(0, finiteOr(overlay.undergrowthStrength, 0.55)),
      )
      const snowStrength = Math.min(1, Math.max(0, finiteOr(overlay.snowStrength, 0.92)))
      const biomeSplat = texture(overlay.biomeSplatTexture, overlayUvClamped)
      const edgeNoise = mx_fractal_noise_float(positionWorld.xz.mul(0.24), 3, 2.0, 0.5).mul(0.18)
      const macroVar = mx_fractal_noise_float(positionWorld.xz.mul(0.08), 2, 2.0, 0.5)
        .mul(0.5)
        .add(0.5)
      const growth = gentle.mul(wet.mul(-0.92).add(1)).mul(moisture.mul(0.21).add(1))
      const rawGrass = biomeSplat.r.mul(growth)
      const rawMoss = biomeSplat.g.mul(growth)
      const snowPatch = biomeSplat.b.mul(overlayMask).mul(snowStrength)
      const roadPath = biomeSplat.a
      overlaySnowNode = snowPatch

      // Dual-band architectural roads: pale limestone sidewalk shoulder + crisp dark asphalt ribbon
      const sidewalkMask = smoothstep(0.16, 0.34, roadPath).mul(overlayMask)
      const asphaltMask = smoothstep(0.46, 0.6, roadPath).mul(overlayMask)
      const sidewalkHex = options.biome === 'desert' ? '#ddd2be' : '#c6beae'
      const asphaltHex = options.biome === 'desert' ? '#3a3e46' : '#52555c'

      // Organic manicured lawns & palm groves suppressed under sidewalks/roads so boundaries stay sharp
      const roadSuppress = float(1).sub(sidewalkMask.mul(0.9))
      const lawnFactor = smoothstep(0.22, 0.52, rawGrass.add(edgeNoise))
        .mul(overlayMask)
        .mul(roadSuppress)
      const mossFactor = smoothstep(0.24, 0.58, rawMoss.add(edgeNoise.mul(0.8)))
        .mul(overlayMask)
        .mul(roadSuppress)

      const grassTone =
        options.biome === 'desert'
          ? mix(color('#3d6e2e'), color('#57883f'), macroVar).mul(microGrain)
          : color(biomeDef?.groundHex ?? '#57823a').mul(microGrain)
      const mossTone = color(options.biome === 'desert' ? '#315426' : '#3c5e2c').mul(microGrain)
      const sidewalkTone = color(sidewalkHex).mul(microGrain)
      const asphaltTone = color(asphaltHex).mul(microGrain)

      groundCol = mix(groundCol, grassTone, lawnFactor.mul(undergrowthStrength * 0.88))
      groundCol = mix(groundCol, mossTone, mossFactor.mul(undergrowthStrength * 0.52))
      groundCol = mix(groundCol, sidewalkTone, sidewalkMask.mul(0.78))
      groundCol = mix(groundCol, asphaltTone, asphaltMask.mul(0.94))
    }

    if (overlay.erosionTexture && microGrain) {
      const erosionStrength = Math.min(1, Math.max(0, finiteOr(overlay.erosionStrength, 0.65)))
      const er = texture(overlay.erosionTexture, overlayUvClamped)
      const flow = er.r.mul(overlayMask)
      const sediment = er.g.mul(overlayMask)
      const cavity = er.a.mul(overlayMask)
      overlayFlowNode = flow
      // Moist darkened drainage channels, warm deposited silt/alluvium, and concave crevice AO.
      groundCol = mix(groundCol, color('#463d2d'), flow.mul(0.36 * erosionStrength))
      groundCol = mix(
        groundCol,
        color(biomeDef?.sandHex ?? '#b7a483').mul(microGrain),
        sediment.mul(0.34 * erosionStrength),
      )
      groundCol = groundCol.mul(float(1).sub(cavity.mul(0.32 * erosionStrength)))
    }
  }

  // Subtle earthy scree collar between grass and exposed cliff stone so steep transitions blend naturally.
  const screeBand = slopeMask.mul(float(1).sub(slopeMask)).mul(4)
  // Evaluate the fracture field once, only on exposed rock. Differentiate
  // its result in uniform control flow, outside the steep-face branch.
  const rock = Fn(([mask]: [Node<'float'>]) => {
    const value = vec4(0).toVar()
    If(mask.greaterThan(0.001), () => {
      const fields = cliffGeologyFields()
      value.assign(vec4(cliffColor(fields, rockHex, mossStrength), cliffReliefHeight(fields)))
    })
    return value
  })(slopeMask).toVar()
  let finalCol: Node<'vec3'> = mix(groundCol, rock.rgb, slopeMask)
  finalCol = mix(finalCol, CLIFF_SCREE, screeBand.mul(0.28))

  if (h) {
    const darkening = mix(vec3(0.78), vec3(0.59, 0.64, 0.69), gentle)
    finalCol = mix(finalCol, finalCol.mul(darkening), wet)
    // Keep an artificial flat survey bed from reflecting a second sun through
    // the water. Submerged sediment converges to a diffuse blue-grey floor.
    if (wantBeach) finalCol = mix(finalCol, color('#245066'), smoothstep(0.35, 3.2, h.negate()))
  }

  // Alpine snow caps on high mountain peaks & upper slopes.
  if (biomeDef?.snowLineY !== undefined) {
    const snowBase = (options.baseElevationY ?? 0) + biomeDef.snowLineY
    const snowNoise = mx_fractal_noise_float(positionWorld.mul(0.018), 3, 2.1, 0.5).mul(18)
    const altMask = smoothstep(snowBase - 16, snowBase + 26, positionWorld.y.add(snowNoise))
    const snowSlope = smoothstep(0.45, 0.78, normalWorldGeometry.y)
    finalCol = mix(finalCol, color('#e9eef2'), altMask.mul(snowSlope).mul(0.92))
  }

  // NB3 dense-perception snowpack mask (`biomeSplatTexture.b` -> albedo `#e9eef2`, roughness `0.78`).
  if (overlaySnowNode) {
    finalCol = mix(finalCol, color('#e9eef2'), overlaySnowNode)
  }

  // 1-lookup TSL terrain-coupled valley fog / aerial mist (zero extra render passes, zero raymarching).
  // Uses attenuated surface diffuse in `colorNode` PLUS luminous atmospheric in-scatter in `emissiveNode`
  // so shadowed valleys keep glowing mist instead of turning pitch black, while keeping `emissiveNode`
  // completely untouched when `terrainGenOverlay` is omitted or `fogIntensity === 0`.
  if (overlay?.fog?.fogMaskTexture && overlayUvClamped && overlayMask) {
    const fogCfg = overlay.fog
    const fogIntensity = Math.min(1, Math.max(0, finiteOr(fogCfg.intensity, 0.45)))
    if (fogIntensity > 1e-4) {
      const fogWeight = texture(fogCfg.fogMaskTexture, overlayUvClamped).r
      const toFrag = positionWorld.sub(cameraPosition)
      const camDist = length(toFrag)
      const viewDir = toFrag.div(max(camDist, float(1e-4)))

      const startDist = Math.max(0, finiteOr(fogCfg.startDistanceM, 24))
      const endDist = Math.max(startDist + 1, finiteOr(fogCfg.endDistanceM, 200))
      const perspDistFactor = smoothstep(float(startDist), float(endDist), camDist)
      // Orthographic cameras sit artificially far from the scene; use bounded radial distance
      // when `(cameraProjectionMatrix * vec4(0,0,0,1)).w == P[3][3] == 1` so ortho views never wash out to 100% fog.
      const isOrtho = clamp(cameraProjectionMatrix.mul(vec4(0, 0, 0, 1)).w, float(0), float(1))
      const radialDist = length(positionWorld.xz.sub(center))
      const orthoDistFactor = clamp(
        smoothstep(float(startDist), float(endDist), radialDist),
        float(0.15),
        float(0.55),
      )
      const distFactor = mix(perspDistFactor, orthoDistFactor, isOrtho)

      const altBase = finiteOr(fogCfg.altitudeBaseM, 0)
      const altFalloff = Math.max(0, finiteOr(fogCfg.altitudeFalloff, 0.08))
      const altAbove = max(float(0), positionWorld.y.sub(float(altBase)))
      const altDecay = exp(altAbove.mul(float(-altFalloff)))

      // Sanitize sunDirection on CPU with zero-length / non-finite fallback to [0.55, 0.72, 0.42].
      const rawSun = fogCfg.sunDirection
      let sx = finiteOr(rawSun?.[0], 0.55)
      let sy = finiteOr(rawSun?.[1], 0.72)
      let sz = finiteOr(rawSun?.[2], 0.42)
      let sunLen = Math.hypot(sx, sy, sz)
      if (!Number.isFinite(sunLen) || sunLen < 1e-5) {
        sx = 0.55
        sy = 0.72
        sz = 0.42
        sunLen = Math.hypot(sx, sy, sz)
      }
      const sunDir = vec3(sx / sunLen, sy / sunLen, sz / sunLen)
      const sunAlign = clamp(dot(viewDir, sunDir), float(0), float(1)).pow(3.0)
      const fogTint = mix(
        color(safeHexColor(fogCfg.fogColorHex, '#c6d6e2')),
        color(safeHexColor(fogCfg.sunScatterHex, '#f6e7cf')),
        sunAlign.mul(0.55),
      )

      const fogFactor = clamp(
        fogWeight.mul(distFactor).mul(altDecay).mul(float(fogIntensity)).mul(overlayMask),
        float(0),
        float(0.92),
      )
      // Attenuate surface reflectance by (1 - fogFactor) and emit luminous atmospheric in-scatter.
      finalCol = finalCol.mul(float(1).sub(fogFactor))
      const fogInScatter = fogTint.mul(fogFactor).mul(float(0.62))
      material.emissiveNode = material.emissiveNode
        ? (material.emissiveNode as Node<'vec3'>).add(fogInScatter)
        : fogInScatter
    }
  }

  material.colorNode = finalCol

  if (!options.solid && material instanceof MeshStandardNodeMaterial) {
    material.normalNode = mix(
      (material.normalNode as Node<'vec3'> | null) ?? normalViewGeometry.normalize(),
      reliefNormalFromHeight(rock.a, 1.15),
      slopeMask,
    ).normalize()
    let roughNode: Node<'float'> = mix(
      (material.roughnessNode as Node<'float'> | null) ?? float(material.roughness ?? 0.92),
      float(0.95),
      slopeMask,
    )
    // Retain a satin sheen on wet sand without mirroring the sun along
    // the entire coast when a finish already supplies low roughness.
    if (h && wantBeach) {
      const film = mix(0.68, 0.46, wet)
      roughNode = mix(roughNode, film, smoothstep(1.4, 1.9, h).oneMinus().mul(gentle))
    } else if (h) roughNode = mix(roughNode, float(0.49), wet.mul(0.92))
    if (overlayFlowNode) {
      // Slightly smoother damp earth inside active hydraulic drainage flow lines.
      roughNode = mix(roughNode, float(0.62), overlayFlowNode.mul(0.35))
    }
    if (overlaySnowNode) {
      // Crisp powdery snowpack roughness (`0.78`) driven by NB3 snow mask.
      roughNode = mix(roughNode, float(0.78), overlaySnowNode)
    }
    if (h) roughNode = mix(roughNode, float(0.96), smoothstep(0.15, 1.4, h.negate()))
    material.roughnessNode = roughNode
  }
}
