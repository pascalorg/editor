import { screenUV, uniform, vec3, wgslFn } from 'three/tsl'
import type { Node, PassNode } from 'three/webgpu'
import { METAL_F0 } from './glossy-lobe'
import { RECEIVER_ROUGHNESS_MAX } from './ultra-resolve'
import { DIRECT_SUN_GGX_WGSL } from './ultra-sdf-kernels'

/** Metres on each side of a sharp edge over which it turns from one face to the other. */
export const BEVEL_RADIUS = 0.005
/** That in pixels: no bevel up to the first, all of it from the second, no wider than the last. */
export const BEVEL_PIXELS = [1.2, 2, 4] as const
/** At the edge, how much of the light of a face comes from the other: 0.5 would leave no step. */
export const BEVEL_WRAP = 0.4
/** Cosines: of two faces that make an edge at most, of two taps where one bends, and where not. */
const [FOLD, BENT, FLAT] = [0.72, 0.95, 0.985]
/** Metres to the other face at most, and how far under this one it lies, seen from straight ahead. */
const [REACH, UNDER, DEEP] = [2.2 * BEVEL_RADIUS, 0.0005, 1.8 * BEVEL_RADIUS]
/** Of the light on it, the most a surface scatters: what it shows tells the least there is. */
const WHITE = 0.85
/** The most a glint shows of a light, over a white surface that faces it. */
const GLINT = 2.5
/** Light from which a surface may be a lamp, and is one. No edge mirrors or shows more. */
const LAMP = [0.9, 2.4] as const

/**
 * What a worn edge adds to a sharp one. Nothing real ends in a corner of 0 mm: its last millimetres
 * turn from one face to the other, and somewhere on the way they mirror the light.
 * The planes of the two faces tell where on that turn a pixel is, not the tap that found the other
 * one: no pattern shows. Only flat faces that meet have an edge. A pipe bends on past the taps, what
 * is behind an outline does not go on from it, and relief is flat in depth.
 */
