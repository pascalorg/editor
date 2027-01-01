import { HalfFloatType } from 'three'
import {
  Fn,
  float,
  int,
  ivec2,
  normalize,
  reflect,
  screenUV,
  select,
  uniform,
  vec2,
  vec3,
  vec4,
  wgslFn,
} from 'three/tsl'
import { type Node, type NodeFrame, type PassNode, RTTNode } from 'three/webgpu'
import { LOOKING_UP_WGSL, roomOpened } from './dim-room'
import { METAL_F0, OWN_REFLECTION_WGSL } from './glossy-lobe'
import type { DaylightAtmosphereSource } from './look'
import { NIGHT_GLAZE, nightPaneNode } from './night-pane'
import { createBounceTint } from './room-bounce'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { indoors, windowSky } from './sky'
import { createEdgeBevel } from './ultra-edge-bevel'
import { ULTRA_GLOSSY_WGSL } from './ultra-glossy'
import { contactReflectionWgsl, createHiZPyramid } from './ultra-hiz'
import { BOUNCE_TINT_WGSL, createLampShade, fitHalf } from './ultra-lamp-shade'
import { getSharedLtcTextures, ULTRA_LTC_PORTAL_WGSL } from './ultra-ltc'
import { createMicroContact } from './ultra-micro-contact'
import { RECEIVER_ROUGHNESS_MAX, resolveWgsl } from './ultra-resolve'
import { spanFar, spanNear } from './ultra-sdf-kernels'
import { createSdfVolume, type SdfVolumeOptions } from './ultra-sdf-volume'
import { createSvgfDenoiser } from './ultra-svgf'
import { indoorSkyDirection, windowGainNode } from './window-radiance'

export const MAX_ALBEDO = 0.85
export const BOUNCE_GAIN = 0.82

/** Metres off a surface at which it looks for another solid beside it. */
const CREASE_REACH = 0.2
/** Of the light of the room, the most such a solid takes. */
const CREASE_SHADE = 0.3
/** Metres off a surface at which it looks again, to tell another solid from its own box. */
const CREASE_BEFORE = 0.12

/**
 * How close another solid stands beside a surface, from 0.14 m on. The cones start 0.2 m out and the
 * micro contact ends at 0.055 m: a vanity would leave no shade on the wall between the two. The
 * last centimetres are the micro contact's, and a solid's inside is none: baths are solid boxes here.
 *
 * The side of a round bath lies inside its own box, and the probe comes out of it near a corner: the
 * box would draw its edge down the enamel. The way out of it leads away from it, while a floor or a
 * wall beside the bath stays as near or comes nearer.
 */
export const NEAR_CREASE_WGSL = `
fn nearCrease(p0:vec3f, n:vec3f, cache0:texture_3d<f32>, linear:sampler) -> f32 {
  let at = (p0 + n * ${CREASE_REACH}) / ${spanNear};
  let edge = max(abs(at.x), max(abs(at.y), abs(at.z)));
  if(edge > 0.48) { return 0.0; }
  let d = textureSampleLevel(cache0, linear, at + 0.5, 0.0).a;
  let near = smoothstep(0.0, 0.02, d) * (1.0 - smoothstep(0.02, 0.14, d)) * (1.0 - smoothstep(0.4, 0.48, edge));
  if(near <= 0.0) { return 0.0; }
  let start = textureSampleLevel(cache0, linear, p0 / ${spanNear} + 0.5, 0.0).a;
  let before = textureSampleLevel(cache0, linear, (p0 + n * ${CREASE_BEFORE}) / ${spanNear} + 0.5, 0.0).a;
  let leaving = smoothstep(0.2, 0.5, (d - before) / ${(CREASE_REACH - CREASE_BEFORE).toFixed(2)});
  // Only for a side: a counter lies in the box of what stands on it, and the inside of a basin looks up.
  // And only deep in the box, by half a voxel: what is nearer its face may as well lie on it.
  let own = smoothstep(0.04, 0.07, -start) * leaving * (1.0 - smoothstep(0.1, 0.35, n.y));
  return near * (1.0 - own);
}`

