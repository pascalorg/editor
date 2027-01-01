/*!
 * Garden-focused TSL adaptation of loverocks geology-detail.glsl and surface-detail.glsl.
 * @license MIT Copyright (c) 2026 wrong-nebula. See this package's LICENSE.
 * Procedural mineral fabric only; no third-party maps or atmosphere code.
 */
import { type RockLevel, type RockNode, type RockSpan, rockCentre } from '@pascal-app/core'
import { type BufferGeometry, type Mesh, type Object3D, Vector3, Vector4 } from 'three'
import {
  attribute,
  color,
  Fn,
  float,
  mix,
  mx_fractal_noise_float,
  mx_noise_float,
  mx_worley_noise_float,
  normalViewGeometry,
  normalWorldGeometry,
  positionLocal,
  positionView,
  smoothstep,
  uniform,
  vec3,
} from 'three/tsl'
import { MeshStandardNodeMaterial, type Node } from 'three/webgpu'
import { ROCK_BASE_COLORS } from './colors'

export { ROCK_BASE_COLORS }

export type RockGeologyData = {
  cx: number
  footY: number
  cz: number
  spanH: number
  sx: number
  sy: number
  sz: number
  weather: number
  moss: number
  lichen: number
  traceA: number
  traceB: number
}

export type RockGeologyKeyOptions = {
  rockType: RockNode['rockType']
  strata: boolean
  moss: number
  lichen: number
  level: RockLevel
}

type GeologyGraph = {
  colorNode: Node<'vec3'>
  roughnessNode: Node<'float'>
  normalNode: Node<'vec3'> | null
}

type GeologyInputs = {
  localPos: Node<'vec3'>
  spanH: Node<'float'>
  seed: Node<'vec3'>
  params: Node<'vec4'>
  traceB: Node<'float'>
}

const DEFAULT_ROCK_GEOLOGY: RockGeologyData = {
  cx: 0,
  footY: -0.3,
  cz: 0,
  spanH: 2.7,
  sx: 0,
  sy: 0,
  sz: 0,
  weather: 0.35,
  moss: 0,
  lichen: 0,
  traceA: 0.45,
  traceB: -0.2,
}

export function computeRockGeologyData(
  rock: RockNode,
  span: RockSpan = { footY: -0.3, topY: rock.height },
): RockGeologyData {
  const [cx, cz] = rockCentre(rock.polygon)
  const seed = rock.seed >>> 0
  return {
    cx,
    footY: span.footY,
    cz,
    spanH: Math.max(1e-4, span.topY - span.footY),
    sx: (seed % 251) * 0.137,
    sy: ((seed >>> 8) % 241) * 0.173,
    sz: ((seed >>> 16) % 239) * 0.193,
    weather: rock.weathering,
    moss: rock.moss,
    lichen: rock.lichen,
    traceA: 0.45 + (seed % 13) * 0.063,
    traceB: ((seed >>> 4) % 11) * 0.057 - 0.2,
  }
}

export function rockGeologyCacheKey(options: RockGeologyKeyOptions): string {
  return `${options.rockType}:${options.level}:${Boolean(options.strata)}:${options.moss > 0}:${options.lichen > 0}`
}

const noise = (p: Node<'vec3'>) => mx_noise_float(p).mul(0.5).add(0.5)
const fbm = (p: Node<'vec3'>, octaves = 3) =>
  mx_fractal_noise_float(p, octaves, 2.13, 0.5).mul(0.5).add(0.5)
const fade = (footprint: Node<'float'>, frequency: number) =>
  smoothstep(0.3, 0.9, footprint.mul(frequency)).oneMinus()
const mask = (value: Node<'float'>, threshold: Node<'float'> | number) => {
  const width = value.fwidth().mul(0.75).max(0.012)
  const edge = typeof threshold === 'number' ? float(threshold) : threshold
  return smoothstep(edge.sub(width), edge.add(width), value)
}

