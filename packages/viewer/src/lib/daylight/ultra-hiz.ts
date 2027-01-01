import { FloatType, NearestFilter, RedFormat } from 'three'
import { computeKernel, Fn, globalId, If, texture, textureStore, uniform, wgslFn } from 'three/tsl'
import { type NodeFrame, type PassNode, StorageTexture } from 'three/webgpu'

/**
 * 3-level half-resolution Hi-Z closest-depth pyramid (`1/2`, `1/4`, `1/8`) built via WebGPU compute
 * from the beauty pass depth texture.
 *
 * - Uses `RedFormat` + `FloatType` (`r32float` storage textures) for full depth precision with
 *   0 samplers (`textureLoad` only) and < 1.9 MiB total VRAM at 1600x900.
 * - Tracks `reversedDepth` cleanly (`max` for reversed-Z, `min` for standard-Z) so every mip
 *   stores the conservative closest surface depth in its tile.
 * - Tagged `gpuPassLabel = 'trace'` so WebGPU compute timestamps account for Hi-Z cost honestly.
 */

function makeLevel(source: ReturnType<typeof texture>, level: number, reversedDepth: boolean) {
  const name = `Ultra_HiZ_L${level}`
  const tex = new StorageTexture(1, 1)
  tex.name = name
  tex.format = RedFormat
  tex.type = FloatType
  tex.minFilter = tex.magFilter = NearestFilter
  tex.generateMipmaps = false

  const combine = reversedDepth ? 'max' : 'min'
  const type = level === 0 ? 'texture_depth_2d' : 'texture_2d<f32>'
  const channel = level === 0 ? '' : '.r'
  const reduce = wgslFn(`
fn reduceHiZ(id:vec3u, src:${type}) -> vec4f {
  let edge = vec2i(textureDimensions(src)) - vec2i(1);
  let p = vec2i(id.xy) * 2;
  let d00 = textureLoad(src, p, 0)${channel};
  let d10 = textureLoad(src, min(p + vec2i(1, 0), edge), 0)${channel};
  let d01 = textureLoad(src, min(p + vec2i(0, 1), edge), 0)${channel};
  let d11 = textureLoad(src, min(p + vec2i(1, 1), edge), 0)${channel};
  let closest = ${combine}(${combine}(d00, d10), ${combine}(d01, d11));
  return vec4f(closest, 0.0, 0.0, 1.0);
}`)
  const w = uniform(1, 'uint')
  const h = uniform(1, 'uint')
  const kernel = computeKernel(
    Fn(() => {
      // Guard the store itself, including partial workgroups at the bottom/right.
      If(globalId.x.lessThan(w).and(globalId.y.lessThan(h)), () => {
        textureStore(tex, globalId.xy, reduce({ id: globalId, src: source })).toWriteOnly()
      })
    })(),
    [8, 8, 1],
  ).setName(name)
  Object.assign(kernel, { userData: { gpuPassLabel: 'trace' } })
  return {
    tex,
    kernel,
    node: texture(tex),
    resize(width: number, height: number) {
      w.value = width
      h.value = height
      tex.setSize(width, height, 1)
      kernel.dispatchSize = [Math.ceil(width / 8), Math.ceil(height / 8), 1]
    },
  }
}

