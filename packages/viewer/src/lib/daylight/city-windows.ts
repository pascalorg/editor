import { InterpolationSamplingType } from 'three'
import {
  abs,
  attribute,
  cameraPosition,
  dot,
  emissive,
  Fn,
  float,
  fract,
  fwidth,
  If,
  log2,
  max,
  mix,
  normalWorld,
  positionLocal,
  positionPrevious,
  positionWorld,
  pow,
  smoothstep,
  varying,
  vec3,
} from 'three/tsl'
import { MeshLambertNodeMaterial, type Node, type NodeBuilder } from 'three/webgpu'
import { buildingKind, type CityFragment, cityLight, STREET_M, ultraCityLight } from './city-facade'
import { isDaylightAtmosphere } from './look'
import { daylightUniforms, getActiveDaylightAtmosphere, isDaylightRenderer } from './runtime'

/** Display radiance of a lit window, on the scale of `ultraDistantCityWindows`. */
const WINDOW_LIGHT = 0.82
/** Glazed share of a bay, a little over the pane mask's own: far windows bloom into the wall. */
const GLAZED = 0.24
/** Smallest lit cell, in pixels. */
const CELL_PX = 1.6

/** Lamps by their colour temperature, as an eye used to daylight sees them. */
const K2700 = [1, 0.62, 0.27] as const
const K3200 = [1, 0.75, 0.46] as const
const K4800 = [1, 0.95, 0.88] as const
/** Television light, and the coloured floor a Dubai tower likes to show. */
const SCREEN = [0.5, 0.72, 1] as const
const CYAN = [0.2, 0.82, 1] as const
const GOLD = [1, 0.7, 0.24] as const

/** Uniform in 0–1. Takes no integers, so a wall far from the origin keeps its precision. */
const random = Fn(([seed]: [Node<'vec3'>]) => {
  const p = fract(seed.mul(0.1031)).toVar()
  p.addAssign(dot(p, p.zyx.add(31.32)))
  return fract(p.x.add(p.y).mul(p.z))
}).setLayout({
  name: 'cityRandom',
  type: 'float',
  inputs: [{ name: 'seed', type: 'vec3' }],
})

/**
 * Which cells of one wall are lit, how brightly, and in what tint. From `far` away half of them burn
 * twice as bright: a dim glow all over a wall turns brown, and a city at night is points of light.
 */
const litCells = Fn(
  ([cell, wall, share, office, far]: [
    Node<'vec2'>,
    Node<'float'>,
    Node<'float'>,
    Node<'float'>,
    Node<'float'>,
  ]) => {
    const lit = (dice: Node<'float'>, limit: Node<'float'>, half: number) =>
      dice
        .lessThan(limit)
        .select(far.oneMinus(), float(0))
        .add(dice.lessThan(limit.mul(half)).select(far.mul(2), float(0)))
    const id = vec3(cell, wall).toVar()
    const light = vec3(0).toVar()
    const tone = random(id.add(vec3(7.3, 1.9, 0))).toVar()
    If(office.greaterThan(0.5), () => {
      // Offices light whole floors, a few storeys in a row, and let them by suites of five bays.
      const floor = random(vec3(cell.y, wall, 2.3)).toVar()
      const run = random(vec3(cell.y.div(3).floor(), wall, 4.7))
      const suite = random(vec3(cell.x.div(5).add(floor).floor(), cell.y, wall))
      const occupied = suite.lessThan(0.84).and(tone.lessThan(0.93)).select(float(1), float(0))
      const white = mix(vec3(...K4800), vec3(...K3200), smoothstep(0.5, 0.62, suite))
      const accent = mix(vec3(...CYAN), vec3(...GOLD), smoothstep(0.98, 0.985, floor))
      light.assign(
        mix(white, accent, smoothstep(0.955, 0.96, floor))
          .mul(lit(run.mul(0.65).add(floor.mul(0.35)), share.add(0.1), 0.7))
          .mul(occupied),
      )
    }).Else(() => {
      const lamp = mix(vec3(...K2700), vec3(...K3200), tone.mul(1.25).min(1))
      light.assign(
        mix(lamp, vec3(...SCREEN), smoothstep(0.9, 0.94, tone)).mul(lit(random(id), share, 0.5)),
      )
    })
    return light.mul(mix(0.55, 1.45, random(id.add(vec3(3.7, 11.1, 0)))))
  },
).setLayout({
  name: 'cityLitCells',
  type: 'vec3',
  inputs: [
    { name: 'cell', type: 'vec2' },
    { name: 'wall', type: 'float' },
    { name: 'share', type: 'float' },
    { name: 'office', type: 'float' },
    { name: 'far', type: 'float' },
  ],
})

/** The tenants of a building: which walls share a floor, and whether it closes at six. */
export type Tenants = { seed: Node<'float'>; office: Node<'float'> }

/**
 * Lit windows of one wall of the schematic city. `bay.xy` counts its bays and its storeys down from
 * the roof, `corner` is the same all over the wall, `footprint` is how many bays a pixel spans.
 * It does not depend on where the camera stands: `emitterExpInv` undoes the exposure, so the same
 * window looks as bright from a lit room as from the street. Without `tenants` it is all homes.
 */
