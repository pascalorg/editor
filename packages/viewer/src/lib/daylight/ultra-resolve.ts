/** The highest roughness `reflection.a` holds for an opaque PBR receiver; the rest hold more. */
export const RECEIVER_ROUGHNESS_MAX = 1.05

/**
 * The delta takes a surface's own reflection off before it adds the traced one. Next to brass, a
 * tile would pay with the brass's: it goes dark, then blue, the channel a warm highlight takes the
 * least of. So what a neighbour takes counts as a share of what that neighbour reflects.
 */
export const OWN_SHARE_WGSL = `
fn ownShare(delta:vec3f, neighbour:vec3f, own:vec3f) -> vec3f {
  let share = min(vec3f(1.0), (own + 0.02) / (neighbour + 0.02));
  return max(delta, vec3f(0.0)) + min(delta, vec3f(0.0)) * share;
}`

/**
 * How far two points of a glaze mirror the same place, by how much one leans from the other. The
 * ripples of a tile are a few pixels long: to average across them is to lose them. Satin and matte
 * surfaces count as one, whatever their relief.
 */
export const SAME_LOBE_WGSL = `
fn sameLobe(lean:vec3f, rough:f32) -> f32 {
  let lobe = 0.01 + rough * rough;
  return mix(exp(-dot(lean, lean) / (lobe * lobe)), 1.0, smoothstep(0.2, 0.35, rough));
}`

/** Brings the half-resolution trace to full resolution, along the surfaces it was traced on. */
export const resolveWgsl = (reversedDepth: boolean) => {
  const bgCheck = reversedDepth ? 'z <= 1e-5' : 'z >= 0.99999'
  return `
fn ultraResolve(uv:vec2f, low:texture_2d<f32>, normal:texture_2d<f32>,
                depth:texture_depth_2d, beauty:texture_2d<f32>, reflection:texture_2d<f32>,
                shade:texture_2d<f32>, inverse:mat4x4f) -> vec3f {
  let size = vec2f(textureDimensions(depth));
  let maxPx = vec2i(size) - vec2i(1);
  let pixel = clamp(vec2i(uv * size), vec2i(0), maxPx);
  let z = textureLoad(depth, pixel, 0);
  let b = textureLoad(beauty, pixel, 0);
  let r = textureLoad(reflection, pixel, 0);
  if(b.a <= 0.5 || (${bgCheck}) || r.a < 0.0 || r.a > ${RECEIVER_ROUGHNESS_MAX}) {
    return vec3f(0.0);
  }
  let sampleUV = (vec2f(pixel) + 0.5) / size;
  let eye = inverse * vec4f(sampleUV * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), z, 1.0);
  let viewZ = eye.z / select(eye.w, 1e-7, abs(eye.w) < 1e-7);
  let n = textureLoad(normal, pixel, 0).rgb;
  let dims = vec2f(textureDimensions(low));
  let centre = uv * dims;
  var sum = vec4f(0.0);
  var near = 0.0;
  var open = 0.0;
  for(var y=-1; y<=1; y++) {
    for(var x=-1; x<=1; x++) {
      let p = clamp(floor(centre) + vec2f(f32(x), f32(y)), vec2f(0.0), dims - 1.0);
      let fullPx = clamp(vec2i((p + 0.5) * size / dims), vec2i(0), maxPx);
      let nBeauty = textureLoad(beauty, fullPx, 0);
      let nRefl = textureLoad(reflection, fullPx, 0);
      let nZ = textureLoad(depth, fullPx, 0);
      let nBg = ${reversedDepth ? 'nZ <= 1e-5' : 'nZ >= 0.99999'};
      if(nBeauty.a <= 0.5 || nBg || nRefl.a < 0.0 || nRefl.a > ${RECEIVER_ROUGHNESS_MAX}) {
        continue;
      }
      let sample = textureLoad(low, vec2i(p), 0);
      let offset = p + 0.5 - centre;
      let delta = textureLoad(normal, fullPx, 0).rgb - n;
      let normalWeight = max(0.0, 1.0 - 4.0 * dot(delta, delta));
      let dz = (viewZ - sample.a) / (0.02 + 0.012 * abs(viewZ));
      let w = normalWeight * normalWeight / (1.0 + dot(offset, offset) * 0.72 + dz * dz);
      // Never the nearest alone: normals of 8 bits would draw their steps on a round basin.
      let same = 0.25 + 0.75 * sameLobe(delta * 2.0, r.a);
      sum += vec4f(ownShare(sample.rgb, nRefl.rgb, r.rgb), 1.0) * (w * same);
      near += w;
      open += textureLoad(shade, vec2i(p), 0).a * w;
    }
  }
  if(near <= 1e-4) { return vec3f(0.0); }
  // The shade scales the pixel's own colour: taken off at half resolution, it would cost a dark
  // tile as much as the pale joint beside it. What glows by itself keeps its light.
  let lit = max(b.rgb - r.rgb, vec3f(0.0));
  let glow = smoothstep(0.9, 2.4, max(lit.x, max(lit.y, lit.z)));
  return sum.rgb / max(0.2 * sum.a / near, sum.a) + lit * ((open / near - 1.0) * (1.0 - glow));
}

${OWN_SHARE_WGSL}

${SAME_LOBE_WGSL}`
}