export function createHiZPyramid(pass: PassNode, reversedDepth: boolean) {
  const first = makeLevel(texture(pass.getTexture('depth')), 0, reversedDepth)
  const second = makeLevel(first.node, 1, reversedDepth)
  const third = makeLevel(second.node, 2, reversedDepth)
  const levels = [first, second, third]
  const kernels = levels.map(({ kernel }) => kernel)
  const textures = levels.map(({ tex }) => tex)
  let curW = 0
  let curH = 0
  let disposed = false
  const ready = uniform(0)
  let lastFrameId = -1
  const build = (frame: NodeFrame) => {
    if (disposed || !frame.renderer || frame.frameId === lastFrameId) return
    frame.updateBeforeNode(pass)
    const { width, height } = pass.getTexture('depth')
    if (width !== curW || height !== curH) {
      curW = width
      curH = height
      let w = width
      let h = height
      for (const level of levels) {
        w = Math.max(1, Math.ceil(w / 2))
        h = Math.max(1, Math.ceil(h / 2))
        level.resize(w, h)
      }
    }
    // A dispatch boundary is required between a storage write and the next sampled read.
    for (const kernel of kernels) frame.renderer.compute(kernel)
    ready.value = 1
    lastFrameId = frame.frameId
  }

  return {
    ready,
    build,
    hiz0: first.node,
    hiz1: second.node,
    hiz2: third.node,
    kernels,
    textures,
    dispose() {
      if (disposed) return
      disposed = true
      for (const k of kernels) k.dispose()
      for (const t of textures) t.dispose()
      ready.dispose()
    },
  }
}

/** Of a shell the screen shows from outside only, how sure the light of its far side can be. */
const FAR_SIDE = 0.85
/** Tiles a ray may cross. Half as many end two rays in three before they meet the bath or the wall. */
const STEPS = 128

/**
 * Traverse one projected ray segment. NDC depth is affine along the screen line, including
 * perspective cameras. Each iteration descends or exits the current tile. A miss (including
 * exhaustion of the contact budget) has zero confidence.
 *
 * A mirror behind a bath or a basin sees the side the camera does not: the ray goes behind the rim
 * and out through the front. The front is no measure of that side, as it may be in the dark while
 * the window lights the other. The rim is lit from both, so the light comes from there, if it is of
 * the same finish. `p` has to be clear of its own surface by about a pixel.
 */