/**
 * How much brighter a surface mirrors a window for `windowSky.glaze`: all of it at normal
 * incidence on a glaze, none in satin. Never brighter than the window, however grazing the view.
 */
export const MIRRORED_WINDOW_WGSL = `
fn mirroredWindow(glaze:f32, fresnel:f32, rough:f32, indoors:f32) -> f32 {
  let extra = glaze - 1.0;
  let share = (1.0 - fresnel) / (1.0 + extra * fresnel) * (1.0 - smoothstep(0.35, 0.5, rough));
  return 1.0 + extra * share * indoors;
}`

type TraceAtmosphereSource = Parameters<typeof createSdfVolume>[1] &
  Partial<Pick<DaylightAtmosphereSource, 'reflectionRadiance' | 'skyRadiance'>>

export function traceWgsl(reversedDepth: boolean) {
  const bgCheck = reversedDepth ? 'z <= 1e-5' : 'z >= 0.99999'
  const nearNdcZ = reversedDepth ? '1.0' : '0.0'
  return `
fn ultraTrace(uv:vec2f, ready:f32, hizReady:f32, depth:texture_depth_2d, normal:texture_2d<f32>,
              beauty:texture_2d<f32>, reflection:texture_2d<f32>, surface:texture_2d<f32>,
              hiz0:texture_2d<f32>, hiz1:texture_2d<f32>, hiz2:texture_2d<f32>,
              projection:mat4x4f, inverse:mat4x4f, world:mat4x4f, centre0:vec3f, centre1:vec3f,
              cache0:texture_3d<f32>, cache1:texture_3d<f32>, wide1:texture_3d<f32>,
              air1:texture_3d<f32>, linear:sampler, sun:vec3f, key:vec3f, ao:f32,
              keyRG:texture_2d<f32>, portals:texture_2d<f32>, portalCount:i32,
              ltc1:texture_2d<f32>, ltc2:texture_2d<f32>, ltcSampler:sampler,
              skyRefl:vec3f, windowGain:f32, windowGlaze:f32, indoors:f32, frameJitter:f32,
              shade:texture_2d<f32>, nightPane:f32, opened:f32, floorY:f32) -> vec4f {
  let size = vec2f(textureDimensions(depth));
  let pixel = clamp(vec2i(uv * size), vec2i(0), vec2i(size) - vec2i(1));
  let sampleUV = (vec2f(pixel) + 0.5) / size;
  let z = textureLoad(depth, pixel, 0);
  let beautyRGB = textureLoad(beauty, pixel, 0);
  let isBg = ${bgCheck};
  if(beautyRGB.a <= 0.5 || isBg) { return vec4f(0.0); }

  let eye = viewPoint(sampleUV, z, inverse);
  // Preserve signed view depth (orthographic cameras allow near < 0).
  let signedZ = clamp(eye.z, -60000.0, 60000.0);

  let spec = textureLoad(reflection, pixel, 0);
  // Strict MRT receiver eligibility check (rejects glass, transparents, unlit, highlights).
  let isReceiver = spec.a >= 0.0 && spec.a <= ${RECEIVER_ROUGHNESS_MAX};
  if(!isReceiver) { return vec4f(0.0, 0.0, 0.0, signedZ); }

  let ortho = projection[3].w > 0.5;
  let incident = select(normalize(eye), vec3f(0.0, 0.0, -1.0), ortho);
  let packed = textureLoad(normal, pixel, 0).rgb * 2.0 - 1.0;
  let n = packed * inverseSqrt(max(1e-5, dot(packed, packed)));
  let nw = normalize((world * vec4f(n, 0.0)).xyz);
  let dir = normalize((world * vec4f(incident, 0.0)).xyz);
  let worldPos = (world * vec4f(eye, 1.0)).xyz;
  let pos0 = worldPos - centre0;
  let pos1 = worldPos - centre1;

  // Spatial IGN with a bounded golden-ratio temporal phase.
  let ign = fract(52.982 * fract(dot(floor(vec2f(pixel) * 0.5), vec2f(0.06711056, 0.00583715))));
  let jitter = fract(ign + frameJitter);
  let details = textureLoad(surface, pixel, 0);
  let f0 = max(details.g, 0.02);
  let rough = clamp(spec.a, 0.04, 1.0);
  let direct = beautyRGB.rgb * vec3f(textureLoad(keyRG, pixel, 0).rg, details.r) * ao;

  // On a metal, spec holds the level of the room's reflection in the hue of F0 (glossyIndirect).
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let metal = smoothstep(${METAL_F0[0]}, ${METAL_F0[1]}, f0);
  let level = dot(spec.rgb, luma);
  let own = ownReflection(spec.rgb, max(beautyRGB.rgb - direct, vec3f(0.0)), f0);
  let hue = select(vec3f(1.0), spec.rgb / max(level, 1e-6), level > 1e-6);
  let tint = mix(vec3f(1.0), hue, metal);
  let base = max(beautyRGB.rgb - own, vec3f(0.0));

  let edge1 = abs(pos1) / ${spanFar};
  // Until they are baked the cascades hold nothing, or another document. What the screen shows
  // needs none of them: its reflections stay.
  let baked = ready >= 0.5;
  let fade1 = select(0.0, 1.0 - smoothstep(0.41, 0.495, max(edge1.x, max(edge1.y, edge1.z))), baked);
  var delta = vec3f(0.0);

  // 1. Dual-Cascade Diffuse GI + SDF Indirect AO
  if(fade1 > 0.0 && dot(nw, nw) > 0.5) {
    let up = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(nw.y) > 0.95);
    let tangent = normalize(cross(up, nw));
    let binormal = cross(nw, tangent);
    let a = jitter * 2.0943951;
    var rot = vec2f(cos(a), sin(a));
    // What lies in a bath lies in the solid box that stands for it. By day the room lights it.
    let loose = opened * lookingUp(worldPos.y - floorY, nw.y);
    var total = dualCone(pos0, pos1, nw, nw, 0.32, false, loose, cache0, cache1, wide1, linear);
    // 1 center + 3 equilateral rotated azimuth cones (120 deg step) with temporal IGN jitter.
    for(var k=0; k<3; k++) {
      let axis = 0.56 * nw + 0.82849 * (tangent * rot.x + binormal * rot.y);
      total += dualCone(pos0, pos1, nw, axis, 0.32, false, loose, cache0, cache1, wide1, linear);
      rot = vec2f(rot.x * -0.5 - rot.y * 0.8660254, rot.x * 0.8660254 + rot.y * -0.5);
    }
    total *= 0.25;
    let peak = max(base.x, max(base.y, base.z));
    let film = (base + 0.012) / (peak + 0.031) * 0.82;
    let albedo = min(vec3f(${MAX_ALBEDO}), mix(film, dot(film, luma) * hue, metal));
    let diffuse = total.rgb * albedo * (${BOUNCE_GAIN} * (1.0 - f0));
    let lamps = textureLoad(shade, vec2i(uv * vec2f(textureDimensions(shade))), 0);
    let shaded = 0.25 * total.a + ${CREASE_SHADE} * nearCrease(pos0, nw, cache0, linear);
    let block = clamp(base - direct, vec3f(0.0), vec3f(0.42)) * (ao * shaded * lamps.a);
    let bleed = base * bounceTint(total.rgb, base, lamps.rgb, lamps.a) * lamps.a;
    delta += fade1 * (diffuse - block + bleed) * (1.0 - smoothstep(0.9, 2.4, peak));
  }

  // 2. Glossy Specular: Hi-Z Depth Pyramid Screen-Space Trace -> Dual-Cascade 3D SDF -> Exact LTC + Sky PMREM
  if(rough <= 0.74 && dot(n, incident) < 0.0) {
    let reflected = reflect(incident, n);
    let ray = normalize((world * vec4f(reflected, 0.0)).xyz);
    let grazing = pow(clamp(1.0 + dot(incident, n), 0.0, 1.0), 5.0);
    let fresnel = mix(f0, 1.0, grazing);
    let tinted = mix(f0 * tint, vec3f(1.0), grazing);

    var contact = vec4f(0.0);
    if(rough < 0.58) {
      // Two pixels clear of the surface: any farther, and what stands on it is behind the ray.
      let texel = 2.0 * select(abs(eye.z), 1.0, ortho) / (abs(projection[1].y) * size.y);
      contact = hizContactReflection(
        eye + n * min(0.025, 2.0 * texel), reflected, projection, inverse,
        depth, hiz0, hiz1, hiz2, hizReady, normal, beauty, jitter
      );
    }
    let sharp = contact.a * (1.0 - smoothstep(0.24, 0.58, rough));

    var replacement = own;
    if(fade1 > 0.0 && sharp < 1.0) {
      let glossy = dualCone(pos0, pos1, nw, ray, 0.045 + rough * rough * 0.65, true, 0.0, cache0, cache1, wide1, linear);
      replacement = mix(own, tracedReflection(own, glossy.rgb * tinted, glossy.a), fade1);
    }

    // Exact Heitz LTC rectangular window portal specular + live exterior sky/clouds PMREM.
    // Confined to glossy/satin floors, slabs, and walls inside C1, plus truly glossy curved
    // fixtures (e.g. pendant opal glass globes, chandeliers) with rough <= 0.16 so matte ceilings
    // remain excluded while downward-facing glass catches window crescents.
    var framed = 1.0;
    if(fade1 > 0.0 && portalCount > 0 && (sharp < 1.0 || nightPane > 0.0) && rough <= 0.58
       && (nw.y > -0.35 || rough <= 0.16)) {
      // The extra light of a glaze is for F0 near 0.04: a metal mirrors the window as it is.
      let night = mix(mirroredWindow(${NIGHT_GLAZE.toFixed(1)}, fresnel, rough, indoors), 1.0, metal);
      var portalSpec = vec4f(0.0);
      if(nightPane < 1.0) {
        portalSpec = evaluatePortalSpecularLtc(
          pos1, nw, -dir, ray, rough, f0, skyRefl,
          windowGain * mix(mirroredWindow(windowGlaze, fresnel, rough, indoors), 1.0, metal),
          portals, portalCount, ltc1, ltc2, ltcSampler, cache1, linear
        );
      }
      if(nightPane > 0.0) {
        // Without a sky the portals show their own light, that of the room on the window.
        let pane = evaluatePortalSpecularLtc(
          pos1, nw, -dir, ray, rough, f0, vec3f(-1.0), night,
          portals, portalCount, ltc1, ltc2, ltcSampler, cache1, linear
        );
        portalSpec = mix(portalSpec, pane, nightPane);
        // The frame is drawn, so the screen has it: it takes the same boost as the panes it holds.
        framed = mix(1.0, night, nightPane * pane.a);
      }
      // Alpha is aperture coverage. RGB already includes coverage, Fresnel and visibility.
      replacement = replacement * (1.0 - portalSpec.a * fade1) + portalSpec.rgb * (tinted / fresnel) * fade1;
    }

    replacement = mix(replacement, contact.rgb * tinted * framed, sharp);
    delta += (replacement - own) * glossyShare(rough, indoors);
  }

  // 3. Analytical Participating Media Transmittance (Proto B math + ortho AABB-clamped origin)
  var origin1 = pos1;
  var travel = 0.0;
  if(ortho) {
    let nearEye = viewPoint(sampleUV, ${nearNdcZ}, inverse);
    let rawOrigin = (world * vec4f(nearEye, 1.0)).xyz - centre1;
    let rawTravel = max(0.0, dot(pos1 - rawOrigin, dir));
    let halfBox = ${spanFar} * 0.5;
    let safeDir = select(dir, vec3f(1e-6), abs(dir) < vec3f(1e-6));
    let t0v = (-halfBox - rawOrigin) / safeDir;
    let t1v = (halfBox - rawOrigin) / safeDir;
    let tMin = min(t0v, t1v);
    let tEnter = max(0.0, max(tMin.x, max(tMin.y, tMin.z)));
    let startT = min(tEnter, rawTravel);
    origin1 = rawOrigin + dir * startT;
    travel = max(0.0, rawTravel - startT);
  } else {
    travel = length(eye);
    origin1 = pos1 - dir * travel;
  }
  let distance = min(140.0, travel);
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let hg = min(4.0, 0.038325 / pow(max(1e-4, 1.5184 - 1.44 * mu), 1.5));
  let rayleigh = 0.059683 * (1.0 + mu * mu);
  let phase = mix(rayleigh, hg, 0.78);

  var accumScatter = vec3f(0.0);
  var transmittance = 1.0;
  var prevDist = 0.0;
  if(baked && distance > 0.6) {
    for(var i=0; i<6; i++) {
      let frac = (f32(i) + 0.5 + (jitter - 0.5) * 0.7) / 6.0;
      let nextDist = distance * ((f32(i) + 1.0) / 6.0) * ((f32(i) + 1.0) / 6.0);
      let sampleDist = distance * frac * frac;
      let ds = max(0.001, nextDist - prevDist);
      prevDist = nextDist;

      let coord = (origin1 + dir * sampleDist) / ${spanFar} + 0.5;
      var fog = vec4f(0.0, 0.0, 0.0, 1.0);
      if(all(abs(coord - 0.5) < vec3f(0.498))) {
        fog = textureSampleLevel(air1, linear, coord, 0.0);
      }
      let sigmaT = 0.0014;
      let sliceT = exp(-sigmaT * ds);
      // Lamps light the air of a room, which sends on no more than it takes out, spread evenly.
      // Outdoors only opaque pixels would get it, never the sky, glass or water behind them: the
      // lamps of a terrace then veil all that is solid in white.
      let inScatter = key * (fog.a * phase * 0.00028) + fog.rgb * (0.25 * sigmaT * indoors);
      let intScatter = select(inScatter * ds, inScatter * (1.0 - sliceT) / sigmaT, sigmaT > 1e-5);
      accumScatter += intScatter * transmittance;
      transmittance *= sliceT;
    }
  }
  // The whole colour comes down to the limit: channel by channel, the air of a long nave turns from
  // the amber of its lamps to green, then white.
  let mostScatter = max(accumScatter.x, max(accumScatter.y, accumScatter.z));
  delta += accumScatter * (0.11 / max(0.11, mostScatter)) - beautyRGB.rgb * ((1.0 - transmittance) * 0.12);

  // The whole colour comes down to the limit: channel by channel, a lamp in brass turns lemon. The
  // clamp is for the infinite pixel, which would stay in the history.
  let finite = clamp(delta, vec3f(-1e4), vec3f(1e4));
  let most = max(abs(finite.x), max(abs(finite.y), abs(finite.z)));
  return vec4f(finite * (5.0 / max(5.0, most)), signedZ);
}

${OWN_REFLECTION_WGSL}

${BOUNCE_TINT_WGSL}

fn dualCone(p0:vec3f, p1:vec3f, n:vec3f, axis:vec3f, aperture:f32, glossy:bool, loose:f32,
            cache0:texture_3d<f32>, cache1:texture_3d<f32>, wide1:texture_3d<f32>,
            linear:sampler) -> vec4f {
  var t = 0.16;
  var remaining = 1.0;
  var sum = vec4f(0.0);
  // As for the lamps: what holds the surface does not shade it, until the cone nears another solid.
  var held = loose > 0.0;
  var last = 0.0;
  let useNear = all(abs(p0 / ${spanNear}) < vec3f(0.44));
  for(var i=0; i<6; i++) {
    let offset = n * 0.11 + axis * t;
    let radius = t * aperture;
    var tap = vec4f(0.0);
    var minStep = 0.25;
    var width = min(0.42, 0.15 + 0.34 * radius);
    var coverLo = 0.085;
    var sampledNear = false;
    if(i < 2 && useNear && radius < 0.26) {
      let uvw0 = (p0 + offset) / ${spanNear} + 0.5;
      if(all(abs(uvw0 - 0.5) < vec3f(0.48))) {
        tap = textureSampleLevel(cache0, linear, uvw0, 0.0);
        minStep = 0.12;
        width = min(0.24, 0.07 + 0.32 * radius);
        coverLo = 0.035;
        sampledNear = true;
      }
    }
    var uvw1 = vec3f(0.5);
    if(!sampledNear) {
      uvw1 = (p1 + offset) / ${spanFar} + 0.5;
      if(any(abs(uvw1 - 0.5) > vec3f(0.492))) { break; }
      tap = textureSampleLevel(cache1, linear, uvw1, 0.0);
    }

    var cover = 1.0 - smoothstep(coverLo, width + 0.08, tap.a);
    held = held && (i > 0 || tap.a < 0.02) && (last < 0.02 || tap.a > last);
    last = tap.a;
    if(held) { cover *= 1.0 - loose; }
    if(cover > 0.001) {
      var color = tap.rgb;
      if(!sampledNear && radius > 0.28) {
        let coarse = textureSampleLevel(wide1, linear, uvw1, 0.0);
        color = mix(color, coarse.rgb, smoothstep(0.28, 0.72, radius) * 0.94);
      }
      if(!glossy) {
        let peak = max(color.x, max(color.y, color.z));
        color /= 1.0 + peak * (1.35 + radius * radius * 2.8);
      }
      let weight = remaining * cover;
      sum += vec4f(color, select(1.0 / (1.0 + t * t), 1.0, glossy)) * weight;
      remaining -= weight;
      if(remaining < 0.05) { break; }
    }
    t += clamp(tap.a * 0.92, minStep, 2.8);
  }
  return sum;
}

${LOOKING_UP_WGSL}

${NEAR_CREASE_WGSL}

${ULTRA_GLOSSY_WGSL}

${ULTRA_LTC_PORTAL_WGSL}
${MIRRORED_WINDOW_WGSL}

${contactReflectionWgsl(reversedDepth)}`
}