/**
 * Screen-space surface gradient for a procedural height in metres. UV differencing cannot
 * perturb a position-driven field. Guard grazing/degenerate derivatives and bound the slope.
 */
function reliefNormal(height: Node<'float'>) {
  return Fn(() => {
    const n = normalViewGeometry.normalize().toVar()
    const dx = positionView.dFdx().toVar()
    const dy = positionView.dFdy().toVar()
    const r1 = dy.cross(n).toVar()
    const r2 = n.cross(dx).toVar()
    const determinant = dx.dot(r1).toVar()
    const gradient = r1
      .mul(height.dFdx())
      .add(r2.mul(height.dFdy()))
      .mul(determinant.sign())
      .div(determinant.abs().max(1e-10))
    const bounded = gradient.div(gradient.length().max(0.65).div(0.65))
    return n.sub(bounded).normalize()
  })()
}

function buildRockGeologyGraph(
  options: RockGeologyKeyOptions,
  inputs: GeologyInputs,
): GeologyGraph {
  const { rockType, level } = options
  const hasMoss = options.moss > 0
  const hasLichen = options.lichen > 0

  const p = inputs.localPos
  // Bounded seed translations keep detail stable across placement and avoid loss of GPU precision.
  const q = p.add(inputs.seed)
  const height = p.y.div(inputs.spanH)
  const footprint = p.dFdx().length().max(p.dFdy().length()).max(1e-6)
  const broad = fbm(q.mul(1.7), level === 'near' ? 3 : 2)
  const weather = inputs.params.x
  const mossAmount = inputs.params.y
  const lichenAmount = inputs.params.z

  let stone: Node<'vec3'> = color(ROCK_BASE_COLORS[rockType]).mul(broad.mul(0.32).add(0.81))
  let roughness: Node<'float'> = float(rockType === 'river' ? 0.56 : 0.82)
  let relief: Node<'float'> = float(0)

  // Finite, bent joint traces, a broader oxidised rind and pale healed veinlets.
  const warp = broad.sub(0.5).mul(0.065)
  const traceA = p.x
    .mul(0.29)
    .add(p.y.mul(0.84))
    .add(p.z.mul(0.18))
    .add(warp)
    .sub(inputs.params.w)
    .abs()
  const traceB = p.z
    .mul(0.73)
    .sub(p.x.mul(0.21))
    .add(p.y.mul(0.18))
    .add(warp)
    .sub(inputs.traceB)
    .abs()
  const trace = traceA.min(traceB)
  const lineWidth = trace.fwidth().max(0.0015)
  const finite = smoothstep(0.26, 0.58, broad)
  const crack = smoothstep(float(0.004).sub(lineWidth).max(0), lineWidth.add(0.009), trace)
    .oneMinus()
    .mul(finite)
    .mul(rockType === 'river' ? 0.2 : 1)
  const rind = smoothstep(0.012, weather.mul(0.07).add(0.065), trace).oneMinus().mul(finite)

  if (level === 'near') {
    // Mineral grain at three scales fades to its mean when subpixel, not a noisy distant shimmer.
    const grain = noise(q.mul(34)).sub(0.5).mul(fade(footprint, 34))
    const fine = noise(q.mul(102)).sub(0.5).mul(fade(footprint, 102))
    const grit = noise(q.mul(230)).sub(0.5).mul(fade(footprint, 230))
    stone = stone.mul(grain.mul(0.15).add(fine.mul(0.08)).add(1))
    relief = grain.mul(weather.mul(0.002).add(0.0025)).add(fine.mul(0.0008)).add(grit.mul(0.00025))

    if (rockType === 'granite') {
      // Warped feldspar phenocrysts in an interlocking quartz/plagioclase groundmass,
      // with ragged mafic clusters. Not a uniform Voronoi colour mosaic.
      const warp3 = vec3(
        noise(q.mul(15.3)),
        noise(q.mul(15.3).add(5.1)),
        noise(q.mul(15.3).add(9.7)),
      ).sub(0.5)
      const crystals = mx_worley_noise_float(q.add(warp3.mul(0.035)).mul(vec3(25.8, 33, 28.8)))
      const feldspar = smoothstep(0.12, 0.24, crystals).mul(
        smoothstep(0.42, 0.62, crystals).oneMinus(),
      )
      const white = mask(fbm(q.mul(45)).add(noise(q.mul(123)).sub(0.5).mul(0.18)), 0.45)
      const mafics = mask(fbm(q.mul(64)).add(fbm(q.mul(8.1)).sub(0.5).mul(0.16)), 0.65)
      const quartz = mix(color('#959997'), color('#d4d2c9'), white)
      const pink = mix(color('#b99c8d'), color('#d8b8a5'), noise(q.mul(63)))
      let fabric = mix(quartz, pink, feldspar.mul(0.67))
      fabric = mix(fabric, color('#42413c'), mafics.mul(0.88))
      stone = mix(color(ROCK_BASE_COLORS.granite), fabric, fade(footprint, 45)).mul(
        grain.mul(0.1).add(0.97),
      )
      roughness = mix(weather.mul(0.2).add(0.58), weather.mul(0.22).add(0.43), mafics)
      relief = relief.add(crystals.mul(0.0007).mul(fade(footprint, 33)))
    } else if (rockType === 'volcanic') {
      const pores = mx_worley_noise_float(q.mul(28))
      const cavities = smoothstep(0.12, 0.28, pores).oneMinus().mul(fade(footprint, 28))
      const rust = smoothstep(0.5, 0.72, broad)
      stone = mix(stone, color('#6c4939'), rust.mul(0.38))
      stone = stone.mul(cavities.mul(0.58).oneMinus())
      roughness = float(0.95)
      relief = relief.sub(cavities.mul(0.007))
    } else if (rockType === 'river') {
      // A thin healed fracture through the stone, not a noise contour that closes into loops.
      const vein = p.y
        .add(p.x.mul(0.26))
        .sub(p.z.mul(0.13))
        .add(noise(q.mul(3.2)).sub(0.5).mul(0.035))
        .add(noise(q.mul(19)).sub(0.5).mul(0.003))
        .sub(inputs.spanH.mul(0.42))
        .abs()
      const veinWidth = vein.fwidth().max(0.001)
      const quartz = smoothstep(
        float(0.004).sub(veinWidth).max(0),
        veinWidth.add(0.008),
        vein,
      ).oneMinus()
      stone = mix(stone, color('#b5b5a7'), quartz.mul(0.28))
      relief = relief.mul(0.23)
    }
  }

  if (options.strata || rockType === 'fjord' || rockType === 'stacked' || rockType === 'stepping') {
    const bed = p.y.add(p.x.mul(0.13)).add(p.z.mul(0.07)).add(broad.mul(0.075))
    const phase = bed.mul(rockType === 'fjord' ? 38 : 24)
    const layers = phase.sin().mul(0.5).add(0.5)
    const filtered = mix(float(0.5), layers, smoothstep(0.3, 1, phase.fwidth()).oneMinus())
    stone = mix(stone, color(rockType === 'fjord' ? '#555f66' : '#77664f'), filtered.mul(0.16))
    if (level === 'near') relief = relief.add(filtered.mul(0.0018))
  }
  stone = mix(stone, color('#8a7961'), rind.mul(weather.mul(0.24)))
  stone = stone.mul(crack.mul(0.64).oneMinus())
  if (level === 'near') relief = relief.sub(crack.mul(weather.mul(0.003).add(0.004)))

  const up = hasMoss || hasLichen ? smoothstep(0.1, 0.82, normalWorldGeometry.y) : null
  let moss: Node<'float'> | null = null
  if (hasMoss && up) {
    // Moss favours catchment, damp basal margins and sheltered joints. World geometry normals
    // avoid feeding the perturbed normal back into its own habitat/normal calculation.
    const base = smoothstep(0.06, 0.32, height).oneMinus()
    const habitat = up.mul(0.65).add(base.mul(0.52)).add(rind.mul(0.65)).clamp()
    const colonies = smoothstep(
      float(0.64).sub(mossAmount.mul(0.43)),
      float(0.83).sub(mossAmount.mul(0.36)),
      broad.add(habitat.mul(0.28)),
    )
    let mossMask = colonies.mul(habitat).mul(mossAmount.mul(2.2).min(1))
    const cushionedMoss = rockType !== 'river' && rockType !== 'stacked'
    if (cushionedMoss) {
      // Moist catchments support opaque colonies with a ragged boundary, not a
      // translucent green wash. Amount controls their extent; habitat keeps bare faces.
      const edge = float(0.76).sub(mossAmount.mul(0.4))
      const colonyField = broad.add(habitat.mul(0.18))
      const halfWidth = colonyField.fwidth().mul(1.25).add(0.0275)
      const midpoint = edge.add(0.0275)
      mossMask = smoothstep(midpoint.sub(halfWidth), midpoint.add(halfWidth), colonyField)
        .mul(smoothstep(0.18, 0.52, habitat))
        .mul(mossAmount.mul(2.2).min(1))
    }
    let mossColor: Node<'vec3'> = cushionedMoss
      ? mix(color('#2e451e'), color('#667d46'), smoothstep(0.25, 0.75, broad))
      : mix(color('#394527'), color('#6e7941'), broad)
    if (level === 'near') {
      const cushions = noise(q.mul(19)).mul(fade(footprint, 19))
      const fibres = noise(q.mul(145)).sub(0.5).mul(fade(footprint, 145))
      mossColor = mossColor.mul(cushions.mul(0.22).add(fibres.mul(0.18)).add(0.88))
      relief = relief
        .mul(mossMask.oneMinus())
        .add(cushions.mul(mossMask).mul(cushionedMoss ? 0.009 : 0.006))
      if (cushionedMoss) relief = relief.add(fibres.mul(0.0013).add(0.0025).mul(mossMask))
    }
    stone = mix(stone, mossColor, mossMask)
    roughness = mix(roughness, float(0.97), mossMask)
    moss = mossMask
  }

  if (hasLichen && up) {
    const colonyNoise = level === 'near' ? noise(q.mul(12.5)) : broad
    let lichen = mask(colonyNoise.add(up.mul(0.12)), float(0.8).sub(lichenAmount.mul(0.31))).mul(
      lichenAmount,
    )
    if (moss) lichen = lichen.mul(moss.oneMinus())
    stone = mix(stone, mix(color('#a3a379'), color('#c1b98e'), broad), lichen)
    roughness = mix(roughness, float(0.94), lichen)
  }

  return {
    colorNode: stone,
    roughnessNode: roughness,
    // The far graph never constructs Voronoi, grain, fibre or derivative-normal work.
    normalNode: level === 'near' ? reliefNormal(relief) : null,
  }
}

