import {
  type Camera,
  Color,
  Frustum,
  Matrix4,
  type Object3D,
  Sphere,
  type SpotLight,
  Vector3,
  Vector4,
} from 'three'
import {
  cameraPosition,
  cameraProjectionMatrix,
  cameraProjectionMatrixInverse,
  cameraViewMatrix,
  cameraWorldMatrix,
  exp,
  float,
  floor,
  fract,
  If,
  int,
  Loop,
  max,
  mix,
  mod,
  normalize,
  smoothstep,
  uniform,
  uniformArray,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { daylightRooms, type RoomLamp } from '../../lib/daylight/rooms'
import { CELL_FAR, CELL_NEAR, GRID_FAR, GRID_NEAR } from '../../lib/daylight/ultra-sdf-scene'
import {
  canReadCover,
  cellHash,
  coverField,
  coverReady,
  rainUniforms,
} from '../../lib/daylight/weather-rain'

type N = any

/** Beams that move with what carries them, which the lamps of the rooms leave out: headlights. */
const MAX_BEAMS = 4
const vectors = () => Array.from({ length: MAX_BEAMS }, () => new Vector4())
const [beamFrom, beamAlong, beamLight] = [vectors(), vectors(), vectors()]
export const rainBeams = {
  count: uniform(0, 'int'),
  /** Where it is, and how far it reaches. */
  from: uniformArray(beamFrom),
  /** Which way it shines, and the cosine at the edge of its cone. */
  along: uniformArray(beamAlong),
  /** Its colour times its intensity, and the cosine where its cone is full. */
  light: uniformArray(beamLight),
  decay: uniform(2),
}

const beamTarget = new Vector3()
const beamColor = new Color()
/** Puts the lit spots of a rig into the rain, once per frame. None without a rig. */
export function aimRainBeams(rig: Object3D | null) {
  let count = 0
  for (const child of rig?.children ?? []) {
    const lamp = child as SpotLight
    if (!lamp.isSpotLight || lamp.intensity <= 0 || count === MAX_BEAMS) continue
    const [from, along, light] = [beamFrom[count]!, beamAlong[count]!, beamLight[count]!]
    beamTarget.setFromMatrixPosition(lamp.matrixWorld)
    from.set(beamTarget.x, beamTarget.y, beamTarget.z, lamp.distance || 1e3)
    beamTarget.setFromMatrixPosition(lamp.target.matrixWorld).sub(from as unknown as Vector3)
    beamTarget.normalize()
    along.set(beamTarget.x, beamTarget.y, beamTarget.z, Math.cos(lamp.angle))
    beamColor.copy(lamp.color).multiplyScalar(lamp.intensity)
    const full = Math.cos(lamp.angle * (1 - lamp.penumbra))
    light.set(beamColor.r, beamColor.g, beamColor.b, full)
    rainBeams.decay.value = lamp.decay
    count++
  }
  rainBeams.count.value = count
}

/** Rain is seen where it is lit, so every light close by has drops of its own around it. */
export const RAIN_GLOWS = 12
const GLOW_REACH = 48
const glowBoxes = Array.from({ length: RAIN_GLOWS }, () => new Vector4())
export const rainGlows = {
  /** The middle and the side of the volume of each, 0 for none. */
  boxes: uniformArray(glowBoxes),
  /** How far the last of them is. They fade up to there, so that none appears at once. */
  reach: uniform(GLOW_REACH),
  /** Volumes that are in view: the first ones of `boxes`. The rest has nothing to draw. */
  count: 0,
}
const view = new Frustum()
const toClip = new Matrix4()
const volume = new Sphere()
/** Half of the diagonal of a cube, for its side. */
const HALF_DIAGONAL = Math.sqrt(3) / 2
/** Lights further away than those kept, and how far each kept one is, nearest first. */
const kept: { lamp: RoomLamp; away: number }[] = []
/**
 * Puts drops around the headlights and the outdoor lamps nearest to `eye`, whoever they belong to:
 * an item, or a light that a plugin mounts, like that of a street lamp. Once per frame. Those that
 * `camera` does not see get none, and still count among the nearest: nothing fades as it turns.
 */
export function placeRainGlows(eye: Vector3, lamps: readonly RoomLamp[], camera?: Camera) {
  const free = RAIN_GLOWS - rainBeams.count.value
  kept.length = 0
  for (const lamp of lamps) {
    if (!lamp.on || lamp.intensity <= 0) continue
    const away = lamp.position.distanceTo(eye)
    if (away >= GLOW_REACH) continue
    if (kept.length > free && away >= kept[free]!.away) continue
    // The bulbs of one fitting share theirs.
    if (kept.some((other) => other.lamp.position.distanceToSquared(lamp.position) < 0.5)) continue
    if (kept.length > free) kept.pop()
    const after = kept.findIndex((other) => other.away > away)
    kept.splice(after < 0 ? kept.length : after, 0, { lamp, away })
  }
  rainGlows.reach.value = kept[free]?.away ?? GLOW_REACH
  if (camera) {
    toClip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    view.setFromProjectionMatrix(toClip, camera.coordinateSystem, camera.reversedDepth)
  }
  let count = 0
  for (let i = 0; i < RAIN_GLOWS; i++) {
    const box = glowBoxes[count]!
    const beam = i < rainBeams.count.value
    const lamp = beam ? undefined : kept[i - rainBeams.count.value]?.lamp
    if (beam) {
      const [from, along] = [beamFrom[i]!, beamAlong[i]!]
      box.set(from.x + along.x * 5, from.y + along.y * 5, from.z + along.z * 5, 9)
    } else if (lamp) {
      const [{ x, y, z }, way] = [lamp.position, lamp.spot?.direction]
      // A cone reaches down to the road, and a bollard lights what falls close to it.
      const side = Math.min(
        7,
        way ? Math.max(3.5, lamp.range * 0.7) : Math.max(2.4, lamp.range * 0.35),
      )
      const ahead = side * 0.4
      if (way) box.set(x + way.x * ahead, y + way.y * ahead, z + way.z * ahead, side)
      else box.set(x, y - side * 0.2, z, side)
    } else break
    volume.center.set(box.x, box.y, box.z)
    volume.radius = box.w * HALF_DIAGONAL
    if (!camera || view.intersectsSphere(volume)) count++
  }
  rainGlows.count = count
  for (let i = count; i < RAIN_GLOWS; i++) glowBoxes[i]!.w = 0
}

/** Henyey-Greenstein, 1 at every angle for `g` = 0. */
const lobe = (g: number, cosine: N): N =>
  float(1 - g * g).div(
    float(1 + g * g)
      .sub(cosine.mul(2 * g))
      .pow(1.5),
  )
/**
 * How much of its light a drop sends to the eye, 1 for one that sends it everywhere alike. `cosine`
 * is that of the turn the light takes: 1 is straight on, from a lamp behind the drop. Most of it goes
 * through and is bent by little, a tenth comes back, and next to nothing leaves to the sides.
 */
export const rainPhase = (cosine: N): Node<'float'> =>
  lobe(0.72, cosine).mul(0.65).add(lobe(-0.35, cosine).mul(0.35))

/** The same with the glint along a streak, which is as sharp as a wet thread and grows as it grazes. */
function towardsEye(toward: N, view: N, axis: N): N {
  const half = normalize(toward.sub(view)).toVar()
  const across = half.dot(axis).pow2().oneMinus().max(0)
  const fresnel = half.dot(toward).clamp().oneMinus().pow(5).mul(0.98).add(0.02)
  return rainPhase(toward.dot(view)).add(across.pow(12).mul(fresnel).mul(6))
}

/** 0 where a solid of the field stands between a drop and the sun, 1 in its light. */
export const RAIN_SUN_WGSL = `
fn rainSun(p:vec3f, sun:vec3f, centre:vec3f, field:texture_3d<f32>) -> f32 {
  var open = 1.0;
  var t = ${CELL_FAR.toFixed(1)};
  for(var i = 0; i < 14; i++) {
    let at = vec3i(floor((p + sun * t - centre) / ${CELL_FAR.toFixed(1)} + vec3f(${GRID_FAR.map((n) => `${n / 2}.0`).join(', ')})));
    if(any(at < vec3i(0)) || any(at >= vec3i(${GRID_FAR.join(', ')}))){break;}
    let d = textureLoad(field, at, 0).a;
    open = min(open, smoothstep(0.0, 0.3, d));
    if(open <= 0.0){break;}
    t += max(${(CELL_FAR / 2).toFixed(2)}, d);
  }
  return open;
}`
export const rainSunNode = wgslFn(RAIN_SUN_WGSL) as unknown as (inputs: object) => Node<'float'>

/** Of the light of a window on a surface that faces it, what a drop before it sends on. */
const WINDOW_SHARE = 0.55

/** A drop shows the lamp itself, which looks as bright if it is weak: a street lamp has 1 or 2 cd. */
const LEAST_CANDELA = 30

/** The sun or the moon, as a direction and the light that comes from there. */
export type RainKey = { toward: N; light: N; open: N }

/**
 * Light that the water at a point sends to the eye, as scene radiance: from the sun, every outdoor
 * lamp, the lit windows and the headlights. `view` is the unit direction from the eye to it, and
 * `axis` the way it streaks. Lamps and windows are read from the table that lights the surfaces.
 */
export function rainLight(at: N, view: N, axis: N, key: RainKey): Node<'vec3'> {
  const out = vec3(0).toVar()
  const add = (toward: N, light: N) =>
    out.addAssign(light.mul(towardsEye(toward, view, axis)).mul(1 / (4 * Math.PI)))
  If(key.light.dot(vec3(1)).greaterThan(1e-4), () => {
    add(key.toward, key.light.mul(key.open()))
  })
  const { lampGain, lampView } = daylightRooms
  daylightRooms['eachExteriorLamp'](at, ({ toward, distance, light, cone }) => {
    const power = light
      .dot(vec3(1 / 3))
      .mul(distance.pow2())
      .max(1e-3)
    const seen = float(LEAST_CANDELA).div(power).clamp(1, 30)
    // These lamps cast no shadow. Under a roof or a cap of their own, they send nothing up.
    const capped = smoothstep(-0.6, -0.15, toward.y)
    add(toward, light.mul(cone).mul(capped).mul(seen).mul(lampGain).mul(lampView))
  })
  // Facing away from the eye it gathers what comes from behind it: the glow of a window it crosses.
  out.addAssign(daylightRooms.exteriorSpillNode(at, view).mul(WINDOW_SHARE))
  Loop({ start: int(0), end: rainBeams.count, type: 'int', condition: '<' }, ({ i }: N) => {
    const [from, along, light] = [rainBeams.from, rainBeams.along, rainBeams.light].map((list) =>
      (list as N).element(i).toVar(),
    ) as [N, N, N]
    const away = from.xyz.sub(at).toVar()
    const far = away.length().max(0.3).toVar()
    const toward = away.div(far).toVar()
    const cone = smoothstep(along.w, light.w, toward.dot(along.xyz).negate())
    const reach = far.div(from.w).pow(4).oneMinus().clamp().pow2()
    If(cone.greaterThan(0), () => {
      add(toward, light.xyz.mul(cone).mul(reach).div(far.pow(rainBeams.decay)))
    })
  })
  return out as unknown as Node<'vec3'>
}

export const RAIN_SPLASHES = 2400
/** Splashes a second of each instance: one lasts until the last of its drops is back down. */
const RATE = 2.5
/**
 * Squares of ground that hold the splashes, in metres, and the share of the splashes in each. Every
 * one lies ahead of the camera, so that they cover the view from the feet to the end of a garden.
 */
const RINGS = [
  [12, 0.5],
  [26, 0.3],
  [56, 0.2],
] as const
/** What a drop throws up stays in a box this wide and this high, in metres. */
export const SPRAY = [0.15, 0.1] as const
/** Radius of the ring it opens in the wet surface. The box starts that far below the surface. */
export const RING = 0.035
const DROPLETS = 6
const GRAVITY = 9.8

const [GX, GY, GZ] = GRID_NEAR
/**
 * Height of the first surface under the top of the near field, or 0, the ground of every site, which
 * the field leaves out. Nothing falls to a surface from inside of another: those come back as 0 too,
 * where `rainCover` finds them under cover. For a view whose depth cannot be read.
 */
export const RAIN_LANDING_WGSL = `
fn rainLanding(p:vec2f, centre:vec3f, field:texture_3d<f32>) -> f32 {
  let at = (p - centre.xz) / ${CELL_NEAR} + vec2f(${GX / 2 - 0.5}, ${GZ / 2 - 0.5});
  if(at.x < 0.0 || at.y < 0.0 || at.x >= ${GX - 1}.0 || at.y >= ${GZ - 1}.0){return 0.0;}
  let x = i32(floor(at.x));
  let z = i32(floor(at.y));
  var y = ${GY - 1};
  var above = 0.0;
  for(var i = 0; i < 40; i++) {
    let near = mix(textureLoad(field, vec3i(x, y, z), 0).a, textureLoad(field, vec3i(x + 1, y, z), 0).a, fract(at.x));
    let far = mix(textureLoad(field, vec3i(x, y, z + 1), 0).a, textureLoad(field, vec3i(x + 1, y, z + 1), 0).a, fract(at.x));
    let d = mix(near, far, fract(at.y));
    if(d <= 0.0) {
      if(i == 0){return 0.0;}
      return centre.y + (f32(y) - ${GY / 2 - 0.5} + d / (d - above)) * ${CELL_NEAR};
    }
    above = d;
    y -= max(1, i32(floor(d / ${CELL_NEAR})));
    if(y < 0){break;}
  }
  return 0.0;
}`
const rainLandingNode = wgslFn(RAIN_LANDING_WGSL) as unknown as (inputs: object) => Node<'float'>

/** World position of what a pixel shows. */
export const RAIN_SEEN_WGSL = `
fn rainSeen(pixel:vec2i, size:vec2f, toView:mat4x4f, toWorld:mat4x4f, depth:texture_depth_2d) -> vec3f {
  let uv = (vec2f(pixel) + 0.5) / size;
  let view = toView * vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, textureLoad(depth, pixel, 0), 1.0);
  return (toWorld * vec4f(view.xyz / view.w, 1.0)).xyz;
}`

/**
 * Where a drop that falls at `p` meets what the view shows: its height, the x and z of the normal
 * there, and 1, or 0 when nothing on screen is under the sky at `p`. It walks down the part of the
 * vertical that is in view against the depth of the scene, so rocks, sculpted ground, pitched roofs
 * and furniture all count, as they are drawn, and a splash stays where it is as the view turns.
 */
export const RAIN_STRIKE_WGSL = `
fn rainStrike(p:vec2f, eye:vec3f, toClip:mat4x4f, toView:mat4x4f, toWorld:mat4x4f, nearer:f32, depth:texture_depth_2d) -> vec4f {
  let none = vec4f(0.0);
  let size = vec2f(textureDimensions(depth));
  let foot = toClip * vec4f(p.x, eye.y, p.y, 1.0);
  let rise = toClip * vec4f(0.0, 1.0, 0.0, 0.0);
  let inside = vec4f(foot.w - foot.x, foot.w + foot.x, foot.w - foot.y, foot.w + foot.y);
  let slope = vec4f(rise.w - rise.x, rise.w + rise.x, rise.w - rise.y, rise.w + rise.y);
  var low = -90.0;
  var high = 60.0;
  for(var i = 0; i < 4; i++) {
    if(abs(slope[i]) < 0.000001) {
      if(inside[i] <= 0.0){return none;}
      continue;
    }
    let edge = -inside[i] / slope[i];
    if(slope[i] > 0.0){low = max(low, edge);}else{high = min(high, edge);}
  }
  if(low >= high){return none;}
  let stride = (high - low) / 28.0;
  var clear = high;
  var open = false;
  for(var i = 0; i < 28; i++) {
    let y = high - (f32(i) + 0.5) * stride;
    let c = foot + rise * y;
    let pixel = vec2i(clamp((c.xy / c.w * vec2f(0.5, -0.5) + 0.5) * size, vec2f(0.0), size - 1.0));
    if((c.z / c.w - textureLoad(depth, pixel, 0)) * nearer > 0.0) {
      open = true;
      clear = y;
      continue;
    }
    if(!open){continue;}
    var top = clear;
    var under = y;
    var hit = pixel;
    for(var j = 0; j < 9; j++) {
      let middle = (top + under) * 0.5;
      let m = foot + rise * middle;
      let at = vec2i(clamp((m.xy / m.w * vec2f(0.5, -0.5) + 0.5) * size, vec2f(0.0), size - 1.0));
      if((m.z / m.w - textureLoad(depth, at, 0)) * nearer > 0.0){top = middle;}else{under = middle; hit = at;}
    }
    let far = foot.w + rise.w * under;
    let seen = rainSeen(hit, size, toView, toWorld, depth);
    open = false;
    let last = vec2i(size) - 1;
    let side = select(1, -1, hit.x > last.x / 2);
    let down = select(1, -1, hit.y > last.y / 2);
    let across = rainSeen(hit + vec2i(side * 2, 0), size, toView, toWorld, depth) - seen;
    let along = rainSeen(hit + vec2i(0, down * 2), size, toView, toWorld, depth) - seen;
    var normal = normalize(cross(across, along));
    if(dot(normal, eye - seen) < 0.0){normal = -normal;}
    // Not what stands in front of the vertical. A pixel is long on a surface seen from the side.
    let reach = (0.05 + 0.012 * far) / max(dot(normal, normalize(eye - seen)), 0.1);
    if(length(seen - vec3f(p.x, eye.y + under, p.y)) > reach){continue;}
    if(normal.y < 0.3 || max(length(across), length(along)) > reach * 6.0){return none;}
    return vec4f(eye.y + under, normal.x, normal.z, 1.0);
  }
  return none;
}`
const rainStrikeNode = wgslFn(RAIN_STRIKE_WGSL, [wgslFn(RAIN_SEEN_WGSL) as N]) as unknown as (
  inputs: object,
) => Node<'vec4'>

/** The point of a world lattice of `size` nearest to `centre`: it stays put as the centre moves. */
export const wrap = (home: N, centre: N, size: N) =>
  mod(home.sub(centre).add(size.mul(0.5)), size)
    .sub(size.mul(0.5))
    .add(centre)

/**
 * One splash in the vertex stage: where it is, which way it leaps and what it still has to give.
 * `splash` counts from 0, and `seed` is a random of its own.
 */
export function placeSplash(
  { splash, seed, depth, renderer }: { splash: N; seed: N; depth: N; renderer: unknown },
  out: { at: N; along: N; size: N; alpha: N; life: N },
) {
  const life = rainUniforms.rainTime.mul(RATE).add(seed.x).toVar()
  const age = fract(life).toVar()
  // Each life of a splash is somewhere else.
  const random: N = cellHash(vec2(splash, floor(life))).toVar()
  const share = splash.div(RAIN_SPLASHES).toVar()
  const span = float(RINGS[2][0]).toVar()
  If(share.lessThan(RINGS[0][1]), () => {
    span.assign(RINGS[0][0])
  }).ElseIf(share.lessThan(RINGS[0][1] + RINGS[1][1]), () => {
    span.assign(RINGS[1][0])
  })
  const forward = (cameraWorldMatrix as N).element(2).xyz.negate()
  const centre = cameraPosition.xz.add(forward.xz.mul(span.mul(0.45))).toVar()
  const spot: N = wrap(random.xy.mul(span), centre, vec2(span)).toVar()

  const strike = vec4(0, 0, 0, 1).toVar()
  const dims = depth.size(int(0)) as N
  If(dims.x.greaterThan(1), () => {
    strike.assign(
      rainStrikeNode({
        p: spot,
        eye: cameraPosition,
        toClip: cameraProjectionMatrix.mul(cameraViewMatrix),
        toView: cameraProjectionMatrixInverse,
        toWorld: cameraWorldMatrix,
        nearer: (renderer as { reversedDepthBuffer?: boolean }).reversedDepthBuffer ? 1 : -1,
        depth,
      }),
    )
  }).Else(() => {
    if (!canReadCover(renderer)) return
    const { field, centre: middle } = coverField(0)
    If(coverReady.greaterThan(0.5), () => {
      strike.x.assign(rainLandingNode({ p: spot, centre: middle, field }))
    })
  })

  const normal = vec3(strike.y, strike.yz.dot(strike.yz).oneMinus().max(0).sqrt(), strike.z).toVar()
  out.at.assign(vec3(spot.x, strike.x, spot.y))
  // Off a slope the drops leap away from it. Seen from above they would leap at the eye and have no
  // height, so they lean up the screen.
  const leap = normalize(normal.mul(0.7).add(vec3(0, 0.6, 0))).toVar()
  const eye = normalize(cameraPosition.sub(out.at)).toVar()
  const facing = leap.dot(eye).toVar()
  const lean = smoothstep(0.45, 0.95, facing).mul(1.3)
  out.along.assign(normalize(leap.add((cameraWorldMatrix as N).element(1).xyz.mul(lean))))
  // The far ones stand for the many around them.
  const scale = mix(0.65, 1.3, random.z).mul(mix(1, 1.6, smoothstep(12, 56, span)))
  out.size.assign(vec2(...SPRAY).mul(scale))
  out.at.addAssign(out.along.mul(out.size.y.mul(0.5).sub(scale.mul(RING))))
  // A spot changes sides of its square as the camera moves on: it is gone by then.
  const off = spot.sub(centre).abs().toVar()
  const edge = smoothstep(span.mul(0.42), span.mul(0.5), max(off.x, off.y)).oneMinus()
  out.alpha.assign(strike.w.mul(edge))
  out.life.assign(vec4(age, random.x, random.y, normal.dot(eye)))
}

/**
 * The picture of a splash: two rings that open as flat as the surface is seen, the low crown that a
 * drop raises as it lands, and the spray off the rim of it, each on its own parabola and drawn as
 * long as it moves. `corner` is 0 to 1 across the quad and upwards, `size` that of the quad in
 * metres, and `pixel` that of a pixel there.
 */
export function splashShape(corner: N, size: N, life: N, pixel: N): Node<'float'> {
  const age = life.x
  const scale = size.y.div(SPRAY[1]).toVar()
  const time = age.div(RATE).toVar()
  const p: N = vec2(
    corner.x.sub(0.5).mul(size.x),
    corner.y.mul(size.y).sub(scale.mul(RING)),
  ).toVar()

  const flat = life.w.clamp(0.12, 1).toVar()
  const thick = scale.mul(0.0022).toVar()
  const line = max(thick, pixel.mul(0.7)).toVar()
  const thin = thick.div(line).sqrt()
  /** A circle of `radius` that lies `lift` over the surface. */
  const circle = (radius: N, lift: N): N => {
    const on: N = vec2(p.x, p.y.sub(lift).div(flat)).toVar()
    const reach = on.length().max(1e-4).toVar()
    const steep = vec2(on.x, on.y.div(flat)).div(reach).length()
    return exp(reach.sub(radius).div(steep.mul(line)).pow2().negate()).mul(thin)
  }
  const fade = age.oneMinus().pow2()
  // Water seen along its surface mirrors, and straight down it is clear.
  const mirror = mix(0.75, 0.3, flat)
  const wide = scale.mul(RING * 0.9).mul(age.sqrt())
  const rings = circle(wide, float(0))
    .add(
      circle(wide.mul(0.55), float(0))
        .mul(0.6)
        .mul(smoothstep(0.1, 0.25, age)),
    )
    .mul(fade)
    .mul(mirror)
  // Up in 20 ms and gone in 60.
  const rise = time.div(0.06).clamp().toVar()
  const crown = circle(
    scale.mul(rise.mul(0.006).add(0.007)),
    scale.mul(0.011).mul(rise.mul(rise.oneMinus()).mul(4)),
  )
    .mul(smoothstep(1, 0.5, rise))
    .mul(0.8)

  const drops = float(0).toVar()
  for (let i = 0; i < DROPLETS; i++) {
    const random: N = fract(life.yz.add(vec2(0.618, 0.755).mul(i + 1)))
    // All round the rim, so that they rise as a crown and not as a fan.
    const turn = random.x
      .add(i)
      .mul((2 * Math.PI) / DROPLETS)
      .toVar()
    const out = mix(0.08, 0.22, random.y).toVar()
    const up = mix(0.4, 0.88, fract(random.x.mul(7.3).add(random.y)))
    const speed = vec2(turn.cos().mul(out), up.sub(turn.sin().mul(out).mul(flat)))
      .mul(scale.sqrt())
      .toVar()
    const at = (t: N) => speed.mul(t).sub(vec2(0, t.mul(t).mul(GRAVITY / 2)))
    const head: N = at(time).toVar()
    const trail = head.sub(at(time.sub(0.012).max(0))).toVar()
    const back = head.sub(p)
    const along = back.dot(trail).div(trail.dot(trail).max(1e-6)).clamp()
    const away = back.sub(trail.mul(along)).length()
    const radius = mix(0.0008, 0.0017, random.x)
    // As in `rainThinning`: what is thinner than its pixels is drawn wider and fainter.
    const drawn = max(radius, pixel.mul(0.7))
    const lit = smoothstep(drawn.mul(0.25), drawn.mul(1.4), away).oneMinus()
    const flying = smoothstep(-0.006, 0.002, head.y).mul(smoothstep(0.004, 0.012, time))
    drops.addAssign(lit.mul(radius.div(drawn).sqrt()).mul(flying))
  }
  return max(rings, crown)
    .max(drops.mul(smoothstep(0.85, 1, age).oneMinus()))
    .min(1) as Node<'float'>
}