export function schematicWindowLight(
  bay: Node<'vec3'>,
  corner: Node<'vec3'>,
  footprint: Node<'float'>,
  tenants: Tenants = { seed: float(0), office: float(0) },
): Node<'vec3'> {
  return Fn(() => {
    const light = vec3(0).toVar()
    // Storey zero is the roof's: all its corners carry it.
    If(daylightUniforms.ultraNightGlow.greaterThan(0).and(bay.y.greaterThan(0.001)), () => {
      const { seed, office } = tenants
      // An office floor is lit all around its tower, a home behind one window.
      const wall = mix(random(corner), seed, office).mul(173).toVar()
      const share = mix(0.2, 0.5, random(mix(corner.yzx, vec3(seed.mul(911)), office).add(5.1)))
      const far = smoothstep(0.16, 0.55, footprint).toVar()
      // Past the size of a pixel, light whole groups of bays: single ones would shimmer.
      const level = log2(footprint.mul(CELL_PX).clamp(1, 16)).toVar()
      const group = pow(2, level.floor()).toVar()
      const lit = mix(
        litCells(bay.xy.div(group).floor(), wall.add(level.floor()), share, office, far),
        litCells(
          bay.xy.div(group.mul(2)).floor(),
          wall.add(level.floor()).add(1),
          share,
          office,
          far,
        ),
        level.fract(),
      )
      // The panes `createSchematicMaterial` tints by day, and the same fade to their average.
      const cell = bay.xy.fract().sub(0.5).abs()
      const pane = smoothstep(0.14, 0.24, cell.x)
        .oneMinus()
        .mul(smoothstep(0.18, 0.3, cell.y).oneMinus())
      const glazed = mix(pane, GLAZED, far)
      light.assign(
        lit
          .mul(glazed)
          .mul(daylightUniforms.ultraNightGlow)
          .mul(daylightUniforms.emitterExpInv)
          .mul(WINDOW_LIGHT),
      )
    })
    return light
  })()
}

/** The same value all over a triangle: that of its first corner. */
const flat = <T extends 'vec3' | 'vec4'>(name: string, type: T) =>
  varying(attribute<T>(name, type)).setInterpolation(
    InterpolationSamplingType.FLAT,
  ) as unknown as Node<T>

/** What `buildSchematicSurroundings` and `schematic-skyline.ts` wrote on the mesh. */
function cityFragment(): CityFragment {
  const bay = attribute<'vec3'>('aFacade', 'vec3')
  const plan = attribute<'vec4'>('aPlan', 'vec4').xyz
  const own = flat('aPlan', 'vec4')
  const span = fwidth(plan).toVar()
  return {
    bay,
    step: vec3(fwidth(bay.xy), 0).toVar(),
    plan,
    size: vec3(abs(own.x), abs(own.y), own.w).toVar(),
    seed: flat('aRise', 'vec4').w,
    texel: max(span.x, span.y, span.z).toVar(),
    normal: normalWorld,
    ray: positionWorld.sub(cameraPosition).toVar(),
  }
}

function schematicCityWindows(at: CityFragment): Node<'vec3'> {
  // Both triangles of a wall start at its first corner: a flat varying names the wall exactly,
  // where a plane rebuilt from derivatives would wobble two kilometres away.
  const corner = flat('position', 'vec3')
  const { curtain, house } = buildingKind(at)
  // Nobody lives above the roof, among the machines, or behind the shops on the street.
  const rented = at.plan.z
    .lessThanEqual(at.size.z.add(0.05))
    .and(at.plan.z.greaterThan(house.oneMinus().mul(STREET_M)))
    .select(float(1), float(0))
  return schematicWindowLight(at.bay, corner, max(at.step.x, at.step.y), {
    seed: at.seed,
    office: curtain,
  }).mul(rented)
}

const isCity = (builder: NodeBuilder) =>
  isDaylightRenderer(builder.renderer) && builder.geometry?.hasAttribute('aFacade') === true

/**
 * The schematic city (`buildSchematicSurroundings`) is one Lambert mesh, outside the standard
 * material hooks: without this its hundreds of blocks stay black at night, and near black by day.
 */
export function installCityWindows(): void {
  const proto = MeshLambertNodeMaterial.prototype as unknown as {
    setupLighting(this: MeshLambertNodeMaterial, builder: NodeBuilder): Node<'vec3'>
    setupPosition(this: MeshLambertNodeMaterial, builder: NodeBuilder): Node<'vec3'>
  }
  const setupLighting = proto.setupLighting
  proto.setupLighting = function (builder) {
    if (this.emissiveNode || !isCity(builder)) return setupLighting.call(this, builder)
    const at = cityFragment()
    this.emissiveNode = schematicCityWindows(at)
    try {
      const source = getActiveDaylightAtmosphere()
      return ultraCityLight({
        plain: vec3(setupLighting.call(this, builder)).toVar(),
        windows: emissive,
        at,
        horizon: (direction) =>
          isDaylightAtmosphere(source)
            ? source.fogRadiance(direction.normalize())
            : cityLight.sky.rgb,
        ownHaze: !(builder as unknown as { fogNode?: unknown }).fogNode,
      })
    } finally {
      this.emissiveNode = null
    }
  }

  // The crowns of the towers are folded flat into their roofs. Only Ultra draws them up.
  const setupPosition = proto.setupPosition
  proto.setupPosition = function (builder) {
    const position = setupPosition.call(this, builder)
    if (!isCity(builder)) return position
    const rise = attribute<'vec4'>('aRise', 'vec4').xyz.mul(daylightUniforms.ultraCloseLight)
    positionLocal.addAssign(rise)
    if ((builder as unknown as { needsPreviousData(): boolean }).needsPreviousData())
      positionPrevious.addAssign(rise)
    return position
  }

  for (const method of ['setupLighting', 'setupPosition'] as const)
    Object.defineProperty(proto, method, { enumerable: false })
}
