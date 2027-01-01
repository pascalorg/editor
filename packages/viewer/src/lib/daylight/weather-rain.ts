import { Data3DTexture, type Material, MathUtils, Vector3 } from 'three'
import {
  bool,
  dFdx,
  dFdy,
  diffuseColor,
  diffuseContribution,
  Fn,
  float,
  fract,
  If,
  int,
  max,
  metalness,
  mix,
  normalView,
  positionView,
  positionWorld,
  property,
  renderGroup,
  roughness,
  select,
  smoothstep,
  texture3D,
  uniform,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from 'three/tsl'
import type { MeshStandardNodeMaterial, Node } from 'three/webgpu'
import { create } from 'zustand'
import { applyGlassRain, cellHash, surfaceOf, toView } from './glass-rain-orientation'
import { rainDrivenNode, rainShelterNode } from './rain-shelter'
import { daylightRooms } from './rooms'
import { getMaxFragmentTextures } from './sampler-budget'
import { CELL_FAR, GRID_FAR } from './ultra-sdf-scene'
import type { createSdfVolume } from './ultra-sdf-volume'

/**
 * Rain on any scene: soaked and shining surfaces, puddles with drop rings, drips down the walls.
 * All of it is computed from the world position, so it needs no map, no tag and no authoring.
 * Materials carry a rain graph only from the first drop on Ultra until the ground is dry again
 * (`setRainProgram`): the rest of the time their shaders are the ones they had.
 */

export { cellHash }

type N = any
type Scalar = Node<'float'>
type RGB = Node<'vec3'>

const shared = (value: number) => uniform(value).setGroup(renderGroup)

export const rainUniforms = {
  /** Rain falling now, 0 to 1. */
  rainIntensity: shared(0),
  /** How soaked exposed surfaces are, 0 to 1. Rises in the rain and dries out after it. */
  rainWetness: shared(0),
  /** Share of level ground under standing water, 0 to 1. Fills and drains slower than the soak. */
  rainPuddleCoverage: shared(0),
  rainTime: shared(0),
}
const { rainIntensity, rainWetness, rainPuddleCoverage, rainTime } = rainUniforms

/** Rain of each weather. A weather that is not here is dry. */
export const RAIN_LEVEL: Readonly<Record<string, number>> = { drizzle: 0.35, rain: 0.7, storm: 1 }

/** A set `level` rains whatever the weather, 0 keeps it dry, and null follows the weather. */
export const useRain = create<{ level: number | null; setLevel: (level: number | null) => void }>(
  (set) => ({ level: null, setLevel: (level) => set({ level }) }),
)

export const rainLevel = (weather: string, level: number | null = useRain.getState().level) =>
  MathUtils.clamp(level ?? RAIN_LEVEL[weather] ?? 0, 0, 1)

/** Advances the weather by one frame. Nothing gets wet before the materials hold the rain. */
export function stepRain(target: number, delta: number, surfacesReady = true) {
  const dt = MathUtils.clamp(delta, 0, 0.1)
  const ramp = (node: { value: number }, to: number, up: number, down: number) => {
    const from = node.value
    node.value = from < to ? Math.min(to, from + up * dt) : Math.max(to, from - down * dt)
  }
  ramp(rainIntensity, target, 0.7, 0.7)
  if (surfacesReady) {
    ramp(rainWetness, target && Math.min(1, 0.45 + 0.8 * target), 0.05 + 0.1 * target, 1 / 30)
    ramp(rainPuddleCoverage, 0.62 * target, 0.02 + 0.05 * target, 1 / 40)
  }
  // It loops too late to be noticed, and early enough for the drops to keep their precision.
  rainTime.value = (rainTime.value + dt) % 1000
  coverReady.value = bound?.ready.value ?? 0
}

export function clearRain() {
  for (const node of [rainIntensity, rainWetness, rainPuddleCoverage]) node.value = 0
}

/** What the rain is changing on the surfaces of a still view, rings on open water included. */
export const rainMotion = () => [
  rainWetness.value,
  rainPuddleCoverage.value,
  rainIntensity.value && rainPuddleCoverage.value && rainTime.value,
]

/** What the rain reads of Ultra's distance field, which stays its owner's: `createSdfVolume`. */
export type RainCover = Pick<
  ReturnType<typeof createSdfVolume>,
  'ready' | 'cache0' | 'cache1' | 'centre0' | 'centre1'
>
let bound: RainCover | null = null
/** 1 while the field holds the scene. */
export const coverReady = shared(0)
// Three declares a sampler for a filterable texture even where it is only loaded from, and binds two
// nodes that start on one texture as one. So a field starts as its own nearest texture.
const NO_COVER = [0, 1].map(() => new Data3DTexture(new Uint8Array(4), 1, 1, 1))
for (const none of NO_COVER) none.needsUpdate = true

/** Give the rain the distance field that hides terraces, balconies and rooms from it, or null. */
export function bindRainCover(cover: RainCover | null) {
  bound = cover
  coverReady.value = cover?.ready.value ?? 0
}

/** The near (0) or far (1) field for one shader program. Build new ones for each: see `NO_COVER`. */
export const coverField = (cascade: 0 | 1) => ({
  field: texture3D(NO_COVER[cascade]!).onRenderUpdate(
    () => bound?.[`cache${cascade}`].value ?? NO_COVER[cascade]!,
  ),
  centre: uniform(new Vector3())
    .setGroup(renderGroup)
    .onRenderUpdate((_, self) => {
      if (bound) self.value.copy(bound[`centre${cascade}`].value)
    }),
})

const [GX, GY, GZ] = GRID_FAR
const CELL = CELL_FAR.toFixed(1)
/**
 * How open the sky is above a point: 1 in the open, 0 under a slab. It climbs the voxel column from
 * `start` metres up. The distance it reads there is the width of the empty space around, so it skips
 * that far without missing a slab, and it stops on voxel layers, where four loads interpolate as
 * a sampler would. A wall beside the point is not a cover: only what comes closer on the way up is.
 * The field knows a roof trim, a tree or sculpted ground by its box, which open ground and roof
 * slopes run through: from a start no farther out of a solid than `leave`, which is negative inside,
 * the climb first leaves that solid.
 */
export const RAIN_COVER_WGSL = `
fn rainCover(p:vec3f, start:f32, centre:vec3f, field:texture_3d<f32>, leave:f32) -> f32 {
  let at = (p - centre) / ${CELL} + vec3f(${GX / 2 - 0.5}, ${GY / 2 - 0.5}, ${GZ / 2 - 0.5});
  if(at.x < 0.0 || at.z < 0.0 || at.x >= ${GX - 1}.0 || at.z >= ${GZ - 1}.0){return 1.0;}
  let x = i32(floor(at.x));
  let z = i32(floor(at.z));
  let fx = fract(at.x);
  let fz = fract(at.z);
  let lift = max(0.0, at.y + start / ${CELL});
  var y = i32(floor(lift));
  var below = 0.0;
  var edge = 0.22;
  var open = 1.0;
  var inside = false;
  for(var i = 0; i < 16; i++) {
    if(y >= ${GY}){break;}
    let near = mix(textureLoad(field, vec3i(x, y, z), 0).a, textureLoad(field, vec3i(x + 1, y, z), 0).a, fx);
    let far = mix(textureLoad(field, vec3i(x, y, z + 1), 0).a, textureLoad(field, vec3i(x + 1, y, z + 1), 0).a, fx);
    var d = mix(near, far, fz);
    if(i == 0){below = d; y += 1; continue;}
    if(i == 1){d = mix(below, d, fract(lift)); inside = d <= leave;}
    if(inside) {
      inside = d <= 0.02;
      y += max(1, i32(floor(-d / ${CELL})));
      edge = clamp(0.9 * d, 0.04, 0.22);
      continue;
    }
    if(i == 1){edge = clamp(0.9 * d, 0.04, 0.22);}
    open = min(open, smoothstep(0.02, edge, d));
    if(open <= 0.0){return 0.0;}
    if(i > 1){y += max(1, i32(floor(d / ${CELL})));}
  }
  return open;
}`
/** `leave` of a surface under the sky: it is on the solid, or in the box of it. */
export const RAIN_LEAVE_SURFACE = 0.06
/**
 * `leave` of a falling drop. A wall or a ceiling that it is close to is never deeper than half of
 * the cell that the field makes it as thick as; the box of a hill is.
 */
export const RAIN_LEAVE_DROP = -(CELL_FAR / 2 + 0.01)

export const rainCoverNode = wgslFn(RAIN_COVER_WGSL) as unknown as (inputs: object) => Scalar

/**
 * 0 in an enclosed room, 1 outside it, on its roof and in rooms open to the sky. A room holds the
 * median height of its ceiling: under a pitched roof, what is `upright` 3 m above is still inside.
 */
export const outsideRooms = Fn(([at, upright]: [N, N]) => {
  const found: N = int(daylightRooms.roomAtNode(at)).toVar()
  const { room, header } = (daylightRooms as N).probeHeader(found)
  const [enclosed, , roof, ceiling, level] = header
  const pitched = upright.and(roof.x.sub(ceiling.w).lessThan(0.6))
  const under = at.y.sub(level.z).lessThanEqual(ceiling.w.add(float(pitched).mul(3)).add(0.02))
  // `room` is -1 above the ceiling, but three only loads the header where it is read.
  const enclosing = found.max(room).greaterThanEqual(0).and(enclosed.x.greaterThan(0.5))
  return select(enclosing.and(under), 0, 1)
}) as unknown as (at: RGB, upright: Node<'bool'>) => Scalar

/**
 * The field in the air, and the map of the roofs on a surface, are one texture more than the scene
 * pass budgets for. Lights, shadows, rooms and probes bind 23 at the most before a material's own
 * `maps`: read it only where the device has more.
 */
export const canReadCover = (renderer: unknown, maps = 0) =>
  program === 'cover' && getMaxFragmentTextures(renderer) - maps > 23

const isUpright = (normal: RGB) => normal.y.abs().lessThan(0.5)
/** `outsideRooms` in front of a surface, at `reach` metres, or behind it where that is negative. */
export const openSide = (normal: RGB, reach = 0.3) =>
  // Clear of the 20 cm the room map runs past a wall, and of the 12 cm it takes a floor for.
  outsideRooms(
    positionWorld.add(normal.mul(vec3(reach, Math.sign(reach) * 0.18, reach))),
    isUpright(normal),
  )
/** The same for a pane, which stands in the middle of its wall, and often across the map's cells. */
export const PANE_SIDE_M = 0.5

/**
 * How much rain reaches this fragment, whose outer face looks along `normal`. A surface has the map
 * of the roofs alone, which has the rooms in it: with a look into the map of the rooms as well, the
 * compiler of a Mac aborts on what is lit by six lamps at night.
 */
function rainExposure(normal: RGB, glass: Glass | null, cover: boolean): Scalar {
  if (!glass) {
    if (!cover) return openSide(normal)
    // A wall is judged clear of its own roof, and is under one up to the ceiling.
    const below = normal.y.abs().oneMinus().mul(-0.5)
    return rainShelterNode(positionWorld.add(vec3(normal.x.mul(0.8), below, normal.z.mul(0.8))))
  }
  const open: N = openSide(normal, PANE_SIDE_M).toVar()
  // A pane is wet when either of its faces is out in the rain, which a gale drives onto a facade
  // from the side: under a sail that leans out over it, or the ledges of the storeys above.
  const behind: N = openSide(normal, -PANE_SIDE_M).toVar()
  if (cover) {
    // A rooflight is in the slope of its own roof, and in the trim of it.
    const p = positionWorld.add(vec3(0, normal.y.abs().mul(0.35), 0))
    if (glass === 'glass') return max(open, behind).mul(rainShelterNode(p)) as Scalar
    open.mulAssign(rainDrivenNode(p, normal.xz))
    behind.mulAssign(rainDrivenNode(p, normal.xz.negate()))
  }
  return max(open, behind)
}

/** Smooth noise of 1 m cells that settles on its mean where a cell is as small as its pixel. */
const relief = Fn(
  ([at, footprint]: [Node<'vec2'>, Scalar]) => {
    const cell = at.floor().toVar()
    const t = smoothstep(vec2(0), vec2(1), fract(at)).toVar()
    const row = (y: number) =>
      mix(cellHash(cell.add(vec2(0, y))).x, cellHash(cell.add(vec2(1, y))).x, t.x)
    return mix(mix(row(0), row(1), t.y), 0.5, smoothstep(0.25, 0.75, footprint))
  },
  { at: 'vec2', footprint: 'float', return: 'float' },
) as N as (at: Node<'vec2'>, footprint: Scalar) => Scalar

type RainSurface = {
  /** World normal of the geometry, towards the viewer's side. */
  normal: RGB
  /** In the world. */
  point: RGB
  /** Size of a pixel on it, in metres. */
  footprint: Scalar
}
/** The water on it. */
type Water = { depth: Scalar; mask: Scalar; film: Scalar; slope: Scalar }

/** Where water stands on level ground: the low spots of a slow world-space relief, deepest first. */
function puddles({ normal, point, footprint }: RainSurface) {
  const octave = (size: number, shift: number) =>
    relief(point.xz.div(size).add(shift), footprint.div(size))
  const depth = octave(2.9, 0)
    .mul(0.65)
    .add(octave(1.1, 17.3).mul(0.25))
    .add(octave(0.37, 5.1).mul(0.1))
    .toVar()
  const shore = mix(0.92, 0.32, rainPuddleCoverage)
  const mask = smoothstep(shore, shore.add(0.07), depth)
    .mul(smoothstep(0, 0.04, rainPuddleCoverage))
    .mul(smoothstep(0.78, 0.92, normal.y))
  return { depth, mask }
}

/** Slope along x and z of the rings that drops open in standing water. */
function dropRings({ point, footprint }: RainSurface): Node<'vec2'> {
  const slope = vec2(0).toVar()
  for (const [size, shift, rate] of [
    [0.42, 0, 0.9],
    [0.29, 13.7, 1.2],
  ] as const) {
    const at = point.xz.div(size).add(shift).toVar()
    const cell = at.floor().toVar()
    const life = rainTime.mul(rate).add(cellHash(cell).x).toVar()
    const age = fract(life).toVar()
    // Each life of a cell drops somewhere else in it, far enough in for its ring to stay inside.
    const random = cellHash(cell.add(life.floor().mul(vec2(7, 3)))).toVar()
    const from = fract(at).sub(0.5).sub(random.xy.sub(0.5).mul(0.36)).toVar()
    const reach = from.length().max(1e-3).toVar()
    const x = reach.sub(age.mul(0.3)).div(0.045).toVar()
    const fade = age
      .oneMinus()
      .pow2()
      .mul(smoothstep(0, 0.08, age))
    const lit = smoothstep(random.z, random.z.add(0.1), rainIntensity)
    // A ring thinner than its pixel would only shimmer.
    const sharp = smoothstep(0.35, 1.2, footprint.div(size * 0.045)).oneMinus()
    const steep = x.mul(x.pow2().negate().exp()).mul(-0.44)
    slope.addAssign(from.div(reach).mul(steep).mul(fade).mul(lit).mul(sharp))
  }
  return slope as unknown as Node<'vec2'>
}

/** Drops that run down a wall, each with the wet trail it leaves above it. */
function wallDrips({ normal, point, footprint }: RainSurface) {
  const column = point.z.mul(normal.x).sub(point.x.mul(normal.z)).div(0.09).toVar()
  const random = cellHash(vec2(column.floor(), 7)).toVar()
  const sway = point.y.mul(9).add(random.x.mul(40)).sin().mul(0.14)
  const across = fract(column).sub(0.5).add(sway).div(0.16).toVar()
  const speed = random.y.mul(4).floor().add(2).mul(0.1)
  const trail = fract(point.y.div(1.4).add(rainTime.mul(speed)).add(random.z)).toVar()
  const share = rainWetness.mul(rainIntensity.mul(0.5).add(0.25))
  const film = across
    .pow2()
    .negate()
    .exp()
    .mul(trail.oneMinus())
    .mul(smoothstep(0, 0.03, trail))
    .mul(smoothstep(random.x, random.x.add(0.1), share))
    .mul(smoothstep(0.02, 0.05, footprint).oneMinus())
    .mul(smoothstep(0.15, 0.3, normal.y.abs()).oneMinus())
    .toVar()
  return { film, slope: across.mul(film).mul(-0.24) }
}

const waterOn = (surface: RainSurface): Water => ({ ...puddles(surface), ...wallDrips(surface) })

const reached = (exposure: Scalar) => smoothstep(0.1, 0.6, exposure)

/**
 * Soaks a linear albedo and a roughness. Pores fill with water and darken a matte dielectric by up
 * to 48 % (Lagarde), a metal or a glaze hardly at all. A film smooths what is left and a puddle is
 * a mirror. Never rougher or brighter than it was, and unchanged where no rain comes. `spread` is
 * the variance (in alpha²) of the normals a pixel holds, which no film is smoother than.
 */
export function applyRainWetness(
  albedo: RGB,
  rough: Scalar,
  surface: RainSurface & { exposure: Scalar; metal?: Scalar; spread?: Scalar },
  water = waterOn(surface),
) {
  const { normal, exposure, metal = float(0), spread = float(0) } = surface
  const upright = smoothstep(0.1, 0.7, normal.y).oneMinus()
  const soak = smoothstep(0, 1, rainWetness).mul(smoothstep(-0.4, 0.1, normal.y))
  const wet = soak.mul(exposure).toVar()
  const { depth, mask } = water
  const porosity = rough.sub(0.45).div(0.45).clamp().mul(metal.oneMinus())
  // Water drains off a wall and leaves it satin, but for the drips.
  const sheen = mix(mix(0.24, 0.14, depth), mix(0.42, 0.18, water.film), upright)
  const film = (water: Scalar) => rough.min(water.pow2().pow2().add(spread).sqrt().sqrt())
  const damp = mix(rough, film(sheen), wet)
  const pool = film(rainIntensity.mul(0.025).add(0.04))
  return {
    albedo: albedo.mul(mix(1, porosity.mul(mix(0.48, 0.38, upright)).oneMinus(), wet)),
    roughness: mix(damp, pool, mask.mul(reached(exposure))),
  }
}

/** World-space tilt of the water on a surface (xyz), and how far it levels what it covers (w). */
export function rainWaves(
  surface: RainSurface & { exposure: () => Scalar; distance: Scalar },
  water = waterOn(surface),
) {
  const { normal, exposure, distance } = surface
  const out = vec4(0).toVar()
  const near = smoothstep(20, 35, distance).oneMinus().toVar()
  const pool = water.mask
  const wall = normal.y.abs().lessThan(0.3)
  If(near.greaterThan(0).and(pool.greaterThan(0).or(wall)), () => {
    near.mulAssign(reached(exposure()))
    If(near.greaterThan(0).and(wall), () => {
      const along = normal.zyx.mul(vec3(-1, 0, 1))
      out.assign(vec4(along.mul(water.slope.mul(near)), 0))
    }).ElseIf(near.greaterThan(0), () => {
      const rings = dropRings(surface)
      out.assign(vec4(rings.x, 0, rings.y, 0.96).mul(pool.mul(near)))
    })
  })
  return out as unknown as Node<'vec4'>
}

export type RainProgram = '' | 'rain' | 'cover'

/** What the materials' shaders hold: nothing, the rain, or the rain and the cover over it. */
let program: RainProgram = ''
/** The same for each material that has changed on its own, by its `userData`, and for the rest. */
let own = new WeakMap<object, RainProgram>()
let rest: RainProgram = ''
/** Some have changed on their own. */
let mixed = false
/** Whether `program` is that of every material for now. */
let forced = false

/** What the materials are keyed and built with now. */
export const getRainProgram = (): RainProgram => program

/** Whether every one of them is, and not only those that the rain has come to. */
export const isRainProgram = (wanted: RainProgram) => program === wanted && !mixed

/** Whether no material holds any rain but those that have changed on their own. */
export const isRainOnlyInSome = () => mixed && !rest

/** What `setRainProgram(true)` would put in them now. */
export const targetRainProgram = (): Exclude<RainProgram, ''> =>
  bound || program === 'cover' ? 'cover' : 'rain'

/**
 * Compile the rain into the materials, or out of them. True when they must be keyed again
 * (`material.needsUpdate`). It stays in when the cover leaves, and when the weather dries up.
 */
export function setRainProgram(active: boolean): boolean {
  const next: RainProgram = !active ? '' : targetRainProgram()
  if (isRainProgram(next)) return false
  program = rest = next
  own = new WeakMap()
  mixed = false
  return true
}

/**
 * Compile the rain into one material, or out of it, while the others stay as they are. True when it
 * must be keyed again. Three builds a copy of some materials, which has the `userData` of the
 * source.
 */
export function setMaterialRain(material: Material, next: RainProgram): boolean {
  if (rainOf(material) === next) return false
  own.set(material.userData, next)
  mixed = true
  return true
}

/** What the materials change to one by one, before the first of them does. */
export function aimRainProgram(next: RainProgram) {
  program = next
}

/** What a material holds. */
const rainOf = ({ userData }: Material): RainProgram =>
  forced ? program : ((userData && own.get(userData)) ?? rest)

/**
 * Keys and builds as if the materials held `override`, until what this returns is called. No other
 * code may run in between.
 */
export function enterRainProgram(override: RainProgram): () => void {
  const previous = [program, forced] as const
  program = override
  forced = true
  return () => {
    ;[program, forced] = previous
  }
}

export function withRainProgram<T>(override: RainProgram, task: () => T): T {
  const leave = enterRainProgram(override)
  try {
    return task()
  } finally {
    leave()
  }
}

/** Water stands on it and runs down it. Not on leaves, blades of grass, wires and other cutouts. */
const holdsWater = (material: MeshStandardNodeMaterial) =>
  !material.transparent &&
  !(material.alphaTest > 0) &&
  !material.alphaHash &&
  !material.alphaMap &&
  !material.alphaTestNode &&
  !material.positionNode

/**
 * A pane between inside and out, or any other glass. A roof is all that shelters a railing: the
 * hall it stands in may be no room of the map, whose roofs know nothing of the walls around it.
 */
type Glass = 'pane' | 'glass'
const glassOf = ({ userData, name }: Material): Glass | null => {
  if (userData?.isOpeningGlass) return 'pane'
  return userData?.isGlass || /glass/i.test(name) ? 'glass' : null
}

/** The part of a program key that says how it rains on this material, or '' when it does not. */
export function rainFinish(material: MeshStandardNodeMaterial): string {
  const { userData: data } = material
  const held = rainOf(material)
  if (!held || data?.isWaterReflector || data?.daylightSky) return ''
  if (!material.transparent) return material.depthWrite ? `${held}:${+holdsWater(material)}` : ''
  const glass = glassOf(material)
  return glass ? `${held}:${glass}` : ''
}

/** Textures of the material itself. */
function countMaps(material: N) {
  let maps = 0
  for (const slot in material) if (material[slot]?.isTexture) maps++
  return maps
}

const raining = rainWetness.greaterThan(1e-3)

/**
 * What holds no water only darkens and turns satin under the open sky. With the water as well, the
 * compiler of a Mac aborts on leaves and grass: nothing here takes a derivative or a normal.
 */
function applyDampFinish(local: N, maps: number) {
  const { setupVariants } = local
  local.setupVariants = (builder: N) => {
    setupVariants.call(local, builder)
    const cover = canReadCover(builder.renderer, maps)
    If(raining, () => {
      const open = cover ? rainShelterNode(positionWorld) : outsideRooms(positionWorld, bool(false))
      const wet = smoothstep(0, 1, rainWetness).mul(open).toVar()
      const porosity = roughness.sub(0.45).div(0.45).clamp().mul(metalness.oneMinus())
      const dark = porosity.mul(0.3).mul(wet).oneMinus()
      diffuseColor.assign(vec4(diffuseColor.rgb.mul(dark), diffuseColor.a))
      diffuseContribution.assign(diffuseColor.rgb.mul(metalness.oneMinus()))
      // Blades face the sky: any smoother, and a lawn is as grey as the clouds that it mirrors.
      roughness.mulAssign(mix(1, 0.85, wet))
    })
  }
}

/**
 * Build only on a compile-local material. The rain comes last, on what the material and the hooks
 * have made of the surface. As a node of the material it would come before them, and their filter
 * takes the mirror off every puddle whose ground has texels finer than a pixel.
 */
export function applyRainFinish(local: MeshStandardNodeMaterial) {
  const maps = countMaps(local)
  if (local.transparent)
    return applyGlassRain(local, {
      uniforms: rainUniforms,
      exposure: (normal, { renderer }) =>
        rainExposure(normal, glassOf(local), canReadCover(renderer, maps)),
      eachLamp: (point, visit) => (daylightRooms as N).eachExteriorLamp(point, visit),
      lampGain: () => (daylightRooms as N).lampGain.mul((daylightRooms as N).lampView),
    })
  if (!holdsWater(local)) return applyDampFinish(local, maps)
  const own: N = local
  const { setupNormal, setupVariants } = own

  // The normal comes first, and leaves these for the roughness: two of each are half of the program,
  // and the compiler of a Mac aborts on the largest ones.
  const exposed = property('float', 'RainExposure')
  const held = property('vec4', 'RainWater')
  const water: Water = { depth: held.x, mask: held.y, film: held.z, slope: held.w }
  own.setupNormal = (builder: N) => {
    const base = setupNormal.call(local, builder)
    return Fn(() => {
      const out = vec3(base).toVar()
      const surface = surfaceOf(builder)
      const cover = canReadCover(builder.renderer, maps)
      If(raining, () => {
        If(surface.normal.y.greaterThan(-0.4), () => {
          exposed.assign(rainExposure(surface.normal, null, cover))
        }).Else(() => {
          exposed.assign(0)
        })
        const { depth, mask, film, slope } = waterOn(surface)
        held.assign(vec4(depth, mask, film, slope))
        const distance = positionView.length()
        const waves = rainWaves({ ...surface, exposure: () => exposed, distance }, water).toVar()
        If(waves.dot(waves).greaterThan(0), () => {
          const level = mix(out, toView(surface.normal), waves.w)
          out.assign(level.add(toView(waves.xyz)).normalize())
        })
      })
      return out
    })()
  }

  own.setupVariants = (builder: N) => {
    setupVariants.call(local, builder)
    const surface = surfaceOf(builder)
    const [dx, dy] = [dFdx(normalView), dFdy(normalView)]
    const spread = dx.dot(dx).add(dy.dot(dy)).mul(0.25).min(0.18).toVar()
    If(raining.and(surface.normal.y.greaterThan(-0.4)), () => {
      const inputs = { ...surface, exposure: exposed, metal: metalness, spread }
      const wet = applyRainWetness(diffuseColor.rgb, roughness, inputs, water)
      diffuseColor.assign(vec4(wet.albedo, diffuseColor.a))
      diffuseContribution.assign(diffuseColor.rgb.mul(metalness.oneMinus()))
      roughness.assign(wet.roughness)
    })
  }
}
