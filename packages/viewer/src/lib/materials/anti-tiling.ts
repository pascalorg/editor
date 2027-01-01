import {
  type BufferAttribute,
  type BufferGeometry,
  type InterleavedBufferAttribute,
  LinearMipmapLinearFilter,
  LinearMipmapNearestFilter,
  type Material,
  Matrix3,
  type Mesh,
  RED_GREEN_RGTC2_Format,
  RepeatWrapping,
  RG11_EAC_Format,
  RGFormat,
  TangentSpaceNormalMap,
  type Texture,
  Vector4,
} from 'three'
import {
  dFdx,
  dFdy,
  Fn,
  float,
  hash,
  If,
  materialColor,
  materialReference,
  materialRoughness,
  mix,
  normalMap,
  positionView,
  positionWorld,
  smoothstep,
  step,
  texture,
  time,
  uint,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { MeshStandardNodeMaterial, Node, TextureNode } from 'three/webgpu'
import { sharesPomUvs } from '../material-sampler-pack'
import { applyFinishDetail } from '../pbr-micro-detail'
import { resolvePomHeight } from '../pbr-pom'
import { isUnpatterned } from './unpatterned-finish'

type Scalar = Node<'float'>
type UV = Node<'vec2'>
type RGB = Node<'vec3'>

type Tap = { uv: UV; weight: Scalar; rotation?: UV }
type StochasticUvWeights = {
  uv: UV
  dx: UV
  dy: UV
  taps: Tap[]
  fade: Scalar
}

/** Texture repeats a surface must span before stochastic sampling hides its tiling. */
export const STOCHASTIC_MIN_REPEAT_SPAN = 2

type Options = {
  /** Use off for small props, decals, authored patterns and non-repeating maps. */
  mode?: 'off' | 'fast' | 'hex'
  /** Longest visible span in texture repeats. Skip surfaces with less than two repeats. */
  repeatSpan?: number
  /** Hex only. Maximum deviation in radians. Zero preserves directional grain. */
  rotation?: number
  /** Optional pre-displacement derivatives, in the same texture space as uv. */
  gradients?: readonly [UV, UV]
  /** End of the crossfade to one ordinary sample, in metres. */
  farMeters?: number
  /** Hex only. Extract continuous stone from a regular square atlas with baked joints.
   * firstCenter is in tile units, e.g. 0.5 for joints at the texture borders. */
  tileInterior?: { count: number; firstCenter: number }
}

function seed(cell: UV) {
  // Convert through a signed integer so negative cells don't saturate to zero.
  return cell.x
    .toInt()
    .toUint()
    .bitXor(cell.y.toInt().toUint().mul(uint(0x9e3779b9)))
}

function randomPair(cell: UV) {
  const id = seed(cell)
  return vec2(hash(id), hash(id.bitXor(uint(0x85ebca6b))))
}

function noise(point: UV) {
  const cell = point.floor()
  const t = smoothstep(0, 1, point.fract())
  const row = (p: UV) => mix(hash(seed(p)), hash(seed(p.add(vec2(1, 0)))), t.x)
  return mix(row(cell), row(cell.add(vec2(0, 1))), t.y)
}

function rotate(p: UV, cs: UV) {
  return vec2(p.x.mul(cs.x).sub(p.y.mul(cs.y)), p.y.mul(cs.x).add(p.x.mul(cs.y)))
}

function hexTaps(uv: UV, { rotation = 0, tileInterior }: Options): Tap[] {
  if (tileInterior && (!Number.isInteger(tileInterior.count) || tileInterior.count < 1)) {
    throw new RangeError('tileInterior.count must be a positive integer')
  }
  // Inverse basis of the equilateral lattice. Each vertex contributes on six triangles.
  const density = tileInterior ? 2.8 * tileInterior.count : 2 * Math.sqrt(3)
  const grid = vec2(uv.x.sub(uv.y.div(Math.sqrt(3))), uv.y.mul(2 / Math.sqrt(3))).mul(density)
  const cell = grid.floor()
  const f = grid.fract()
  const diagonal = f.x.add(f.y).sub(1)
  const upper = step(0, diagonal)
  const pair = mix(f, f.yx.oneMinus(), upper)
  // Sharpen the barycentrics to limit contrast loss, then restore a partition of unity.
  const bary = vec3(diagonal.abs(), pair)
  const cube = bary.mul(bary).mul(bary)
  const w = cube.div(cube.x.add(cube.y).add(cube.z))

  function tap(id: UV, weight: Scalar): Tap {
    const random = randomPair(id)
    const center = vec2(id.x.add(id.y.mul(0.5)), id.y.mul(Math.sqrt(3) / 2)).div(density)
    const local = uv.sub(center)
    // Local support is at most 1/density, leaving a margin for filtering at baked joints.
    let offset: UV = random
    if (tileInterior) {
      const tile = random.mul(tileInterior.count)
      const jitter = tile.fract().sub(0.5).mul(0.13)
      offset = tile.floor().add(tileInterior.firstCenter).add(jitter).div(tileInterior.count)
    }
    if (!rotation) return { uv: local.add(offset), weight }
    const angle = random.x.mul(2).sub(1).mul(rotation)
    const cs = vec2(angle.cos(), angle.sin())
    return { uv: rotate(local, cs).add(offset), weight, rotation: cs }
  }

  return [
    tap(cell.add(vec2(upper)), w.x),
    tap(cell.add(vec2(1, 0)), w.y),
    tap(cell.add(vec2(0, 1)), w.z),
  ]
}

function fastTaps(uv: UV): Tap[] {
  // Adjacent intervals share their endpoint. Dropping the smallest hex weight would
  // instead switch two nonzero contributions at every tie.
  const index = noise(uv.mul(0.83)).mul(8)
  const low = index.floor()
  const t = smoothstep(0, 1, index.fract())
  const offset = (i: Scalar) => randomPair(vec2(i, 1))
  return [
    { uv: uv.add(offset(low)), weight: t.oneMinus() },
    { uv: uv.add(offset(low.add(1))), weight: t },
  ]
}

/** Share one plan across maps with matching, already transformed, unwrapped UVs. */
export function createStochasticUvWeights(
  uv: UV,
  options: Options = {},
): StochasticUvWeights | null {
  if (
    options.mode === 'off' ||
    (options.repeatSpan !== undefined && options.repeatSpan < STOCHASTIC_MIN_REPEAT_SPAN)
  )
    return null
  const far = options.farMeters ?? 80
  if (!(far > 0) || !Number.isFinite(far))
    throw new RangeError('farMeters must be finite and positive')
  const [gradX, gradY] = options.gradients ?? [dFdx(uv), dFdy(uv)]
  // r187 can sink derivatives into the first divergent branch that consumes them.
  // The footprint gate evaluates both before branching and retires unresolved cells.
  const dx = gradX.toVar()
  const dy = gradY.toVar()
  const unresolved = smoothstep(0.25, 0.5, dx.length().max(dy.length()))
  return {
    uv,
    dx,
    dy,
    taps: options.mode === 'fast' ? fastTaps(uv) : hexTaps(uv, options),
    fade: smoothstep(far * 0.75, far, positionView.length()).max(unresolved),
  }
}

/** Fragment only. Pass a filterable, repeating texture node without an explicit level or bias. */
export function sampleStochasticHex(
  source: TextureNode,
  plan: StochasticUvWeights | null,
  kind: 'color' | 'normal' = 'color',
  slot?: SurfaceSlot,
): Node<'vec4'> {
  if (!plan) return source
  const { dx, dy, fade } = plan
  // r187 clones do not inherit update callbacks. Update the shared base through
  // each live tap so two draws sharing a program can still bind different maps.
  const tap = (coord: UV, x: UV, y: UV) => {
    const node = source.sample(coord).grad(x, y)
    if (slot) node.onObjectUpdate(({ material }) => (material as MeshStandardNodeMaterial)[slot]!)
    return node
  }
  return Fn(() => {
    const result = vec4(0).toVar()
    If(fade.lessThan(1), () => {
      for (const { uv, weight, rotation } of plan.taps) {
        const sample = tap(
          uv,
          rotation ? rotate(dx, rotation) : dx,
          rotation ? rotate(dy, rotation) : dy,
        )
        if (rotation && kind === 'normal') {
          // A tangent-space normal transforms by the transpose of the UV rotation.
          const xy = rotate(sample.xy.sub(0.5), vec2(rotation.x, rotation.y.negate())).add(0.5)
          result.addAssign(vec4(xy, sample.zw).mul(weight))
        } else {
          result.addAssign(sample.mul(weight))
        }
      }
    })
    If(fade.greaterThan(0), () => {
      result.assign(mix(result, tap(plan.uv, dx, dy), fade))
    })
    return result
  })()
}

export function applyMacroVariation(albedo: RGB, roughness: Scalar, world: RGB = positionWorld) {
  // The oblique projection keeps the field continuous over horizontal and vertical faces.
  const p = world.xz.add(world.y.mul(vec2(0.61, -0.79)))
  const signal = mix(noise(p.div(12)), noise(p.div(5)), 0.35)
    .mul(2)
    .sub(1)
  const variation = signal.mul(0.08)
  return {
    albedo: albedo.mul(variation.add(1)).min(1),
    roughness: roughness.mul(variation.oneMinus()).clamp(0, 1),
  }
}

function footprint(point: UV) {
  return dFdx(point).length().max(dFdy(point).length())
}

/** Signed tangent XY to add to a decoded normal. Supply surface coordinates in metres. */
export function microDetailNormal(point: UV, distance: Scalar = positionView.length()): UV {
  const grain = point.mul(110)
  // Keep literal test distances concrete f32 as well as interpolated distances (Naga).
  const fade = smoothstep(3, 8, distance.toVar())
    .oneMinus()
    .mul(smoothstep(0.2, 0.5, footprint(grain)).oneMinus())
  return Fn(() => {
    const result = vec2(0).toVar()
    If(fade.greaterThan(0), () => {
      const cell = grain.floor()
      const t = smoothstep(0, 1, grain.fract())
      const row = (p: UV) => mix(randomPair(p), randomPair(p.add(vec2(1, 0))), t.x)
      const n = mix(row(cell), row(cell.add(vec2(0, 1))), t.y)
      result.assign(n.sub(0.5).mul(0.16).mul(fade))
    })
    return result
  })()
}

/** Optional polish on a known exposed edge. UV seams are not evidence of wear. */
export function applyEdgeWear(albedo: RGB, roughness: Scalar, edgeDistance: Scalar) {
  const width = edgeDistance.fwidth()
  const wear = smoothstep(0, 0.012, edgeDistance.abs())
    .oneMinus()
    .mul(smoothstep(0.006, 0.024, width).oneMinus())
  return {
    albedo: mix(albedo, vec3(1), wear.mul(0.08)),
    roughness: roughness.mul(wear.mul(0.15).oneMinus()),
  }
}

/** Linear dielectric albedo. Positive distances are dry-side metres, e.g. world.y - waterY. */
export function applyWetnessBand(
  albedo: RGB,
  roughness: Scalar,
  signedDistance: Scalar,
  {
    bandHeight = 0.55,
    porosity = 0.8,
    wetRoughness = 0.08,
    point = positionWorld.xz,
    seconds = float(0),
  }: {
    bandHeight?: number
    porosity?: number
    wetRoughness?: number
    point?: UV
    seconds?: Scalar
  } = {},
) {
  const wetness = smoothstep(
    0,
    Math.max(0.35, Math.min(0.8, bandHeight)),
    signedDistance.toVar(),
  ).oneMinus()
  const exponent = 1 + 0.6 * Math.max(0, Math.min(1, porosity))
  const sheen = Math.max(0.04, Math.min(0.12, wetRoughness))
  const pooled = wetness.mul(wetness).mul(smoothstep(0.01, 0.025, footprint(point)).oneMinus())
  // Phase drift breaks up the regular interference grid of two straight wave trains.
  const gust = point.dot(vec2(13, -17)).add(seconds.mul(0.73)).sin().mul(1.5)
  const wave = point.dot(vec2(53, 26)).add(gust).add(seconds.mul(1.7)).sin()
  const chop = point.dot(vec2(72, -9)).sub(gust).sub(seconds.mul(2.1)).sin()
  const waves = vec2(wave.add(chop.mul(0.36)), wave.mul(0.5).sub(chop.mul(0.24)))
  return {
    wetness,
    albedo: mix(albedo, albedo.max(0).pow(exponent), wetness),
    roughness: mix(roughness, roughness.min(sheen), wetness),
    ripple: waves.mul(pooled).mul(0.018),
  }
}

type SurfaceSlot = 'map' | 'normalMap' | 'roughnessMap' | 'metalnessMap' | 'aoMap'
const masks = ['roughnessMap', 'metalnessMap', 'aoMap'] as const

function repeating(map: Texture) {
  return (
    map.channel === 0 &&
    map.wrapS === RepeatWrapping &&
    map.wrapT === RepeatWrapping &&
    (map.minFilter === LinearMipmapLinearFilter || map.minFilter === LinearMipmapNearestFilter) &&
    (map.generateMipmaps || (map.mipmaps?.length ?? 0) > 1)
  )
}

/** Only a finish that asks for it, or is known to have no pattern, may have its picture shifted. */
function mayShift(material: Material) {
  const mode = material.userData?.antiTiling
  return mode === 'hex' || mode === 'fast' || (mode !== 'off' && isUnpatterned(material))
}

/** Structural choices only. Live transforms, repeat spans and shoreline planes are draw inputs. */
export function dryFinish(material: MeshStandardNodeMaterial) {
  const { map, normalMap: normal, userData: data } = material
  if (
    material.transparent ||
    material.alphaTest > 0 ||
    material.alphaHash ||
    material.alphaMap ||
    material.alphaTestNode ||
    material.normalNode ||
    material.aoNode ||
    material.metalnessNode ||
    material.bumpMap ||
    material.displacementMap ||
    data?.isGlass ||
    data?.isWaterReflector ||
    resolvePomHeight(material)
  )
    return
  const path = map?.userData.pascalTextureRef?.src ?? map?.userData.pascalTextureCacheKey
  const source =
    typeof path === 'string' && !/^(data|blob):/i.test(path)
      ? path.split(/[?#]/)[0]?.replace(/^(?:https?:)?\/\/[^/]+/i, '')
      : ''
  const name = `${material.name} ${data?.finish ?? ''} ${map?.name ?? ''} ${source ?? ''}`
  const wet =
    Number.isFinite(data?.waterLevelM) ||
    Number.isFinite(data?.waterDistanceM) ||
    shoreline(data?.waterEdgeXZ) ||
    /pool[ _-]?(side|deck|surround)/i.test(name)
  // A shoreline may darken authored tiles without ever moving the grout.
  const wetOnly = wet ? ({ mode: 'off', wet, key: 'wet' } as const) : undefined
  if (
    !map ||
    !mayShift(material) ||
    (Number.isFinite(data?.repeatSpan) && data.repeatSpan < STOCHASTIC_MIN_REPEAT_SPAN) ||
    !repeating(map) ||
    (normal &&
      (material.normalMapType !== TangentSpaceNormalMap ||
        normal.format === RGFormat ||
        normal.format === RED_GREEN_RGTC2_Format ||
        normal.format === RG11_EAC_Format))
  )
    return wetOnly
  // Only coherent PBR sets. A separate baked AO UV set stays on its native lookup.
  for (const other of [normal, material.roughnessMap, material.metalnessMap]) {
    if (other && (!repeating(other) || !sharesPomUvs(other, map))) return wetOnly
  }
  const ao = !!(material.aoMap && repeating(material.aoMap) && sharesPomUvs(material.aoMap, map))
  const mode = data?.antiTiling === 'hex' ? 'hex' : 'fast'
  // Preserve ORM aliasing in the program key as well as in the actual graph.
  const layout = masks.map((slot) =>
    material[slot] ? masks.findIndex((k) => material[k] === material[slot]) : -1,
  )
  return { mode, wet, ao, key: `${mode}:${+wet}:${+ao}:${layout.join(',')}` } as const
}

function shoreline(edge: unknown): edge is [number, number, number] {
  return (
    Array.isArray(edge) &&
    edge.length === 3 &&
    edge.every(Number.isFinite) &&
    Math.hypot(edge[0], edge[1]) > 1e-6
  )
}

type UvExtent = { version: number; x: number; y: number }
const spans = new WeakMap<BufferAttribute | InterleavedBufferAttribute, UvExtent>()

// World-mapped slabs often have texture.repeat = 1 but span many UV cells.
// Cache only the untransformed extent, never eligibility on a shared preset.
function uvExtent(geometry: BufferGeometry): UvExtent | null {
  const a = geometry.getAttribute('uv')
  if (!a?.count) return null
  const version = 'data' in a ? a.data.version : a.version
  let span = spans.get(a)
  if (!span || span.version !== version) {
    let x = Infinity,
      y = Infinity,
      u = -Infinity,
      v = -Infinity
    for (let i = 0; i < a.count; i++) {
      const s = a.getX(i),
        t = a.getY(i)
      x = Math.min(x, s)
      y = Math.min(y, t)
      u = Math.max(u, s)
      v = Math.max(v, t)
    }
    span = { version, x: u - x, y: v - y }
    spans.set(a, span)
  }
  return span
}

function repeatSpan(geometry: BufferGeometry, map: Texture | null) {
  const span = uvExtent(geometry)
  if (!span) return 0
  if (!map) return Math.max(span.x, span.y)
  if (map.matrixAutoUpdate) map.updateMatrix()
  const e = map.matrix.elements
  return Math.max(
    Math.abs(e[0]) * span.x + Math.abs(e[3]) * span.y,
    Math.abs(e[1]) * span.x + Math.abs(e[4]) * span.y,
  )
}

/** Maps still loading may turn the finish on later, so their spans already matter. */
function readsUvSpan(material: MeshStandardNodeMaterial): boolean {
  // Any other finish keeps its UVs whatever lands, and its batches whole.
  if (Number.isFinite(material.userData?.repeatSpan) || !mayShift(material)) return false
  if (Number(material.userData?.pendingTextures) > 0) return true
  const finish = material.map ? dryFinish(material) : undefined
  return finish !== undefined && finish.mode !== 'off'
}

/** True when `material` samples `geometry` stochastically. Always false for other finishes. */
export function hasWideUvSpan(geometry: BufferGeometry, material: Material): boolean {
  const surface = material as MeshStandardNodeMaterial
  return readsUvSpan(surface) && repeatSpan(geometry, surface.map) >= STOCHASTIC_MIN_REPEAT_SPAN
}

/**
 * Merging pieces with offset UVs widens the attribute extent and would switch the finish on.
 * Record the widest single piece on `merged` so each one keeps the sampling it had alone.
 */
export function inheritUvSpan(
  merged: BufferGeometry,
  pieces: readonly BufferGeometry[],
  material: Material,
): void {
  const uvs = merged.getAttribute('uv')
  const surface = material as MeshStandardNodeMaterial
  if (!uvs || !readsUvSpan(surface)) return
  let widest: UvExtent | null = null
  let best = -1
  for (const piece of pieces) {
    const span = repeatSpan(piece, surface.map)
    if (span <= best) continue
    best = span
    widest = uvExtent(piece)
  }
  if (widest)
    spans.set(uvs, {
      version: 'data' in uvs ? uvs.data.version : uvs.version,
      x: widest.x,
      y: widest.y,
    })
}

// World-space signed shoreline n.x*x + n.z*z + c, positive towards dry land.
function shorelineDistance() {
  const plane = new Vector4()
  const edge = uniform(plane).onObjectUpdate(({ material }) => {
    const data = material!.userData
    const line = data.waterEdgeXZ
    if (shoreline(line)) {
      const [x, z, c] = line
      return plane.set(x, 0, z, c).multiplyScalar(1 / Math.hypot(x, z))
    }
    if (Number.isFinite(data.waterLevelM)) return plane.set(0, 1, 0, -data.waterLevelM)
    return plane.set(0, 0, 0, Number.isFinite(data.waterDistanceM) ? data.waterDistanceM : 0.25)
  })
  return positionWorld.dot(edge.xyz).add(edge.w)
}

/** Build only on a compile-local material. The source retains its maps and finish for export. */
export function applyDryFinish(
  local: MeshStandardNodeMaterial,
  finish: Pick<NonNullable<ReturnType<typeof dryFinish>>, 'mode' | 'wet'> & { ao?: boolean },
) {
  if (finish.mode === 'off') {
    if (!finish.wet) return
    const color = vec4((local.colorNode ?? materialColor) as Node<'vec4'>)
    const rough = (local.roughnessNode ?? materialRoughness) as Scalar
    const band = applyWetnessBand(color.rgb, rough, shorelineDistance())
    local.colorNode = vec4(band.albedo, color.a)
    local.roughnessNode = band.roughness
    return
  }
  if (!local.map) return
  // Let the finish owner remove only its own nodes, keeping custom graphs intact.
  const surface: MeshStandardNodeMaterial = Object.create(local)
  surface.userData = { ...local.userData }
  applyFinishDetail(surface, false, false)
  if (surface.colorNode || surface.roughnessNode) return

  const matrix = uniform(new Matrix3()).onObjectUpdate(({ material }) => {
    const map = (material as MeshStandardNodeMaterial).map!
    if (map.matrixAutoUpdate) map.updateMatrix()
    return map.matrix
  })
  const enabled = uniform(1).onObjectUpdate(({ object, material }) => {
    const m = material as MeshStandardNodeMaterial
    const span = m.userData.repeatSpan
    const repeats = Number.isFinite(span) ? span : repeatSpan((object as Mesh).geometry, m.map!)
    return repeats >= STOCHASTIC_MIN_REPEAT_SPAN ? 1 : 0
  })
  const coord = matrix.mul(vec3(uv(), 1)).xy
  const plan = createStochasticUvWeights(coord, { mode: finish.mode })!
  plan.fade = plan.fade.max(enabled.oneMinus())
  const samples = new Map<Texture, Node<'vec4'>>()
  const read = (slot: SurfaceSlot) => {
    const map = local[slot]!
    const mask = slot !== 'map' && slot !== 'normalMap'
    const shared = mask && samples.get(map)
    if (shared) return shared
    const base = texture(map, coord)
    base.mergeable = false
    const value = sampleStochasticHex(base, plan, slot === 'normalMap' ? 'normal' : 'color', slot)
    if (mask) samples.set(map, value)
    return value
  }
  const scalar = (slot: string) => materialReference(slot, 'float') as unknown as Scalar
  const color = read('map')
  const tint = materialReference('color', 'color') as unknown as RGB
  let albedo = color.rgb.mul(tint)
  let rough = scalar('roughness')
  if (local.roughnessMap) rough = rough.mul(read('roughnessMap').g)
  if (local.metalnessMap) local.metalnessNode = scalar('metalness').mul(read('metalnessMap').b)
  if (finish.ao && local.aoMap)
    local.aoNode = mix(float(1), read('aoMap').r, scalar('aoMapIntensity'))

  const point = positionWorld.xz.add(positionWorld.y.mul(vec2(0.61, -0.79)))
  const normal = local.normalMap ? read('normalMap') : vec4(0.5, 0.5, 1, 1)
  const scale = materialReference('normalScale', 'vec2') as unknown as UV
  let slope = normal.xy.mul(2).sub(1).mul(scale)
  const macro = applyMacroVariation(albedo, rough)
  const amount = plan.fade.oneMinus()
  albedo = mix(albedo, macro.albedo, amount)
  rough = mix(rough, macro.roughness, amount)
  slope = slope.add(microDetailNormal(point).mul(amount))
  if (finish.wet) {
    const band = applyWetnessBand(albedo, rough, shorelineDistance(), {
      point,
      seconds: time,
    })
    albedo = band.albedo
    rough = band.roughness
    slope = slope.mul(band.wetness.mul(0.72).oneMinus()).add(band.ripple)
  }
  local.colorNode = vec4(albedo, color.a)
  local.roughnessNode = rough
  local.normalNode = normalMap(vec3(slope.mul(0.5).add(0.5), normal.z))
}