const cachedObjectGraphs = new Map<string, GeologyGraph>()
const cachedBatchedGraphs = new Map<string, GeologyGraph>()

function readObjectGeology(object: Object3D | null | undefined): RockGeologyData {
  const own = object?.userData?.rockGeology as RockGeologyData | undefined
  if (own) return own
  const material = (object as Mesh | undefined)?.material
  const matDefault =
    material && !Array.isArray(material)
      ? (material.userData?.rockGeologyDefault as RockGeologyData | undefined)
      : undefined
  return matDefault ?? DEFAULT_ROCK_GEOLOGY
}

function getObjectGeologyGraph(options: RockGeologyKeyOptions): GeologyGraph {
  const key = rockGeologyCacheKey(options)
  let graph = cachedObjectGraphs.get(key)
  if (!graph) {
    const uOriginSpan = uniform(new Vector4()).onObjectUpdate(({ object }, self) => {
      const g = readObjectGeology(object)
      ;(self.value as Vector4).set(g.cx, g.footY, g.cz, g.spanH)
    })
    const uSeed = uniform(new Vector3()).onObjectUpdate(({ object }, self) => {
      const g = readObjectGeology(object)
      ;(self.value as Vector3).set(g.sx, g.sy, g.sz)
    })
    const uParams = uniform(new Vector4()).onObjectUpdate(({ object }, self) => {
      const g = readObjectGeology(object)
      ;(self.value as Vector4).set(g.weather, g.moss, g.lichen, g.traceA)
    })
    const uTraceB = uniform(0).onObjectUpdate(({ object }) => readObjectGeology(object).traceB)

    graph = buildRockGeologyGraph(options, {
      localPos: positionLocal.sub(uOriginSpan.xyz),
      spanH: uOriginSpan.w,
      seed: uSeed,
      params: uParams,
      traceB: uTraceB,
    })
    cachedObjectGraphs.set(key, graph)
  }
  return graph
}

