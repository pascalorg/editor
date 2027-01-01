import { type MeshStandardMaterial, Vector2 } from 'three'
import {
  abs,
  attribute,
  cameraPosition,
  cameraViewMatrix,
  dFdx,
  dFdy,
  Fn,
  float,
  hash,
  max,
  metalness,
  mix,
  normalize,
  normalWorldGeometry,
  positionView,
  positionWorld,
  select,
  smoothstep,
  uint,
  uniform,
  uv,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { daylightUniforms } from './runtime'

/**
 * Zero-sampler isotropic per-tile / per-slab micro-variation for Ultra architectural surfaces.
 *
 * - Strictly piecewise-constant per 2D tile cell (subtle hand-laid Zellige / stone slab tilt
 *   + roughness variation), with zero directional stripes/hatching.
 * - Upward-facing floors/slabs (`nw.y > 0.75`) and planar vertical walls (`|nw.y| < 0.25`) ONLY:
 *   explicitly excludes downward-facing ceilings (`nw.y < 0`) and curved/organic meshes.
 * - Room-scale distance fade (`5–12 m`) + isotropic Nyquist pixel-footprint fade (`dFdx`/`dFdy`)
 *   guarantee zero moiré and zero distant plaza/terrace grid shimmer.
 * - Gated by `daylightUniforms.ultraMicroTile` (`0` on low/medium/high, `1` on ultra) for
 *   zero shader variants, zero extra samplers, and exact 0.0 ΔE2000 impact on High.
 */

function cellHash(cell: Node<'vec2'>) {
  const id = cell.x
    .toInt()
    .toUint()
    .bitXor(cell.y.toInt().toUint().mul(uint(0x9e3779b9)))
  const h0 = hash(id)
  const h1 = hash(id.bitXor(uint(0x85ebca6b)))
  const h2 = hash(id.bitXor(uint(0xc2b2ae35)))
  return vec3(h0, h1, h2).mul(2).sub(1)
}

function tileFrame() {
  const nw = normalize(normalWorldGeometry)
  const ax = abs(nw.x)
  const ay = abs(nw.y)
  const az = abs(nw.z)
  const maxWallAxis = max(ax, az)
  // Upward-facing floors/slabs BELOW camera only (immune to DoubleSide ceiling winding!) + planar vertical walls.
  const isFloor = ay.greaterThan(0.75).and(cameraPosition.y.greaterThan(positionWorld.y))
  const isWall = ay.lessThan(0.25).and(maxWallAxis.greaterThan(0.84))
  const isXWall = ax.greaterThan(az)
  const planarity = select(
    isFloor,
    smoothstep(0.75, 0.92, ay),
    select(isWall, smoothstep(0.84, 0.95, maxWallAxis), float(0)),
  )
  // 0.60 m architectural floor/slab pitch; 0.45 m wall tile/stone pitch.
  const floorCoord = positionWorld.xz.div(0.6)
  const wallCoord = select(isXWall, positionWorld.zy, positionWorld.xy).div(0.45)
  const coord = select(isFloor, floorCoord, wallCoord)
  // Evaluate derivatives unconditionally outside divergent branches (WGSL uniformity).
  const footprint = max(dFdx(coord).length(), dFdy(coord).length())
  const nyquistFade = smoothstep(0.14, 0.36, footprint).oneMinus()
  const distFade = smoothstep(5.0, 12.0, positionView.length()).oneMinus()
  const weight = daylightUniforms.ultraMicroTile.mul(planarity).mul(nyquistFade).mul(distFade)
  const cell = coord.floor()
  const local = coord.fract()
  const edge = local.min(local.oneMinus())
  const interior = smoothstep(0.0, 0.05, edge.x.min(edge.y))
  const rnd = cellHash(cell)
  return { isFloor, isXWall, weight, interior, rnd }
}

/**
 * Returns a subtly tilted view-space normal for planar floor/wall tiles on Ultra.
 * Zero-cost identity when `daylightUniforms.ultraMicroTile === 0` or on ceilings/curved geometry.
 */
export function ultraMicroTileNormal(baseNormalView: Node<'vec3'>): Node<'vec3'> {
  return Fn(() => {
    const { isFloor, isXWall, weight, interior, rnd } = tileFrame()
    const tiltStrength = weight.mul(interior).mul(0.011)
    const tWorld = select(isFloor, vec3(1, 0, 0), select(isXWall, vec3(0, 0, 1), vec3(1, 0, 0)))
    const bWorld = select(isFloor, vec3(0, 0, 1), vec3(0, 1, 0))
    const deltaWorld = tWorld.mul(rnd.x).add(bWorld.mul(rnd.y)).mul(tiltStrength)
    const deltaView = cameraViewMatrix.mul(vec4(deltaWorld, 0)).xyz
    return normalize(baseNormalView.add(deltaView))
  })()
}

/**
 * Returns roughness with subtle isotropic per-slab variation (±0.036) on glossy/satin Ultra tiles.
 * Excludes mirror metals (`< 0.06`), matte plaster/sand (`> 0.74`), ceilings, and High tier.
 */
export function ultraMicroTileRoughness(baseRoughness: Node<'float'>): Node<'float'> {
  return Fn(() => {
    const { weight, rnd } = tileFrame()
    const eligible = smoothstep(0.06, 0.22, baseRoughness).mul(
      smoothstep(0.74, 0.56, baseRoughness),
    )
    const blend = weight.mul(eligible).clamp(0, 1)
    const delta = rnd.z.mul(0.036).mul(blend)
    return mix(baseRoughness, baseRoughness.add(delta).clamp(0.04, 0.98), blend)
  })()
}

/**
 * In the smooth tinted pane's r187 object block, scalar metalness precedes a vec3.
 * Pack the night signal in its alignment padding. This keeps cameraOutside a plain
 * exterior weight and prevents shaded daytime reflections from triggering emission.
 */
export function tintedPaneUniform() {
  const u = daylightUniforms
  return uniform(new Vector2()).onObjectUpdate(function ({ material }) {
    return this.value.set(
      (material as MeshStandardMaterial).metalness,
      u.ultraNightGlow.value * u.lampLevel.value * u.emitterExpInv.value,
    )
  })
}

/**
 * Zero-sampler procedural night-time skyscraper windows for distant surrounding city massing
 * (`dist > 140 m`, vertical facades `|nw.y| < 0.25`, `y > 2.5 m`) on Ultra night only.
 * Strictly 0 on High/Medium/Low (`ultraNightGlow = 0`), 0 in daytime, and 0 on the hero building.
 */
export function ultraDistantCityWindows(): Node<'vec3'> {
  return Fn(() => {
    const nw = normalize(normalWorldGeometry)
    const upright = smoothstep(0.18, 0.45, abs(nw.y)).oneMinus()
    const dist = positionView.length()
    const farCity = smoothstep(140.0, 230.0, dist).mul(smoothstep(2.0, 4.5, positionWorld.y))
    const gate = daylightUniforms.ultraNightGlow.mul(upright).mul(farCity)
    // The bays and storeys that `createSurroundingWallMaterial` draws, so a window is lit whole.
    const facade = uv()
    const storey = attribute<'vec2'>('aWindowMeta', 'vec2').x.max(2.4)
    const index = (value: Node<'float'>) => value.floor().toInt().toUint()
    // Both are constant over a wall, whatever its bearing: how far out it stands, and where along
    // it the facade's coordinates start. Uneven steps keep round plot sizes off their edges.
    const plane = positionWorld.dot(nw)
    const start = positionWorld.z.mul(nw.x).sub(positionWorld.x.mul(nw.z)).sub(facade.x)
    const id = index(facade.x.div(3.2))
      .bitXor(index(facade.y.div(storey)).mul(uint(0x9e3779b9)))
      .bitXor(index(plane.div(1.73).add(0.37)).mul(uint(0x85ebca6b)))
      .bitXor(index(start.div(1.73).add(0.37)).mul(uint(0xc2b2ae3d)))
    const occ = smoothstep(0.58, 0.66, hash(id))
    const warmMix = hash(id.bitXor(uint(0xc2b2ae35)))
    const windowTint = mix(
      vec3(1.0, 0.72, 0.38),
      vec3(0.84, 0.92, 1.0),
      smoothstep(0.65, 0.95, warmMix),
    )
    // Surrounding massing blends metalness 0.02 → 0.18 with its anti-aliased window mask.
    // Reuse it so masonry, plinths, parapets and windowless gables cannot emit.
    const pattern = metalness.sub(0.02).div(0.16).clamp()
    const intensity = mix(float(0.55), float(1.45), hash(id.bitXor(uint(0x27d4eb2d))))
    return windowTint
      .mul(occ)
      .mul(pattern)
      .mul(intensity)
      .mul(gate)
      .mul(daylightUniforms.emitterExpInv)
      .mul(0.82)
  })()
}