class TraceTarget extends RTTNode {
  constructor(
    node: Node,
    private readonly pass: PassNode,
    private readonly volumeReady: Node,
    private readonly shade: RTTNode,
    private readonly buildHiZ: (frame: NodeFrame) => void,
    private readonly tintRooms: () => void,
  ) {
    super(node, 1, 1, { depthBuffer: false, type: HalfFloatType })
    this.name = 'Ultra_SDFTrace'
  }
  override updateBefore(frame: NodeFrame) {
    this.tintRooms()
    frame.updateBeforeNode(this.pass)
    frame.updateBeforeNode(this.volumeReady)
    frame.updateBeforeNode(this.shade)
    this.buildHiZ(frame)
    fitHalf(this, this.pass)
    return super.updateBefore(frame)
  }
}

export type SdfTraceOptions = SdfVolumeOptions & {
  /** Enable SVGF-lite temporal accumulation + A-Trous denoising (defaults to true when velocity MRT exists). */
  enableSvgf?: boolean
}

type SdfTrace = {
  output: RTTNode
  denoised: RTTNode
  delta: Node<'vec3'>
  /** Factor on the image with the delta, for the creases too narrow for the trace. */
  contact: Node<'vec3'>
  /** Light on the image after that factor, where two faces meet in a worn edge. */
  bevel: Node<'vec3'>
  volume: ReturnType<typeof createSdfVolume>
  hiz: ReturnType<typeof createHiZPyramid>
  svgf: ReturnType<typeof createSvgfDenoiser> | null
  dispose(): void
}