function getBatchedGeologyGraph(options: RockGeologyKeyOptions): GeologyGraph {
  const key = rockGeologyCacheKey(options)
  let graph = cachedBatchedGraphs.get(key)
  if (!graph) {
    const rockLocal = attribute('aRockLocal', 'vec4')
    graph = buildRockGeologyGraph(options, {
      localPos: rockLocal.xyz,
      spanH: rockLocal.w,
      seed: attribute('aRockSeed', 'vec3'),
      params: attribute('aRockParams', 'vec4'),
      traceB: attribute('aRockTraceB', 'float'),
    })
    cachedBatchedGraphs.set(key, graph)
  }
  return graph
}

const viewportMaterials = new Map<string, { material: MeshStandardNodeMaterial; users: number }>()

/** Standalone builds own their material. In the viewport each unique geometry
 * holds one lease, including the far geometry shared with its shadow caster. */
export function rockMaterial(
  rock: RockNode,
  span: RockSpan = { footY: -0.3, topY: rock.height },
  level: RockLevel = 'near',
  owner?: BufferGeometry,
): MeshStandardNodeMaterial {
  const options = {
    rockType: rock.rockType,
    strata: Boolean(rock.strata),
    moss: rock.moss,
    lichen: rock.lichen,
    level,
  }
  const create = () => {
    const material = new MeshStandardNodeMaterial({
      color: ROCK_BASE_COLORS[rock.rockType],
      metalness: 0,
      roughness: 0.86,
    })
    material.name = `rock-geology-${rock.rockType}-${level}`
    const graph = getObjectGeologyGraph(options)
    material.colorNode = graph.colorNode
    material.roughnessNode = graph.roughnessNode
    if (graph.normalNode) material.normalNode = graph.normalNode
    return material
  }
  if (!owner) {
    const material = create()
    material.userData.rockGeologyDefault = computeRockGeologyData(rock, span)
    return material
  }

  const key = rockGeologyCacheKey(options)
  let entry = viewportMaterials.get(key)
  if (!entry) {
    // Shared uniforms read each mesh's own rockGeology on object update.
    const material = create()
    material.userData.__pascalCachedMaterial = true
    entry = { material, users: 0 }
    viewportMaterials.set(key, entry)
  }
  const lease = entry
  lease.users++
  const release = () => {
    owner.removeEventListener('dispose', release)
    if (--lease.users === 0) {
      viewportMaterials.delete(key)
      lease.material.dispose()
    }
  }
  owner.addEventListener('dispose', release)
  return lease.material
}

/** Attribute-driven geology material for batched static rock meshes (zero per-rock uniform limits). */
export function createBatchedRockMaterial(
  options: RockGeologyKeyOptions,
): MeshStandardNodeMaterial {
  const material = new MeshStandardNodeMaterial({
    color: ROCK_BASE_COLORS[options.rockType],
    metalness: 0,
    roughness: 0.86,
  })
  material.name = `rock-batched-geology-${options.rockType}-${options.level}`
  const graph = getBatchedGeologyGraph(options)
  material.colorNode = graph.colorNode
  material.roughnessNode = graph.roughnessNode
  if (graph.normalNode) material.normalNode = graph.normalNode
  return material
}
