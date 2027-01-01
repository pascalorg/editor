import { screenUV, toneMappingExposure, uniform, wgslFn } from 'three/tsl'
import type { Node, PassNode } from 'three/webgpu'
import { daylightUniforms } from './runtime'
import { RECEIVER_ROUGHNESS_MAX } from './ultra-resolve'

/** Metres from a surface within which another one takes light from it. */
export const MICRO_RADIUS = 0.055
/** How strongly what stands there takes light. */
export const MICRO_STRENGTH = 0.75
/** The most that counts of it: the corner of a room is then no darker than the foot of a prop. */
const MOST = 0.5
/** Ways the pattern looks from a pixel, and taps on each. */
const SPOKES = 14
const STEPS = 4
/** Of the light on it, the most a white finish sends back. */
const WHITE = 0.85
/**
 * On screen before the grade, how bright the brighter of two surfaces shows where they may light
 * each other: not up to the first, as a white bath in shade shows as dark as the concrete under it,
 * in full from the last.
 */
const BRIGHT = [0.2, 0.35] as const
/** Its finish over that of what stands on it: a dark one up to the first, as pale from the last. */
const AS_PALE = [0.3, 0.65] as const

/** Metres under a surface within which what lies there lights it, and taps that look for it. */
export const UNDER_RADIUS = 0.18
const UNDER_STEPS = 8
/** Downward part of a flat normal from which a surface has an underside. */
const UNDER_LEAN = [0.03, 0.17] as const
/** What the relief of a tiled wall leans by at most, in the normal of the image. */
const RELIEF = 0.25
/** Of the light of a counter, the most an overhang shows: a white finish, over a counter it shades. */
const WHITEST = 0.725
/** The most an underside may have been left short of light, whichever way it faces. */
const SHORT = 5
/** Its light over the brightest below: a dark finish up to the first, a pale one from the last. */
const PALE = [0.05, 0.13] as const
/** Of the light of the room, what the GTAO and the distance field took for a counter all around. */
const TAKEN = 0.43

/** Metres within which a counter lights the shaded side of what stands on it: three tumblers. */
export const SIDE_RADIUS = 0.28
/** How far a side turns from the window, in units of the day fill: from the first on, all by the last. */
const SIDE_AWAY = [0.3, 1.6] as const
/** Upward part of a normal at which the fill of a dim room already lights the surface in full. */
const SIDE_TILT = 0.1
/** As `SHORT`, for a side: the light of the room, which knows no counter, is most of what it has. */
const SIDE_SHORT = 3.5
/** The counter around a prop over the part of it the screen shows, as rays through the scene count it. */
const SIDE_SEEN = 1.3
/**
 * On screen before the grade, what shows as white. A patch of sun or a lit rim shows brighter still,
 * which tells nothing of the finish of what stands before it: it counts for no more.
 */
const GLARE = 0.7
/** Metres between the taps that look for the end of a flat face, and taps each way. */
const RUN_STEP = 0.06
const RUN_STEPS = 4
/** Taps in line from which a face is no prop but a wall or a frame, and those that leave no doubt. */
const RUN = [2.5, 4] as const
/** Taps in line from foot to top that a round prop may have besides: it is a prop up to 30 cm. */
const ROUND = 2
/** Taps that see past the face, likewise, for it to be one. What hides a tap says nothing. */
const PAST = [0.5, 2.5] as const

/**
 * What the last centimetres before a contact leave of the light a surface scatters, per channel.
 *
 * The GTAO starts 3 cm out at half resolution, and the lamps and windows of a room cast no shadow:
 * a bottle on a counter seems to float. This looks at every surface on screen around a pixel, at
 * full resolution, in 3D: what stands above its plane and within reach takes light from it. What is
 * only behind or in front of it on screen is out of reach, so an outline draws no halo.
 *
 * What stands there is not black. It hides the light of the room and sends its own instead: white
 * marble gives porcelain nearly all of it back, an amber bottle nothing. See `microBack`.
 *
 * The underside of a basin gets light instead, from the counter it stands on: see `underLight`. The
 * factor is then above 1.
 */