export function contactReflectionWgsl(reversedDepth: boolean) {
  const farthest = reversedDepth ? 'min' : 'max'
  const behind = reversedDepth ? '<=' : '>='
  const background = reversedDepth ? '0.0' : '1.0'
  return `
fn viewPoint(uv:vec2f, z:f32, inverse:mat4x4f) -> vec3f {
  let p = inverse * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), z, 1.0);
  return p.xyz / select(p.w, 1e-7, abs(p.w) < 1e-7);
}

fn hizContactReflection(p:vec3f, axis:vec3f, projection:mat4x4f, inverse:mat4x4f,
                        depth:texture_depth_2d, hiz0:texture_2d<f32>, hiz1:texture_2d<f32>,
                        hiz2:texture_2d<f32>, hizReady:f32, normal:texture_2d<f32>,
                        beauty:texture_2d<f32>, jitter:f32) -> vec4f {
  let dims = vec2f(textureDimensions(depth));
  // Past its own pixel, and no farther: a basin stands on the marble that mirrors it.
  let texel = 2.0 * abs((projection * vec4f(p, 1.0)).w) / (abs(projection[1].y) * dims.y);
  let skip = min(0.05, texel * (1.0 + jitter));
  let origin = projection * vec4f(p + axis * skip, 1.0);
  if(origin.w <= 0.0 || origin.z < 0.0 || origin.z > origin.w) { return vec4f(0.0); }
  let dir = projection * vec4f(axis, 0.0);
  // Clip against both WebGPU depth planes before the perspective divide.
  var limit = 8.0;
  if(dir.z < 0.0) { limit = min(limit, -origin.z / dir.z); }
  if(dir.z > dir.w) { limit = min(limit, (origin.w - origin.z) / (dir.z - dir.w)); }
  let end = origin + dir * limit;
  if(end.w <= 0.0 || limit <= 0.0) { return vec4f(0.0); }

  let startNdc = origin.xyz / origin.w;
  let delta = end.xyz / end.w - startNdc;
  let start = (startNdc.xy * vec2f(0.5, -0.5) + 0.5) * dims;
  let stride = delta.xy * vec2f(0.5, -0.5) * dims;
  let stationary = abs(stride) < vec2f(1e-7);
  let invStride = 1.0 / select(stride, vec2f(1.0), stationary);
  let maxLevel = select(0, 3, hizReady > 0.5);
  var level = maxLevel;
  var s = 0.0;
  // Where the ray last went out of sight.
  var hidden = false;
  var lip = vec2i(0);
  for(var i=0; i<${STEPS}; i++) {
    // At exact boundaries enter the tile in the direction of travel. Use integer
    // parent addresses: UV * ceil(dims / tileSize) shifts odd rows/columns.
    let entry = start + stride * s;
    let biased = entry + sign(stride) * 0.0005;
    if(any(biased < vec2f(0.0)) || any(biased >= dims)) { break; }
    let pixel = vec2i(biased);
    let tileSize = vec4f(1.0, 2.0, 4.0, 8.0)[level];
    let tile = vec2i(vec2f(pixel) / tileSize);
    let boundary = (vec2f(tile) + select(vec2f(0.0), vec2f(1.0), stride > vec2f(0.0))) * tileSize;
    let exits = select((boundary - start) * invStride, vec2f(1.0), stationary);
    let next = min(1.0, min(exits.x, exits.y));
    let entryZ = startNdc.z + delta.z * s;
    let exitZ = startNdc.z + delta.z * next;
    let rayNdcZ = ${farthest}(entryZ, exitZ);
    var z:f32;
    if(level == 3) { z = textureLoad(hiz2, tile, 0).r; }
    else if(level == 2) { z = textureLoad(hiz1, tile, 0).r; }
    else if(level == 1) { z = textureLoad(hiz0, tile, 0).r; }
    else { z = textureLoad(depth, pixel, 0); }

    if(z != ${background} && rayNdcZ ${behind} z) {
      // The parent interval has not been proven empty. Refine from its entry,
      // never from an arbitrary fraction of a previously skipped interval.
      if(level > 0) { level -= 1; continue; }
      if(!hidden) { hidden = true; lip = pixel; }
      var hitS = s;
      if(abs(delta.z) > 1e-9) { hitS = clamp((z - startNdc.z) / delta.z, s, max(s, next)); }
      let hitUV = (start + stride * hitS) / dims;
      let point = viewPoint(hitUV, startNdc.z + delta.z * hitS, inverse);
      let gap = viewPoint(hitUV, z, inverse).z - point.z;
      let away = length(point - p);
      let thickness = min(0.12, 0.042 + 0.028 * away);
      let facing = dot(textureLoad(normal, pixel, 0).rgb * 2.0 - 1.0, axis);
      // The ripples of a glaze lean a ray into the flat wall they are drawn on: close by, only what
      // plainly faces the ray is another surface.
      let front = facing < mix(-0.15, -0.04, smoothstep(0.02, 0.2, away));
      // Its own surface, a staircase of pixels, hides a ray for one or two of them.
      let run = abs(pixel - lip);
      let through = facing > 0.04 && gap <= 0.5 * thickness && max(run.x, run.y) > 2;
      if(abs(gap) <= thickness && (front || through)) {
        let c = textureLoad(beauty, pixel, 0);
        let edge = min(hitUV, 1.0 - hitUV);
        var confidence = clamp(c.a, 0.0, 1.0) * smoothstep(0.0, 0.085, min(edge.x, edge.y));
        var light = clamp(c.rgb, vec3f(0.0), vec3f(8.0));
        if(through) {
          let rim = clamp(textureLoad(beauty, lip, 0).rgb, vec3f(0.0), vec3f(8.0));
          let like = smoothstep(0.96, 0.99, dot(light, rim) * inverseSqrt(max(1e-12, dot(light, light) * dot(rim, rim))));
          // A patch of sun on the rim stays there: the knee keeps it off the side below.
          light = mix(light, rim / (1.0 + max(rim.x, max(rim.y, rim.z))), like);
          confidence *= mix(0.5, ${FAR_SIDE}, like);
        }
        return vec4f(light, confidence);
      }
    } else { hidden = false; }
    if(next >= 1.0 || next <= s) { break; }
    s = next;
    level = select(min(maxLevel, level + 1), 0, hidden);
  }
  return vec4f(0.0);
}`
}
