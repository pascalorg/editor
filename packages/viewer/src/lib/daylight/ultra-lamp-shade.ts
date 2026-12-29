import { HalfFloatType } from 'three'
import {
  dot,
  Fn,
  float,
  If,
  int,
  ivec2,
  Loop,
  mix,
  screenUV,
  select,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from 'three/tsl'
import { type Node, type NodeFrame, type PassNode, RTTNode } from 'three/webgpu'
import { drawsWhole } from '../deferred-programs'
import { bounceFacing, hallGainNode } from './hall-light'
import { LAMP_MIN_D2, lampDistribution, lampGraze } from './lamp-near-field'
import { LAMP_BOUNCED } from './room-bounce'
import { daylightRooms, ROOM_HEADER_STRIDE } from './rooms'
import { daylightUniforms } from './runtime'
import { RECEIVER_ROUGHNESS_MAX } from './ultra-resolve'
import { spanNear } from './ultra-sdf-kernels'
import type { createSdfVolume } from './ultra-sdf-volume'

type Float = Node<'float'>
type Vec3 = Node<'vec3'>

const LUMA = vec3(0.2126, 0.7152, 0.0722)

/** Share of the bounces that finds its way to where no lamp shines. */
const SHADOWED = 0.4
/** Metres of a box that let through 1/e: boxes bound a chair or a plant, they do not fill it. */
const POROUS = 0.2
/**
 * The cones find the hue around a surface but a few hundredths of its light. Against that scale,
 * how much the lamps' own hue weighs, and in full shade the surface's: light bounces on in a crease.
 */
const LAMP_HUE = 0.06
const OWN_HUE = 0.08
/** Of each colour of the lamps, what the bounces keep: a room has more in it than one glaze. */
const HUE_KEPT = 0.75
const HUE_GAINED = 1.3

/**
 * The room light has no shadows: its lamps shine through the furniture. This marches the near
 * distance field to the four strongest of them.
 */
export const LAMP_SHADE_WGSL = `
fn lampShade(p:vec3f, n:vec3f, loose:bool, a:vec4f, b:vec4f, c:vec4f, d:vec4f, rest:f32,
             ambient:f32, sky:f32, limit:f32, near:texture_3d<f32>, linear:sampler) -> vec2f {
  let edge = abs(p) / ${spanNear};
  let known = 1.0 - smoothstep(0.38, 0.47, max(edge.x, max(edge.y, edge.z)));
  if(known <= 0.0) { return vec2f(1.0, 0.0); }
  let four = a.w + b.w + c.w + d.w;
  let direct = four + rest;
  let through = rest + lampWay(p, n, a, loose, near, linear) + lampWay(p, n, b, loose, near, linear)
              + lampWay(p, n, c, loose, near, linear) + lampWay(p, n, d, loose, near, linear);
  let before = direct + ambient + sky;
  let seen = (through + before * 0.05) / (direct + before * 0.05);
  let bounced = (ambient + direct * ${LAMP_BOUNCED}) * mix(${SHADOWED}, 1.0, seen);
  let after = through * ${1 - LAMP_BOUNCED} + bounced + sky;
  // The room light rolls off towards its limit, so a bright spot loses less than its lamp does.
  let level = (1.0 - exp(-after / limit)) / max(1.0 - exp(-before / limit), 1e-6);
  return vec2f(mix(1.0, level, known), known * bounced / max(after, 1e-6));
}

fn nearField(p:vec3f, near:texture_3d<f32>, linear:sampler) -> f32 {
  let coord = p / ${spanNear} + 0.5;
  if(any(abs(coord - 0.5) > vec3f(0.495))) { return 4.0; }
  return textureSampleLevel(near, linear, coord, 0.0).a;
}

fn lampWay(p:vec3f, n:vec3f, lamp:vec4f, loose:bool, near:texture_3d<f32>,
           linear:sampler) -> f32 {
  // What is left of lamp.w, the light of a lamp standing at p + lamp.xyz.
  if(lamp.w <= 0.0) { return 0.0; }
  let far = length(lamp.xyz);
  let dir = lamp.xyz / max(far, 1e-4);
  let rise = max(dot(n, dir), 0.0);
  // A lamp stands inside the box of its own fitting.
  let end = far - 0.2 - 2.0 * max(0.0, -nearField(p + lamp.xyz, near, linear));
  // So does a cushion in the box of its sofa. A wall there is behind something one can see through.
  var inside = loose;
  var depth = 0.0;
  var t = 0.1;
  for(var i=0; i<12; i++) {
    if(t >= end || depth > 4.0) { break; }
    let d = nearField(p + n * 0.06 + dir * t, near, linear);
    let stride = clamp(abs(d), 0.09, 1.2);
    inside = inside && d < 0.02;
    if(!inside) {
      // Its own wall runs along a lamp's light: only what comes closer than it is in the way.
      let clearance = min(0.06 + t * rise, 0.05 + 0.04 * t);
      depth += min(stride, end - t) * (1.0 - smoothstep(0.1, 0.8, d / clearance)) / ${POROUS};
    }
    t += stride;
  }
  return lamp.w * exp(-depth);
}`

/**
 * The room light bounces in the colour of its lamps. What reaches a surface has the colour of the
 * surfaces around it. Gives the change to the light of that surface, its luminance kept.
 */
export const BOUNCE_TINT_WGSL = `
fn bounceTint(gathered:vec3f, base:vec3f, bounce:vec3f, level:f32) -> vec3f {
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let share = dot(bounce, luma);
  if(share <= 1e-4) { return vec3f(0.0); }
  let lamp = bounce / share;
  let around = gathered + lamp * (dot(base, luma) * ${LAMP_HUE} * level) + base * (${OWN_HUE} * (1.0 - level));
  let hue = around / max(dot(around, luma), 1e-6);
  let ratio = clamp(hue / max(lamp, vec3f(1e-3)), vec3f(${HUE_KEPT}), vec3f(${HUE_GAINED}));
  return (ratio / dot(ratio * lamp, luma) - 1.0) * share;
}`

export type LampLedger = {
  /** The surface has its own room behind it: furniture, not a wall. */
  loose: Node<'bool'>
  /** Offset to each of the four strongest lamps, and the light it sends straight there. */
  lamps: Node<'vec4'>[]
  rest: Float
  /** Light with no direction: the room's bounce, and the wrap that stands in for more of it. */
  ambient: Float
  sky: Float
  /** Hue of the room's bounce, and that of the lamps as the room light draws them. */
  hue: Vec3
  drawn: Vec3
}

/** The lamp term of rooms.ts at a world position, lamp by lamp, before its gain. */
export function withLampLedger(
  position: Vec3,
  normal: Vec3,
  use: (ledger: LampLedger) => void,
): void {
  const read = daylightRooms.map.lut.roomTexel
  const room = int(daylightRooms.roomAtNode(position.add(normal.mul(vec3(0.1, 0.18, 0.1))))).toVar()
  If(room.greaterThanEqual(0), () => {
    const base = room.mul(ROOM_HEADER_STRIDE).toVar()
    const h0 = read(base).toVar()
    If(h0.x.greaterThan(0.5).and(h0.z.greaterThan(0)), () => {
      const h1 = read(base.add(1)).toVar()
      const h3 = read(base.add(3)).toVar()
      const grid = read(base.add(4)).toVar()
      const level = daylightRooms.map.levelTexel1(read(base.add(2)).z)
      const point = position.sub(vec3(0, level.z, 0)).toVar()
      const lamps = [vec4(0).toVar(), vec4(0).toVar(), vec4(0).toVar(), vec4(0).toVar()]
      const rest = float(0).toVar()
      const wrap = float(0).toVar()
      const drawn = vec3(0).toVar()
      Loop({ start: int(0), end: int(h0.z), type: 'int', condition: '<' }, ({ i }) => {
        const at = int(h0.y).add(int(i).mul(2)).toVar()
        const source = read(at).toVar()
        const power = read(at.add(1)).toVar()
        drawn.addAssign(power.xyz)
        const way = source.xyz.sub(point).toVar()
        const d2 = dot(way, way).toVar()
        const d = d2.sqrt().max(1e-4).toVar()
        const dir = way.div(d).toVar()
        const facing = dot(normal, dir).toVar()
        const cosine = facing.max(0)
        const window = d.div(source.w).pow(4).oneMinus().clamp().pow(2)
        const reach = dot(power.xyz, LUMA).mul(window).toVar()
        const light = reach
          .div(d2.max(LAMP_MIN_D2))
          .mul(lampDistribution(dir, power.w, normal, d))
          .toVar()
        wrap.addAssign(light.mul(facing.mul(0.78).add(0.22).max(0).sub(cosine)))
        const graze = reach.mul(lampGraze(d2, facing, power.w, normal))
        const next = vec4(way, light.mul(cosine).add(graze)).toVar()
        for (const lamp of lamps) {
          If(next.w.greaterThan(lamp.w), () => {
            const weaker = lamp.toVar()
            lamp.assign(next)
            next.assign(weaker)
          })
        }
        rest.addAssign(next.w)
      })
      const bounce = h3.xyz.mul(bounceFacing(normal)).mul(hallGainNode(grid.w)).toVar()
      const bounceLuma = dot(bounce, LUMA)
      const behind = int(daylightRooms.roomAtNode(position.sub(normal.mul(0.32))))
      use({
        // The room map knows no heights: below a floor and above a ceiling it still finds the room.
        loose: behind
          .equal(room)
          .and(point.y.greaterThan(grid.y.add(0.05)))
          .and(point.y.lessThan(h3.w.sub(0.05))),
        lamps,
        rest,
        ambient: wrap.add(bounceLuma),
        // Three analytic windows' worth, as the room light adds it, in units of the lamps.
        sky: dot(h1.yzw, LUMA)
          .mul(daylightRooms.bounceGain)
          .mul(3)
          .div(daylightRooms.lampGain.mul(daylightRooms.lampView).max(1e-3)),
        hue: bounce.div(bounceLuma.max(1e-5)),
        drawn: drawn.div(dot(drawn, LUMA).max(1e-5)),
      })
    })
  })
}

/** Follows the depth of `pass` at half its size. */
export function fitHalf(target: RTTNode, pass: PassNode) {
  const { width, height } = pass.getTexture('depth')
  const w = Math.max(1, Math.ceil(width / 2))
  const h = Math.max(1, Math.ceil(height / 2))
  if (target.renderTarget?.width !== w || target.renderTarget.height !== h) target.setSize(w, h)
}

const strength = () =>
  daylightUniforms.ultraNightGlow.value *
  daylightUniforms.ultraCloseLight.value *
  (1 - daylightUniforms.cameraOutside.value)

class LampShadeTarget extends RTTNode {
  private blank = false
  constructor(
    node: Node,
    private readonly pass: PassNode,
    private readonly ready: { value: number } & Node,
  ) {
    super(node, 1, 1, { depthBuffer: false, type: HalfFloatType })
    this.name = 'Ultra_LampShade'
  }
  override updateBefore(frame: NodeFrame): undefined {
    frame.updateBeforeNode(this.pass)
    frame.updateBeforeNode(this.ready)
    fitHalf(this, this.pass)
    // One neutral frame stays valid for as long as no lamp needs shading.
    const off = this.ready.value < 0.5 || strength() <= 0
    if (off && this.blank && !this.textureNeedsUpdate) return
    this.blank = drawsWhole(() => super.updateBefore(frame)) && off
  }
}

type NearField = Pick<ReturnType<typeof createSdfVolume>, 'ready' | 'centre0' | 'cache0'>

/** The shade of the lamps at a point, as far as `gate` lets it in (see `createLampShade`). */
export function shadeLamps(
  position: Vec3,
  normal: Vec3,
  { centre0, cache0 }: Pick<NearField, 'centre0' | 'cache0'>,
  gate: Float,
): Node<'vec4'> {
  const result = vec4(0, 0, 0, 1).toVar()
  withLampLedger(position, normal, ({ loose, lamps, rest, ambient, sky, hue, drawn }) => {
    const shaded = wgslFn(LAMP_SHADE_WGSL)({
      p: position.sub(centre0),
      n: normal,
      loose,
      a: lamps[0]!,
      b: lamps[1]!,
      c: lamps[2]!,
      d: lamps[3]!,
      rest,
      ambient,
      sky,
      limit: daylightRooms.lampMaxE,
      near: cache0,
      linear: cache0,
    }) as Node<'vec2'>
    const { x: level, y: share } = shaded.toVar()
    // In the open the room light has this hue already. In shade it lacks a bounce or two.
    const seen = mix(hue, drawn.mul(drawn).div(hue.max(1e-3)), level.oneMinus())
    result.assign(
      vec4(seen.div(dot(seen, LUMA).max(1e-5)).mul(share).mul(gate), mix(float(1), level, gate)),
    )
  })
  return result
}

type Surroundings = {
  projectionInverse: Node<'mat4'>
  cameraWorld: Node<'mat4'>
}

/**
 * Half-resolution shade of the room's lamps. `a` scales what the surface scatters; `rgb` is the
 * colour the room light gives its bounces, and its luminance their share of the light left.
 */
export function createLampShade(
  pass: PassNode,
  volume: NearField,
  { projectionInverse, cameraWorld }: Surroundings,
): RTTNode {
  const depth = pass.getTextureNode('depth')
  const normal = pass.getTextureNode('normal')
  const beauty = pass.getTextureNode('output')
  const reflection = pass.getTextureNode('reflection')
  const { ultraNightGlow, ultraCloseLight, cameraOutside } = daylightUniforms
  const node = Fn(() => {
    const result = vec4(0, 0, 0, 1).toVar()
    const gate = ultraNightGlow
      .mul(ultraCloseLight)
      .mul(cameraOutside.oneMinus())
      .mul(select((volume.ready as Float).greaterThan(0.5), 1, 0))
      .toVar()
    const dims = vec2(depth.size(int(0)) as Node<'uvec2'>)
    const pixel = ivec2(screenUV.mul(dims)).toVar()
    const receiver = reflection.load(pixel).a.toVar()
    const drawn = beauty
      .load(pixel)
      .a.greaterThan(0.5)
      .and(receiver.greaterThanEqual(0))
      .and(receiver.lessThanEqual(RECEIVER_ROUGHNESS_MAX))
    If(gate.greaterThan(0).and(drawn), () => {
      const uv = vec2(pixel).add(0.5).div(dims)
      const ndc = vec4(uv.mul(vec2(2, -2)).add(vec2(-1, 1)), depth.load(pixel).r, float(1))
      const clip = projectionInverse.mul(ndc).toVar()
      const position = cameraWorld.mul(vec4(clip.xyz.div(clip.w), 1)).xyz.toVar()
      const packed = normal.load(pixel).rgb.mul(2).sub(1)
      const facing = cameraWorld.mul(vec4(packed, 0)).xyz.normalize().toVar()
      result.assign(shadeLamps(position, facing, volume, gate))
    })
    return result
  })()
  return new LampShadeTarget(node, pass, volume.ready as unknown as { value: number } & Node)
}