export const microContactWgsl = (reversedDepth: boolean) => `
fn microContact(uv:vec2f, depth:texture_depth_2d, beauty:texture_2d<f32>, reflection:texture_2d<f32>,
                keyRG:texture_2d<f32>, surface:texture_2d<f32>, sun:f32, projection:mat4x4f,
                inverse:mat4x4f, normal:texture_2d<f32>, world:mat4x4f, delta:vec3f,
                exposure:f32) -> vec3f {
  let size = vec2f(textureDimensions(depth));
  let last = vec2i(size) - vec2i(1);
  let pixel = clamp(vec2i(uv * size), vec2i(0), last);
  let z = textureLoad(depth, pixel, 0);
  let b = textureLoad(beauty, pixel, 0);
  let r = textureLoad(reflection, pixel, 0);
  if(b.a <= 0.5 || (${reversedDepth ? 'z <= 1e-5' : 'z >= 0.99999'}) || r.a < 0.0
     || r.a > ${RECEIVER_ROUGHNESS_MAX}) {
    return vec3f(1.0);
  }
  let p = microPoint(pixel, z, size, inverse);
  let away = select(-p.z, 1.0, (projection * vec4f(0.0, 0.0, 0.0, 1.0)).w > 0.5);
  // The reach on screen, in pixels. A few of them cannot draw a crease, only a flicker.
  let reach = ${MICRO_RADIUS} * 0.5 * size.y * (projection * vec4f(0.0, 1.0, 0.0, 0.0)).y / max(away, 1e-3);
  let known = smoothstep(3.0, 7.0, reach);
  if(known <= 0.0) { return vec3f(1.0); }
  // Close to the eye the pattern would leave gaps between its taps.
  let spread = min(reach, 72.0);

  let n = microNormal(pixel, p, z, last, size, inverse, depth);
  let up = vec3f(world[0].y, world[1].y, world[2].y);
  // At an outline depth makes up a slope that the normal of the image does not have. And the foot of
  // a basin is a row less than a pixel high: only the image has a normal for it.
  let facing = microFacing(pixel, normal);
  let lean = -dot(facing, up);
  // The sun has its own contact shadow. A reflection shows what stands there, and a lamp shines.
  let own = max(b.rgb - r.rgb, vec3f(0.0));
  let lit = max(own - microKey(pixel, b.rgb, sun, keyRG, surface), vec3f(0.0));

  var taken = 0.0;
  var given = vec3f(0.0);
  var turn = vec2f(1.0, 0.0);
  for(var spoke=0; spoke<${SPOKES}; spoke++) {
    // The highest that something within reach stands above the plane, this way.
    var rise = 0.0;
    var highest = pixel;
    for(var i=0; i<${STEPS}; i++) {
      // Every other spoke looks between the taps of its neighbours.
      let share = (f32(i) + 0.5 + 0.5 * f32(spoke % 2)) / ${STEPS}.5;
      let tap = pixel + vec2i(floor(turn * max(f32(i) + 1.0, spread * share * sqrt(share)) + 0.5));
      if(any(tap < vec2i(0)) || any(tap > last)) { break; }
      let way = microPoint(tap, textureLoad(depth, tap, 0), size, inverse) - p;
      let far = length(way);
      if(far >= ${MICRO_RADIUS} || far <= 1e-5) { continue; }
      let near = 1.0 - far * far / ${MICRO_RADIUS * MICRO_RADIUS};
      let stands = (dot(way, n) / far - 0.08) * near;
      if(stands > rise) { rise = stands; highest = tap; }
    }
    if(rise > 0.0) {
      taken += rise;
      given += rise * microBack(highest, up, lean, lit, exposure, sun, beauty, reflection, keyRG,
                                surface, normal);
    }
    turn = vec2f(turn.x * ${Math.cos((2 * Math.PI) / SPOKES)} - turn.y * ${Math.sin((2 * Math.PI) / SPOKES)},
                 turn.x * ${Math.sin((2 * Math.PI) / SPOKES)} + turn.y * ${Math.cos((2 * Math.PI) / SPOKES)});
  }
  let level = min(${MOST}, taken * ${2 / SPOKES});
  let glow = smoothstep(0.9, 2.4, max(lit.x, max(lit.y, lit.z)));
  let part = min(vec3f(1.0), lit / max(b.rgb, vec3f(1e-5)));
  let loss = (level * known * (1.0 - glow) * ${MICRO_STRENGTH}) * (1.0 - given / max(taken, 1e-5));
  let kept = vec3f(1.0) - part * loss;

  let under = smoothstep(${UNDER_LEAN[0]}, ${UNDER_LEAN[1]}, max(min(-dot(n, up), lean), lean - ${RELIEF})) * known * (1.0 - glow);
  if(under <= 0.0) { return kept; }
  let wide = min(reach * ${UNDER_RADIUS / MICRO_RADIUS}, 256.0);
  let more = underLight(pixel, p, facing, up, own, own - lit * loss, exposure, wide, last, size,
                        inverse, depth, beauty, reflection, normal, ${WHITEST},
                        min(${SHORT}.0, 2.0 / max(1.0 - clamp(lean, 0.0, 1.0), 1e-3)), ${UNDER_RADIUS},
                        ${2 / SPOKES}, 1.0).rgb;
  // The factor meets the traced delta too: a reflection of the counter must not scale this light.
  let whole = max(max(b.rgb + delta, 0.25 * b.rgb), vec3f(1e-5));
  return kept + more * under / whole;
}

// Of the light that the surface on a tap hides from this one, how much it sends in its place. No more
// than all of it: at an outline this only ever makes the crease lighter, never the surface.
fn microBack(tap:vec2i, up:vec3f, lean:f32, lit:vec3f, exposure:f32, sun:f32,
             beauty:texture_2d<f32>, reflection:texture_2d<f32>, keyRG:texture_2d<f32>,
             surface:texture_2d<f32>, normal:texture_2d<f32>) -> vec3f {
  let b = textureLoad(beauty, tap, 0);
  let r = textureLoad(reflection, tap, 0);
  if(b.a <= 0.5 || r.a < 0.0 || r.a > ${RECEIVER_ROUGHNESS_MAX}) { return vec3f(0.0); }
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  // Without the sun, as on the other side: marble in the sun beside a shaded foot is no darker finish.
  let light = clamp(b.rgb - r.rgb - microKey(tap, b.rgb, sun, keyRG, surface), vec3f(0.0), vec3f(0.9));
  let bright = dot(light, luma);
  let dim = dot(lit, luma);
  // A surface that looks up gets three times the light of one that looks down. What is left of the
  // difference between the two is their finish.
  let turn = (2.0 + dot(microFacing(tap, normal), up)) / (2.0 - lean);
  let pale = smoothstep(${AS_PALE[0]}, ${AS_PALE[1]}, dim * turn / max(bright, 1e-4))
           * microBright(max(bright, dim), exposure);
  return min(vec3f(1.0), min(light / max(lit, vec3f(1e-4)), vec3f(turn)) * (${WHITE} * pale));
}

// What the sun itself puts on a pixel. The bound keeps a broken pixel from Infinity times zero.
fn microKey(pixel:vec2i, light:vec3f, sun:f32, keyRG:texture_2d<f32>,
            surface:texture_2d<f32>) -> vec3f {
  return min(light, vec3f(65504.0)) * vec3f(textureLoad(keyRG, pixel, 0).rg, textureLoad(surface, pixel, 0).r) * sun;
}

fn microBright(light:f32, exposure:f32) -> f32 {
  return smoothstep(${BRIGHT[0]}, ${BRIGHT[1]}, light * exposure);
}

// What the lit surface under an overhang sends up to it. The light of the room knows no counter: to
// it a basin stands in mid-air, and the distance field starts beyond the slab. So the part of its
// view that the counter fills goes from the light the overhang has to the light it would send back.
// No image holds the finish itself: \`gain\` times its light is the most it makes of the counter's, so
// a dark one stays dark. Alpha tells how bright that counter shows.
fn underLight(pixel:vec2i, p:vec3f, n:vec3f, up:vec3f, own:vec3f, kept:vec3f, exposure:f32,
              spread:f32, last:vec2i, size:vec2f, inverse:mat4x4f, depth:texture_depth_2d,
              beauty:texture_2d<f32>, reflection:texture_2d<f32>, normal:texture_2d<f32>,
              finish:f32, gain:f32, radius:f32, seen:f32, glare:f32) -> vec4f {
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let dim = max(dot(own, luma), 1e-4);
  var sent = vec4f(0.0);
  var most = 0.0;
  var found = 0.0;
  var turn = vec2f(1.0, 0.0);
  for(var spoke=0; spoke<${SPOKES}; spoke++) {
    var clear = 0.0;
    var met = false;
    for(var i=0; i<${UNDER_STEPS}; i++) {
      // Every other spoke looks between the taps of its neighbours.
      let share = (f32(i) + 1.0 - 0.5 * f32(spoke % 2)) / ${UNDER_STEPS}.0;
      let away = max(f32(i) + 1.0, spread * share * sqrt(share));
      let tap = pixel + vec2i(floor(turn * away + 0.5));
      if(any(tap < vec2i(0)) || any(tap > last)) { break; }
      let level = underLevel(tap, p, n, up, size, inverse, depth, beauty, reflection, normal, radius);
      if(level <= 0.0) {
        if(!met) { clear = away; }
        continue;
      }
      // A lamp under a shelf lights it already.
      let light = clamp(textureLoad(beauty, tap, 0).rgb - textureLoad(reflection, tap, 0).rgb,
                        vec3f(0.0), vec3f(0.9));
      let bright = dot(light, luma);
      // The few taps that fall on a patch of sun would each draw a spark: they weigh less.
      sent += vec4f(light, 1.0) * (level / (bright + dim));
      most = max(most, min(bright, glare));
      if(met) { continue; }
      met = true;
      // How far off the counter starts, or each spoke that reaches it would draw a band.
      var edge = away;
      var there = level;
      for(var k=0; k<3; k++) {
        let middle = 0.5 * (clear + edge);
        let between = underLevel(pixel + vec2i(floor(turn * middle + 0.5)), p, n, up, size, inverse,
                                 depth, beauty, reflection, normal, radius);
        if(between > 0.0) { edge = middle; there = between; } else { clear = middle; }
      }
      found += there * (1.0 - smoothstep(0.35, 0.9, edge / spread));
    }
    turn = vec2f(turn.x * ${Math.cos((2 * Math.PI) / SPOKES)} - turn.y * ${Math.sin((2 * Math.PI) / SPOKES)},
                 turn.x * ${Math.sin((2 * Math.PI) / SPOKES)} + turn.y * ${Math.cos((2 * Math.PI) / SPOKES)});
  }
  if(found <= 0.0) { return vec4f(0.0); }
  let below = sent.rgb / sent.a;
  // Against the brightest of it: close to a dark bottle the counter is in shade itself.
  let pale = smoothstep(${PALE[0]}, ${PALE[1]}, dim / max(most, 1e-4));
  let lean = clamp(-dot(n, up), -1.0, 1.0);
  let aim = min(below * finish, own * gain);
  // The counter fills (1 + lean) / 2 of its view. Half of the spokes look for it above.
  let view = 0.5 * (1.0 + lean) * min(1.0, found * seen);
  // The GTAO and the distance field took that counter for black. It stands here with its own light, so
  // the rest of the view gets back what they took from it.
  let bright = microBright(dot(below, luma), exposure);
  let light = mix(kept / (1.0 - ${TAKEN} * view * bright), aim, view);
  return vec4f(max(min(light, max(own, below)) - kept, vec3f(0.0)) * pale, bright);
}

// How much the surface on a pixel counts as one that lies under p, in front of n, and looks up.
fn underLevel(tap:vec2i, p:vec3f, n:vec3f, up:vec3f, size:vec2f, inverse:mat4x4f,
              depth:texture_depth_2d, beauty:texture_2d<f32>, reflection:texture_2d<f32>,
              normal:texture_2d<f32>, radius:f32) -> f32 {
  let way = microPoint(tap, textureLoad(depth, tap, 0), size, inverse) - p;
  let far = length(way);
  let deep = -dot(way, up);
  if(far >= radius || deep <= 0.0 || dot(way, n) <= 0.05 * far) { return 0.0; }
  let r = textureLoad(reflection, tap, 0).a;
  if(textureLoad(beauty, tap, 0).a <= 0.5 || r < 0.0 || r > ${RECEIVER_ROUGHNESS_MAX}) { return 0.0; }
  return smoothstep(0.5, 0.9, dot(microFacing(tap, normal), up))
       * smoothstep(0.0, 0.35, 1.0 - far * far / (radius * radius))
       * (1.0 - deep * deep / (radius * radius));
}

fn microFacing(pixel:vec2i, normal:texture_2d<f32>) -> vec3f {
  let n = textureLoad(normal, pixel, 0).rgb * 2.0 - 1.0;
  return n * inverseSqrt(max(dot(n, n), 1e-5));
}

fn microPoint(pixel:vec2i, z:f32, size:vec2f, inverse:mat4x4f) -> vec3f {
  let ndc = (vec2f(pixel) + 0.5) / size * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
  let eye = inverse * vec4f(ndc, z, 1.0);
  return eye.xyz / select(eye.w, 1e-7, abs(eye.w) < 1e-7);
}

// The flat normal of the surface at p, from the side on which it goes on straight.
fn microNormal(pixel:vec2i, p:vec3f, z:f32, last:vec2i, size:vec2f, inverse:mat4x4f,
               depth:texture_depth_2d) -> vec3f {
  let x = microSlope(pixel, vec2i(1, 0), p, z, last, size, inverse, depth);
  let y = microSlope(pixel, vec2i(0, 1), p, z, last, size, inverse, depth);
  let n = cross(y, x);
  return n * inverseSqrt(max(dot(n, n), 1e-20));
}

fn microSlope(pixel:vec2i, way:vec2i, p:vec3f, z:f32, last:vec2i, size:vec2f, inverse:mat4x4f,
              depth:texture_depth_2d) -> vec3f {
  let a = clamp(pixel - way, vec2i(0), last);
  let b = clamp(pixel + way, vec2i(0), last);
  let za = textureLoad(depth, a, 0);
  let zb = textureLoad(depth, b, 0);
  let bendA = abs(2.0 * za - textureLoad(depth, clamp(a - way, vec2i(0), last), 0) - z);
  let bendB = abs(2.0 * zb - textureLoad(depth, clamp(b + way, vec2i(0), last), 0) - z);
  if(bendA < bendB) { return p - microPoint(a, za, size, inverse); }
  return microPoint(b, zb, size, inverse) - p;
}`

