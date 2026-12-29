import {
  attribute,
  cameraProjectionMatrix,
  diffuseColor,
  diffuseContribution,
  dot,
  Fn,
  float,
  hash,
  If,
  luminance,
  materialMetalness,
  materialRoughness,
  max,
  metalness,
  min,
  mix,
  modelWorldMatrix,
  normalize,
  positionView,
  positionWorld,
  roughness,
  screenSize,
  smoothstep,
  specularColorBlended,
  uint,
  vec3,
  vec4,
} from 'three/tsl'
import type { MeshStandardNodeMaterial, Node, NodeBuilder } from 'three/webgpu'
import { isHighlight } from '../editor-highlight'
import { daylightUniforms } from './runtime'

/**
 * Hard-surface weathering for Ultra, drawn where a model carries the `_weathering` mask that
 * `applyHardSurfaceWeathering` bakes: (worn edge, joint grime, foot dirt, ledge dust), each 0 … 1.
 *
 * - Without the attribute nothing is built: a wall, a floor or a pane compiles the shader it always
 *   had. Attribute names are part of three's program key, so the two never share one.
 * - The mask says where, a noise anchored to the object says how it breaks: a chip has a rim, not a
 *   gradient. No texture, no sampler, no derivative.
 * - A paint or a tiled PBR texture stays under it: the layers read the colour the map just gave.
 */
const MASK = '_weathering'

/** Wavelengths in metres: how unevenly an object is used, its flakes, and the grain of their rim. */
const WAVELENGTHS = { use: 0.27, flake: 0.024, grain: 0.007 } as const
/** Distance (m) over which the weathering leaves the picture. */
const FADE_M = [26, 48] as const
/** What shows under a coat: bare steel, in linear light. */
const STEEL = [0.29, 0.285, 0.275] as const
/** The line of rust that creeps under the lip of a chip. */
const RUST = [0.075, 0.034, 0.016] as const
const GRIME = [0.052, 0.043, 0.033] as const
const DUST = [0.36, 0.315, 0.25] as const
/** The brightest a paint, stone or plaster may get, as in the albedo range of the daylight look. */
const PALEST = 0.78

type WeatheredMaterial = MeshStandardNodeMaterial & { isMeshPhysicalNodeMaterial?: boolean }

/** Whether a material is a hard surface that may age. */
export function weathersHardSurface(material: WeatheredMaterial): boolean {
  if (material.isMeshPhysicalNodeMaterial || material.transparent || material.alphaTest > 0)
    return false
  if (material.userData?.isGlass || material.userData?.isWaterReflector) return false
  // A lamp or a sign glows all over. A map leaves the body around its screens to weather.
  const glows =
    !!material.emissiveNode ||
    (!!material.emissive && material.emissive.getHex() !== 0 && material.emissiveIntensity > 0)
  return !glows || !!material.emissiveMap || isHighlight(material)
}

/** Value noise, 0 … 1, with a period no scene can reach. */
const weatheringNoise = /*@__PURE__*/ Fn(
  ([p]: [Node<'vec3'>]) => {
    const cell = p.floor().toVar()
    const f = p.sub(cell).toVar()
    const w = f.mul(f).mul(f.mul(-2).add(3)).toVar()
    const index = (value: Node<'float'>) => value.toInt().toUint()
    const at = (x: number, y: number, z: number) =>
      hash(
        index(cell.x.add(x))
          .mul(uint(0x8da6b343))
          .bitXor(index(cell.y.add(y)).mul(uint(0xd8163841)))
          .bitXor(index(cell.z.add(z)).mul(uint(0xcb1ab31f))),
      )
    const row = (y: number, z: number) => mix(at(0, y, z), at(1, y, z), w.x)
    const slab = (z: number) => mix(row(0, z), row(1, z), w.y)
    return mix(slab(0), slab(1), w.z)
  },
  { name: 'weatheringNoise', type: 'float', inputs: [{ name: 'p', type: 'vec3' }] },
)

/**
 * World metres in the frame of the object: the chips travel with a door or a vehicle instead of
 * swimming through it, and keep their size on a scaled prop.
 */