export function createSdfTrace(
  pass: PassNode,
  source: TraceAtmosphereSource,
  ao: boolean,
  options: SdfTraceOptions = {},
): SdfTrace {
  const reversedDepth = options.reversedDepth === true
  const volume = createSdfVolume(pass, source, options)
  const hiz = createHiZPyramid(pass, reversedDepth)
  const { ltc1Node, ltc2Node } = getSharedLtcTextures()
  const { camera } = pass
  const depth = pass.getTextureNode('depth')
  const normal = pass.getTextureNode('normal')
  const beauty = pass.getTextureNode('output')
  const reflection = pass.getTextureNode('reflection')
  const surface = pass.getTextureNode('surface')
  const projection = uniform(camera.projectionMatrix)
  const inverse = uniform(camera.projectionMatrixInverse)
  const world = uniform(camera.matrixWorld)
  const { ready, centre0, centre1, sun, key, cache0, cache1, wide1, air1, portals, portalCount } =
    volume

  // Evaluate exterior sky/clouds PMREM along each glossy pixel's world reflection ray so
  // LTC window portals reflect true sky + clouds through openings (0 CubeUV math in WGSL).
  const skyReflNode = source.reflectionRadiance
    ? Fn(() => {
        // Use the same full-resolution texel as ultraTrace, including odd dimensions.
        const dims = vec2(depth.size(int(0)) as Node<'uvec2'>)
        const pixel = ivec2(screenUV.mul(dims))
        const uv = vec2(pixel).add(0.5).div(dims)
        const z = depth.load(pixel).r
        const ndc = vec4(uv.mul(vec2(2, -2)).add(vec2(-1, 1)), z, float(1))
        const clip = inverse.mul(ndc)
        const eye = clip.xyz.div(select(clip.w.abs().lessThan(1e-6), float(1e-6), clip.w))
        const isOrtho = projection.mul(vec4(0, 0, 0, 1)).w.greaterThan(0.5)
        const incident = select(isOrtho, vec3(0, 0, -1), normalize(eye))
        const packed = normal.load(pixel).rgb.mul(2).sub(1)
        const nView = packed.div(packed.length().max(1e-6))
        const reflView = reflect(incident, nView)
        const reflWorld = normalize(world.mul(vec4(reflView, 0)).xyz)
        return source.reflectionRadiance!(indoorSkyDirection(reflWorld)).mul(
          indoors(windowSky.light),
        )
      })()
    : vec3(-1)

  const hasVelocityMrt = Boolean(pass.getMRT?.()?.has('velocity'))
  const enableSvgf = hasVelocityMrt && options.enableSvgf !== false

  const trace = wgslFn(traceWgsl(reversedDepth))
  const upsample = wgslFn(resolveWgsl(reversedDepth))

  const frameJitterUniform = uniform(0)
  const tint = createBounceTint(daylightRooms, () => volume.producer.getSnapshot()?.boxes ?? null)
  const shade = createLampShade(pass, volume, { projectionInverse: inverse, cameraWorld: world })
  const rawTrace = new TraceTarget(
    trace({
      uv: screenUV,
      ready,
      hizReady: hiz.ready,
      depth,
      normal,
      beauty,
      reflection,
      surface,
      hiz0: hiz.hiz0,
      hiz1: hiz.hiz1,
      hiz2: hiz.hiz2,
      projection,
      inverse,
      world,
      centre0,
      centre1,
      cache0,
      cache1,
      wide1,
      air1,
      linear: cache1,
      sun,
      key,
      ao: ao ? 1 : 0,
      keyRG: pass.getTextureNode(ao ? 'keyRG' : 'surface'),
      portals,
      portalCount,
      ltc1: ltc1Node,
      ltc2: ltc2Node,
      ltcSampler: ltc1Node,
      skyRefl: skyReflNode,
      windowGain: windowGainNode(),
      windowGlaze: windowSky.glaze,
      indoors: daylightUniforms.cameraOutside.oneMinus(),
      frameJitter: frameJitterUniform,
      shade,
      nightPane: nightPaneNode(),
      opened: roomOpened,
      floorY: daylightUniforms.ultraFillFloor,
    }),
    pass,
    ready,
    shade,
    hiz.build,
    () => {
      // The image may already hold this frame's rooms.
      if (tint.update()) options.onSnapshotReady?.()
    },
  )

  const svgf = enableSvgf ? createSvgfDenoiser(pass, rawTrace, frameJitterUniform, volume) : null

  const lowSource = svgf ? svgf.output : rawTrace
  const delta = upsample({
    uv: screenUV,
    low: lowSource,
    normal,
    depth,
    beauty,
    reflection,
    shade,
    inverse,
  }) as Node<'vec3'>

  let disposed = false
  return {
    output: rawTrace,
    denoised: lowSource,
    delta,
    contact: createMicroContact(pass, { sun: ao, reversedDepth, delta }),
    bevel: createEdgeBevel(pass, { reversedDepth, sun, key }),
    volume,
    hiz,
    svgf,
    dispose() {
      if (disposed) return
      disposed = true
      tint.dispose()
      svgf?.dispose()
      rawTrace.dispose()
      shade.dispose()
      hiz.dispose()
      volume.dispose()
      if (!svgf) frameJitterUniform.dispose()
    },
  }
}