export const edgeBevelWgsl = (reversedDepth: boolean) => `
fn edgeBevel(uv:vec2f, depth:texture_depth_2d, normal:texture_2d<f32>, beauty:texture_2d<f32>,
             reflection:texture_2d<f32>, surface:texture_2d<f32>, projection:mat4x4f,
             inverse:mat4x4f, world:mat4x4f, sun:vec3f, key:vec3f) -> vec3f {
  let size = vec2f(textureDimensions(depth));
  let last = vec2i(size) - vec2i(1);
  let pixel = clamp(vec2i(uv * size), vec2i(0), last);
  let z = textureLoad(depth, pixel, 0);
  let own = bevelLight(pixel, beauty, reflection);
  if(own.a <= 0.0 || ${reversedDepth ? 'z <= 1e-5' : 'z >= 0.99999'}) { return vec3f(0.0); }
  let p = bevelPoint(pixel, z, size, inverse);
  let ortho = projection[3].w > 0.5;
  let v = select(-normalize(p), vec3f(0.0, 0.0, 1.0), ortho);
  let texel = 2.0 * max(select(-p.z, 1.0, ortho), 1e-3) / (size.y * projection[1].y);
  let wide = ${BEVEL_RADIUS} / texel;
  let known = smoothstep(${BEVEL_PIXELS[0]}, ${BEVEL_PIXELS[1]}.0, wide) * own.a;
  if(known <= 0.0) { return vec3f(0.0); }
  let reach = clamp(wide, 1.6, ${BEVEL_PIXELS[2]}.0);
  let radius = min(${BEVEL_RADIUS}, ${BEVEL_PIXELS[2]}.0 * texel);
  let n = bevelFacing(pixel, normal);
  var most = 0.0;
  var spread = 0.0;
  var facing = vec3f(0.0);
  var light = vec4f(0.0);
  var mirror = vec4f(0.0);
  var finish = vec2f(0.0);
  var turn = vec2f(1.0, 0.0);
  for(var i=0; i<16; i++) {
    // Half as far the second time around, for a face that ends before the first ring.
    let hop = vec2i(floor(turn * max(1.0, reach * select(1.0, 0.5, i > 7)) + 0.5));
    turn = vec2f(turn.x - turn.y, turn.x + turn.y) * ${Math.SQRT1_2};
    let tap = pixel + hop;
    if(any(tap < vec2i(0)) || any(tap > last)) { continue; }
    let m = bevelFacing(tap, normal);
    if(dot(n, m) >= ${FOLD}) { continue; }
    let far = textureLoad(depth, tap, 0);
    let lit = bevelLight(tap, beauty, reflection);
    if(lit.a <= 0.0 || ${reversedDepth ? 'far <= 1e-5' : 'far >= 0.99999'}) { continue; }
    let q = bevelPoint(tap, far, size, inverse);
    let way = q - p;
    // From low over a counter, a pixel of it is centimetres long.
    let slant = clamp(1.0 / max(min(dot(n, v), dot(m, v)), 1e-3), 1.0, 4.0);
    if(length(way) >= ${REACH} * slant || abs(dot(way, n)) >= ${DEEP} * slant) { continue; }
    // Each face goes on straight, away from the edge. The other may end there, but not bend.
    let near = bevelRun(pixel - hop, p, n, last, size, inverse, depth, normal);
    let next = bevelRun(tap + hop, q, m, last, size, inverse, depth, normal);
    let straight = smoothstep(${BENT}, ${FLAT}, near.w)
                 * select(smoothstep(${BENT}, ${FLAT}, next.w), 1.0, next.w < 0.5);
    // At the edge itself the gap is nothing: to ask for more would leave holes along it.
    let gap = dot(way, next.xyz);
    if(straight <= 0.0 || dot(way, near.xyz) >= -${UNDER} || gap <= -0.0002) { continue; }
    // How far the edge is, over how far the bevel goes: a pixel at least, but then a paler one.
    let edge = cross(near.xyz, next.xyz);
    let sine = max(length(edge), 0.2);
    let along = dot(edge, v) / sine;
    let pitch = texel * sqrt(max(0.0, 1.0 - along * along)) / max(dot(n, v), 0.1);
    let band = max(radius, pitch);
    let part = (1.0 - smoothstep(0.0, 1.0, max(gap, 0.0) / (sine * band)))
             * (straight * lit.a * known * radius / band);
    most = max(most, part);
    spread = max(spread, length(m - n) * pitch / (2.0 * band));
    facing += m * part;
    light += vec4f(lit.rgb, 1.0) * part;
    mirror += min(textureLoad(reflection, tap, 0), vec4f(${LAMP[1]})) * part;
    finish += textureLoad(surface, tap, 0).rg * part;
  }
  if(light.a <= 1e-4) { return vec3f(0.0); }
  let r = min(textureLoad(reflection, pixel, 0), vec4f(${LAMP[1]}));
  let s = textureLoad(surface, pixel, 0);
  let m = facing / max(length(facing), 1e-6);
  let other = light.rgb / light.a;
  let glaze = mirror / light.a;
  let look = finish / light.a;
  // No image holds a finish itself. Where the two are not the same, only the level of the light
  // goes over the edge: marble does not whiten the oak under it.
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let level = clamp(dot(other, luma) / max(dot(own.rgb, luma), 1e-4), 0.5, 2.0);
  let apart = smoothstep(vec2f(0.06, 0.01), vec2f(0.15, 0.03), abs(vec2f(glaze.a - r.a, look.g - s.g)));
  let wrap = (mix(own.rgb * level, other, (1.0 - apart.x) * (1.0 - apart.y)) - own.rgb) * (${BEVEL_WRAP} * most);
  // Two faces are a light meter: each sees the light of the room at its own angle, so together they
  // tell where it stands. A metal scatters none of it, but mirrors it: half may be no lamp.
  let round = normalize(mix(n, m, 0.5 * most));
  let metal = smoothstep(vec2f(${METAL_F0[0]}), vec2f(${METAL_F0[1]}), vec2f(s.g, look.g));
  let onA = mix(own.rgb * ((1.0 - s.r) / ${WHITE}), r.rgb / max(s.g, 0.02), metal.x);
  let onB = mix(other * ((1.0 - look.r) / ${WHITE}), glaze.rgb / max(look.g, 0.02), metal.y);
  let lamp = n * dot(onA, luma) + m * dot(onB, luma);
  // What turns within a pixel widens its highlight, so no edge sparkles, however polished. The
  // lights of a room are wide themselves. That of the sun shows where one of the faces is in it.
  let width = r.a * r.a * r.a * r.a + spread * spread / 6.0;
  let shine = bevelGgx(round, v, lamp / max(length(lamp), 1e-6), sqrt(sqrt(width + 0.06)), s.g);
  let glint = bevelGgx(round, v, (vec4f(sun, 0.0) * world).xyz, sqrt(sqrt(width)), s.g);
  let shown = (onA + onB) * (0.5 * metal.x * s.g)
            + sqrt(onA * onA + onB * onB) * (min(${Math.PI} * shine, ${GLINT}) * (1.0 - 0.5 * metal.x))
            + key * (min(glint, ${GLINT / Math.PI}) * smoothstep(0.0, 0.1, max(s.r, look.r)));
  // Plaster and raw oak have no glint.
  return wrap + max(min(shown, vec3f(${LAMP[1]})) - r.rgb, vec3f(0.0)) * ((1.0 - smoothstep(0.5, 0.85, r.a)) * most);
}

// The light a pixel scatters, and how much of it counts: none of a lamp, of glass or of the sky.
fn bevelLight(pixel:vec2i, beauty:texture_2d<f32>, reflection:texture_2d<f32>) -> vec4f {
  let b = textureLoad(beauty, pixel, 0);
  let r = textureLoad(reflection, pixel, 0);
  if(b.a <= 0.5 || r.a < 0.0 || r.a > ${RECEIVER_ROUGHNESS_MAX}) { return vec4f(0.0); }
  let light = max(min(b.rgb, vec3f(65504.0)) - min(r.rgb, vec3f(65504.0)), vec3f(0.0));
  return vec4f(light, 1.0 - smoothstep(${LAMP[0]}, ${LAMP[1]}, max(light.x, max(light.y, light.z))));
}

// The normal of a face, less the relief that its depth does not have towards another tap. And the
// cosine between the two taps, or -1 where the other one is not on this face.
fn bevelRun(tap:vec2i, p:vec3f, n:vec3f, last:vec2i, size:vec2f, inverse:mat4x4f,
            depth:texture_depth_2d, normal:texture_2d<f32>) -> vec4f {
  let way = bevelPoint(tap, textureLoad(depth, tap, 0), size, inverse) - p;
  let along = way * inverseSqrt(max(dot(way, way), 1e-12));
  let lean = dot(n, along);
  if(any(tap < vec2i(0)) || any(tap > last) || abs(lean) > 0.3) { return vec4f(n, -1.0); }
  return vec4f(normalize(n - along * lean), dot(n, bevelFacing(tap, normal)));
}

fn bevelFacing(pixel:vec2i, normal:texture_2d<f32>) -> vec3f {
  let n = textureLoad(normal, pixel, 0).rgb * 2.0 - 1.0;
  return n * inverseSqrt(max(dot(n, n), 1e-5));
}

fn bevelPoint(pixel:vec2i, z:f32, size:vec2f, inverse:mat4x4f) -> vec3f {
  let ndc = (vec2f(pixel) + 0.5) / size * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let eye = inverse * vec4f(ndc, z, 1.0);
  return eye.xyz / select(eye.w, 1e-7, abs(eye.w) < 1e-7);
}
${DIRECT_SUN_GGX_WGSL.replace('directSunGgx', 'bevelGgx')}`

/** The light `edgeBevelWgsl` adds to an Ultra pass, in the sun of `sun` (its way) and `key`. */
export function createEdgeBevel(
  pass: PassNode,
  { reversedDepth, sun, key }: { reversedDepth: boolean; sun?: Node<'vec3'>; key?: Node<'vec3'> },
): Node<'vec3'> {
  return wgslFn(edgeBevelWgsl(reversedDepth))({
    uv: screenUV,
    depth: pass.getTextureNode('depth'),
    normal: pass.getTextureNode('normal'),
    beauty: pass.getTextureNode('output'),
    reflection: pass.getTextureNode('reflection'),
    surface: pass.getTextureNode('surface'),
    projection: uniform(pass.camera.projectionMatrix),
    inverse: uniform(pass.camera.projectionMatrixInverse),
    world: uniform(pass.camera.matrixWorld),
    sun: sun ?? vec3(0),
    key: key ?? vec3(0),
  }) as Node<'vec3'>
}