function anchoredPosition(): Node<'vec3'> {
  const column = (i: number) =>
    (modelWorldMatrix as unknown as { element(i: number): Node<'vec4'> }).element(i).xyz
  const from = positionWorld.sub(column(3))
  const along = (i: number) => dot(from, normalize(column(i)))
  return vec3(along(0), along(1), along(2)).toVarying('v_weathering')
}

/** Metres one pixel covers at this fragment, from the lens: a derivative would need uniformity. */
function pixelSize(): Node<'float'> {
  const lens = (cameraProjectionMatrix as unknown as { element(i: number): Node<'vec4'> }).element(
    1,
  ).y
  return positionView.z.negate().mul(2).div(lens.mul(screenSize.y))
}

/**
 * Ages the colour of the surface being built, before its metal and diffuse shares are taken from
 * it, and returns the step that ages its roughness and metalness once they are known. Returns null,
 * and builds nothing, for a surface without a mask or one that never weathers.
 */
export function weatherHardSurface(
  material: WeatheredMaterial,
  builder: NodeBuilder,
): (() => void) | null {
  if (!builder.geometry?.hasAttribute(MASK) || !weathersHardSurface(material)) return null
  const mask = (attribute(MASK, 'vec4') as unknown as Node<'vec4'>).toVar()
  const authored = float((material.roughnessNode ?? materialRoughness) as Node<'float'>).toVar()
  const metal = float((material.metalnessNode ?? materialMetalness) as Node<'float'>).toVar()
  const position = anchoredPosition().toVar()
  const pixel = pixelSize().toVar()
  // Polished chrome is wiped clean.
  const chrome = smoothstep(0.05, 0.1, authored)
    .oneMinus()
    .mul(smoothstep(0.86, 0.92, metal))
  const weight = daylightUniforms.ultraWeathering
    .mul(smoothstep(...FADE_M, positionView.z.negate()).oneMinus())
    .mul(chrome.oneMinus())
    .toVar()
  const rougher = float(0).toVar()
  const metaller = float(0).toVar()

  If(weight.greaterThan(0.001), () => {
    const rgb = diffuseColor.rgb.toVar()
    const resolved = (wavelength: number) => smoothstep(0.25, 0.7, pixel.div(wavelength)).oneMinus()
    const { use, flake, grain } = WAVELENGTHS
    const uses = weatheringNoise(position.div(use)).toVar()
    const sharp = resolved(flake).toVar()
    const flakes = mix(0.5, weatheringNoise(position.div(flake).add(17.3)), sharp)
    const grains = mix(0.5, weatheringNoise(position.div(grain).add(5.1)), resolved(grain))
    // The height that the layers are laid over: high ground wears, low ground fills.
    const height = smoothstep(0.16, 0.84, flakes.mul(0.62).add(grains.mul(0.38))).toVar()

    // Coated or bare metal polishes where it is handled. Stone, wood and plaster only pale.
    const coat = smoothstep(0.04, 0.18, metal).toVar()
    const bare = smoothstep(0.7, 0.95, metal).toVar()
    const light = luminance(rgb).toVar()
    const pale = smoothstep(0.5, 0.78, light).mul(coat.oneMinus()).toVar()

    // 1. Worn edges. Hands and tools find some stretches and miss others, down to a few specks. The
    // rim softens as the pixel grows, so far chips melt instead of shimmering.
    const handled = smoothstep(0.3, 0.74, uses).toVar()
    const worn = mask.x.mul(handled.mul(0.7).add(mix(0.2, 0.34, coat))).toVar()
    const rim = mix(0.3, mix(0.2, 0.05, coat), sharp)
    const cut = height.mul(0.86).add(0.1)
    const chip = smoothstep(cut.sub(rim), cut.add(rim), worn).toVar()
    const rubbed = smoothstep(0.45, 1, mask.x).mul(handled.mul(0.6).add(0.4)).toVar()
    const peak = max(rgb.r, max(rgb.g, rgb.b)).max(0.01).toVar()
    // A bright metal shines in its own hue. Under a black or blued one is steel.
    const polished = mix(
      vec3(...STEEL).mul(bare.mul(0.9).add(1)),
      rgb.div(peak).mul(0.94),
      bare.mul(smoothstep(0.12, 0.36, peak)),
    )
    const saturation = peak
      .sub(min(rgb.r, min(rgb.g, rgb.b)))
      .div(peak)
      .toVar()
    const hue = smoothstep(0.3, 0.7, saturation).toVar()
    // Under its skin a stone or a wood is paler, and a dark one gains the most. A light wood has
    // no room to gain: hands and knocks darken it. White and stone have too little hue for that.
    const bruised = smoothstep(0.26, 0.5, peak).mul(smoothstep(0.48, 0.64, saturation))
    const fresh = mix(
      mix(
        rgb.mul(peak.add(0.13).div(peak).clamp(1.42, 2.1)).min(PALEST),
        rgb.mul(vec3(0.42, 0.36, 0.32)),
        bruised,
      ),
      polished.mul(grains.mul(0.3).add(0.85)),
      coat,
    )
    const lift = rubbed.mul(0.1).add(chip.mul(mix(0.74, mix(0.85, 0.5, bare), coat)))
    const aged = mix(rgb, fresh, lift.min(1)).toVar()
    // A coat has a thickness: its lip holds a line of rust.
    const lip = chip.mul(chip.oneMinus()).mul(4).mul(sharp).mul(coat).mul(bare.oneMinus())
    aged.assign(mix(aged, vec3(...RUST), lip.mul(0.5)))
    // Bare metal tarnishes wherever no hand keeps it bright: steel dulls, brass and copper turn to
    // a brown patina in patches.
    const still = uses.oneMinus().mul(0.7).add(height.mul(0.5)).toVar()
    const tarnish = bare
      .mul(rubbed.mul(mix(1, 0.8, hue)).oneMinus())
      .mul(mix(still, smoothstep(0.26, 0.86, still), hue))
      .toVar()
    aged.mulAssign(mix(vec3(1), mix(vec3(0.6, 0.54, 0.5), vec3(0.34, 0.33, 0.5), hue), tarnish))

    // 2. Grime in the joints, thickest in the low ground.
    const grime = smoothstep(0.12, 0.8, mask.y.add(mask.y.mul(float(0.5).sub(height).mul(0.9))))
      .mul(uses.mul(0.3).add(0.8))
      .min(1)
      .mul(mix(1, 0.6, pale))
      .toVar()
    // 3. Splashed dirt that thins as it climbs from the floor.
    const foot = smoothstep(0.08, 0.95, mask.z.mul(uses.mul(0.5).add(flakes.mul(0.4)).add(0.6)))
      .mul(mix(1, 0.6, pale))
      .toVar()
    aged.assign(
      mix(aged.mul(grime.mul(mix(0.38, 0.5, bare)).oneMinus()), vec3(...GRIME), grime.mul(0.2)),
    )
    aged.assign(mix(aged.mul(foot.mul(0.24).oneMinus()), vec3(...GRIME).mul(2), foot.mul(0.1)))

    // 4. A dry film on what looks up, wiped off where the edge is worn.
    const dust = mask.w
      .mul(uses.mul(0.6).add(height.mul(0.4)))
      .mul(chip.oneMinus())
      .toVar()
    aged.assign(mix(aged, vec3(...DUST), dust.mul(mix(0.18, 0.06, pale)).mul(mix(1, 0.6, bare))))

    diffuseColor.assign(vec4(mix(rgb, aged, weight), diffuseColor.a))
    const buff = chip.mul(mix(0.05, mix(0.2, 0.15, bare), coat)).mul(mix(0.35, 1, sharp))
    rougher.assign(
      grime
        .mul(0.22)
        .add(foot.mul(0.14))
        .add(dust.mul(0.11))
        .add(tarnish.mul(0.13))
        .sub(buff)
        .mul(weight),
    )
    // Dirt is no metal: it takes the mirror off what it covers.
    metaller.assign(
      chip
        .mul(coat)
        .mul(0.45)
        .sub(grime.mul(0.3).add(dust.mul(0.12)).add(foot.mul(0.1)).mul(metal))
        .mul(weight),
    )
  })

  return () => {
    roughness.assign(roughness.add(rougher).clamp(roughness.min(0.09), 1))
    const share = metal.add(metaller).clamp(0, 1).toVar()
    // The base step has taken both shares with the authored metalness.
    specularColorBlended.assign(
      specularColorBlended.rgb.add(diffuseColor.rgb.sub(0.04).mul(share.sub(metalness))),
    )
    diffuseContribution.assign(diffuseColor.rgb.mul(share.oneMinus()))
    metalness.assign(share)
  }
}