/**
 * `microContactWgsl`, and by day the light of a counter on the shaded side of what stands on it.
 *
 * A side turned away from the window lives on what the room sends back, and the counter in front of it
 * is the brightest thing it sees. The light of the room knows none, and the GTAO and the distance
 * field take it for black: a white tumbler is then grey on white marble. `fill` is that of a dim room,
 * towards which such a side faces: at night there is none, and nothing changes.
 */
export const contactLightWgsl = (reversedDepth: boolean) => `
fn contactLight(uv:vec2f, depth:texture_depth_2d, beauty:texture_2d<f32>, reflection:texture_2d<f32>,
                keyRG:texture_2d<f32>, surface:texture_2d<f32>, sun:f32, projection:mat4x4f,
                inverse:mat4x4f, normal:texture_2d<f32>, world:mat4x4f, delta:vec3f,
                exposure:f32, fill:vec3f) -> vec3f {
  let factor = microContact(uv, depth, beauty, reflection, keyRG, surface, sun, projection, inverse,
                            normal, world, delta, exposure);
  if(dot(fill, fill) <= 0.0) { return factor; }
  return factor + shadedSide(uv, depth, beauty, reflection, projection, inverse, normal, world, delta,
                             exposure, fill);
}

// What the counter adds to the factor of a pixel.
fn shadedSide(uv:vec2f, depth:texture_depth_2d, beauty:texture_2d<f32>, reflection:texture_2d<f32>,
              projection:mat4x4f, inverse:mat4x4f, normal:texture_2d<f32>, world:mat4x4f,
              delta:vec3f, exposure:f32, fill:vec3f) -> vec3f {
  let size = vec2f(textureDimensions(depth));
  let last = vec2i(size) - vec2i(1);
  let pixel = clamp(vec2i(uv * size), vec2i(0), last);
  let facing = microFacing(pixel, normal);
  let up = vec3f(world[0].y, world[1].y, world[2].y);
  let lean = -dot(facing, up);
  let into = vec3f(dot(world[0].xyz, fill), dot(world[1].xyz, fill), dot(world[2].xyz, fill));
  let seen = dot(facing, into);
  // What looks up has the fill of the room, and an underside its own light: this is what is between.
  let upright = (1.0 - smoothstep(0.0, ${SIDE_TILT}, -lean)) * (1.0 - smoothstep(${UNDER_LEAN[0]}, ${UNDER_LEAN[1]}, lean));
  if(upright <= 0.0 || seen <= ${SIDE_AWAY[0]}) { return vec3f(0.0); }
  let z = textureLoad(depth, pixel, 0);
  let b = textureLoad(beauty, pixel, 0);
  let r = textureLoad(reflection, pixel, 0);
  if(b.a <= 0.5 || (${reversedDepth ? 'z <= 1e-5' : 'z >= 0.99999'}) || r.a < 0.0
     || r.a > ${RECEIVER_ROUGHNESS_MAX}) {
    return vec3f(0.0);
  }
  let p = microPoint(pixel, z, size, inverse);
  let far = select(-p.z, 1.0, (projection * vec4f(0.0, 0.0, 0.0, 1.0)).w > 0.5);
  let reach = ${MICRO_RADIUS} * 0.5 * size.y * (projection * vec4f(0.0, 1.0, 0.0, 0.0)).y / max(far, 1e-3);
  // The relief of a tile does not turn its wall away from the window.
  let n = microNormal(pixel, p, z, last, size, inverse, depth);
  let turned = max(min(dot(n, into), seen), seen - ${RELIEF} * length(into));
  let own = max(b.rgb - r.rgb, vec3f(0.0));
  let share = smoothstep(${SIDE_AWAY[0]}, ${SIDE_AWAY[1]}, turned) * upright * smoothstep(3.0, 7.0, reach)
            * (1.0 - smoothstep(0.9, 2.4, max(own.x, max(own.y, own.z))));
  if(share <= 0.0) { return vec3f(0.0); }
  // At an outline only the normal of the image tells the plane the pixel lies in.
  let plane = select(facing, n, dot(n, facing) > 0.9);
  let prop = standsAlone(p, plane, up, projection, size, last, inverse, depth);
  if(prop <= 0.0) { return vec3f(0.0); }
  let more = underLight(pixel, p, facing, up, own, own, exposure,
                        min(reach * ${SIDE_RADIUS / MICRO_RADIUS}, 256.0), last, size, inverse, depth,
                        beauty, reflection, normal, ${WHITE}, ${SIDE_SHORT}, ${SIDE_RADIUS},
                        ${(2 * SIDE_SEEN) / SPOKES}, ${GLARE} / max(exposure, 1e-3));
  let whole = max(max(b.rgb + delta, 0.25 * b.rgb), vec3f(1e-5));
  return more.rgb * (more.a * share * prop) / whole;
}

// Whether the face at p is that of a prop: it ends within reach, and the image shows what is behind it.
// A wall, a frame or a board is flat for longer. The light of the room was tuned on those, and a band
// of light on them above a counter is a halo.
fn standsAlone(p:vec3f, n:vec3f, up:vec3f, projection:mat4x4f, size:vec2f, last:vec2i,
               inverse:mat4x4f, depth:texture_depth_2d) -> f32 {
  let across = cross(up, n);
  let side = across * inverseSqrt(max(dot(across, across), 1e-6));
  // A line of taps on the last pixels of a face would fall now on it, now past it: they run 2 cm inside.
  let above = alongFace(p, n, up * 0.02, projection, size, last, inverse, depth).x;
  let below = alongFace(p, n, up * -0.02, projection, size, last, inverse, depth).x;
  let level = up * (0.02 * (above - below));
  let right = alongFace(p, n, level + side * 0.02, projection, size, last, inverse, depth).x;
  let left = alongFace(p, n, level - side * 0.02, projection, size, last, inverse, depth).x;
  let inward = level + side * (0.02 * (right - left));
  var wide = vec2f(0.0);
  var tall = vec2f(0.0);
  for(var i=1; i<=${RUN_STEPS}; i++) {
    let far = ${RUN_STEP} * f32(i);
    wide += alongFace(p, n, inward + side * far, projection, size, last, inverse, depth)
          + alongFace(p, n, inward - side * far, projection, size, last, inverse, depth);
    tall += alongFace(p, n, inward + up * far, projection, size, last, inverse, depth)
          + alongFace(p, n, inward - up * far, projection, size, last, inverse, depth);
  }
  // A tumbler is straight from foot to rim too, but not across: what is round may be taller.
  return smoothstep(${PAST[0]}, ${PAST[1]}, wide.y + tall.y)
       * (1.0 - smoothstep(${RUN[0]}, ${RUN[1]}, max(wide.x, tall.x - ${ROUND} * (1.0 - max(left, right)))));
}

// Whether the image shows, at p + way, the plane of the face, and whether something behind it.
fn alongFace(p:vec3f, n:vec3f, way:vec3f, projection:mat4x4f, size:vec2f, last:vec2i,
             inverse:mat4x4f, depth:texture_depth_2d) -> vec2f {
  let clip = projection * vec4f(p + way, 1.0);
  let tap = clamp(vec2i((clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5) * size), vec2i(0), last);
  let off = dot(microPoint(tap, textureLoad(depth, tap, 0), size, inverse) - p, n);
  let other = smoothstep(0.003, 0.008, abs(off));
  return vec2f(1.0 - other, select(0.0, other, off < 0.0));
}
${microContactWgsl(reversedDepth)}`

/** The factor `contactLightWgsl` gives for the beauty of an Ultra pass with the traced `delta`. */
export function createMicroContact(
  pass: PassNode,
  { sun, reversedDepth, delta }: { sun: boolean; reversedDepth: boolean; delta: Node<'vec3'> },
): Node<'vec3'> {
  const { camera } = pass
  return wgslFn(contactLightWgsl(reversedDepth))({
    uv: screenUV,
    depth: pass.getTextureNode('depth'),
    beauty: pass.getTextureNode('output'),
    reflection: pass.getTextureNode('reflection'),
    keyRG: pass.getTextureNode(sun ? 'keyRG' : 'surface'),
    surface: pass.getTextureNode('surface'),
    sun: sun ? 1 : 0,
    projection: uniform(camera.projectionMatrix),
    inverse: uniform(camera.projectionMatrixInverse),
    normal: pass.getTextureNode('normal'),
    world: uniform(camera.matrixWorld),
    delta,
    exposure: toneMappingExposure,
    fill: daylightUniforms.ultraRoomFill.xyz,
  }) as Node<'vec3'>
}
