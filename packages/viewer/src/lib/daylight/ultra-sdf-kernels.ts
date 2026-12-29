import { wgslFn } from 'three/tsl'
import { OWN_REFLECTION_WGSL } from './glossy-lobe'
import { CELL_FAR, CELL_NEAR, GRID_FAR, GRID_NEAR } from './ultra-sdf-scene'

export function spanExpr(cell: number, grid: readonly [number, number, number]): string {
  return `vec3f(${grid.map((n) => (n * cell).toFixed(4)).join(', ')})`
}

export const spanNear = spanExpr(CELL_NEAR, GRID_NEAR)
export const spanFar = spanExpr(CELL_FAR, GRID_FAR)
export const span = spanFar

/**
 * Shared lighting helper block parameterized by voxel cell size and cascade span.
 * Offset rays scale proportionally with voxel resolution so Cascade 0 (12.5 cm)
 * produces crisp furniture/vanity penumbras while Cascade 1 (50 cm) stays self-shadow-free.
 */
function lightingBlock(cell: number, spanVec: string): string {
  const startOffset = Math.max(0.08, cell * 0.55).toFixed(4)
  const minStep = Math.max(0.06, cell * 0.34).toFixed(4)
  const softLo = Math.max(0.025, cell * 0.2).toFixed(4)
  const softHi = Math.max(0.07, cell * 0.52).toFixed(4)
  const lampStop = Math.min(0.06, cell * 0.32).toFixed(4)
  const steps = cell < 0.25 ? 12 : 10
  return `
fn visibility(p:vec3f, dir:vec3f, limit:f32, field:texture_3d<f32>, linear:sampler, localRay:bool) -> f32 {
  var t = ${startOffset};
  var vis = 1.0;
  for(var i=0; i<${steps}; i++) {
    if(t >= limit){break;}
    let coord = (p + dir * t) / ${spanVec} + 0.5;
    if(any(abs(coord - 0.5) > vec3f(0.498))){break;}
    let d = textureSampleLevel(field, linear, coord, 0.0).a;
    vis = min(vis, smoothstep(${softLo}, ${softHi} + 0.04 * t, d));
    if(vis < 0.01){return 0.0;}
    t += max(d * 0.91, ${minStep});
  }
  // Finite lights need an unbroken path. A sun ray may leave the cascade.
  return select(vis, 0.0, localRay && t < limit);
}
fn lampLight(p:vec3f, n:vec3f, fog:bool, lamps:texture_2d<f32>, count:i32,
             field:texture_3d<f32>, linear:sampler) -> vec3f {
  var light = vec3f(0.0);
  for(var i=0; i<count; i++) {
    let source = textureLoad(lamps, vec2i(0, i), 0);
    let v = source.xyz - p;
    let r2 = dot(v, v);
    if(r2 >= source.w * source.w){continue;}
    let r = sqrt(max(r2, 0.0001));
    let dir = v / r;
    let cosine = select(max(0.0, dot(n, dir)), 1.0, fog);
    if(cosine <= 0.0){continue;}
    let spot = textureLoad(lamps, vec2i(2, i), 0);
    let cone = smoothstep(spot.w, spot.w + 0.09, -dot(spot.xyz, dir));
    if(cone <= 0.0){continue;}
    let power = textureLoad(lamps, vec2i(1, i), 0);
    let att = 1.0 - smoothstep(0.5, 1.0, r / source.w);
    let vis = visibility(p, dir, max(0.0, r - ${lampStop}), field, linear, true);
    light += power.rgb * (power.w * att * cosine * cone * vis / (0.52 + r2));
  }
  return light;
}
`
}

export function makeBakeBoxesKernel(cell: number, grid: readonly [number, number, number]) {
  const spanVec = spanExpr(cell, grid)
  const initDist = (Math.max(...grid) * cell * 0.5).toFixed(2)
  return wgslFn(`
fn bakeBoxes(id:vec3u, boxes:texture_2d<f32>, count:i32) -> vec4f {
  let p = (vec3f(id) + 0.5) * ${cell} - ${spanVec} * 0.5;
  var result = vec4f(0.0, 0.0, 0.0, ${initDist});
  for(var i=0; i<count; i++) {
    let origin = textureLoad(boxes, vec2i(0, i), 0);
    let extent = textureLoad(boxes, vec2i(1, i), 0);
    let v = p - origin.xyz;
    let local = abs(vec3f(dot(v.xz, vec2f(origin.w, extent.w)), v.y,
                          dot(v.xz, vec2f(-extent.w, origin.w))));
    // At least one layer of solid samples even when a wall runs between voxel centres.
    // Project the voxel onto each box axis so rotated strips have the same coverage.
    let spanXZ = abs(origin.w) + abs(extent.w);
    let conservative = max(extent.xyz, vec3f(spanXZ, 1.0, spanXZ) * ${cell * 0.5});
    if(any(local - conservative >= vec3f(result.a))){continue;}
    let finish = textureLoad(boxes, vec2i(2, i), 0);
    let q = local - select(extent.xyz, conservative, finish.a > 0.5);
    let bound = max(q.x, max(q.y, q.z));
    let d = length(max(q, vec3f(0.0))) + min(bound, 0.0);
    if(d < result.a) {
      result = vec4f(clamp(finish.rgb, vec3f(0.012), vec3f(0.85)), d);
    }
  }
  return result;
}`)
}

// r187 isotropic BRDF_GGX, f90 = 1. Smith visibility already includes 1 / (4 NoV NoL).
export const DIRECT_SUN_GGX_WGSL = `
fn directSunGgx(N:vec3f, V:vec3f, L:vec3f, rough:f32, f0:f32) -> f32 {
  let NoL = clamp(dot(N, L), 0.0, 1.0);
  let NoV = clamp(dot(N, V), 0.0, 1.0);
  let halfDir = V + L;
  let len2 = dot(halfDir, halfDir);
  if(NoL <= 0.0 || len2 <= 1e-16) { return 0.0; }
  let H = halfDir * inverseSqrt(len2);
  let NoH = clamp(dot(N, H), 0.0, 1.0);
  let VoH = clamp(dot(V, H), 0.0, 1.0);
  let r = max(0.045, rough);
  let a2 = (r * r) * (r * r);
  // Equivalent to 1 - NoH² * (1 - a²), keeping a² at the mirror peak.
  let denom = (1.0 - NoH * NoH) + a2 * NoH * NoH;
  let D = a2 / (3.14159265359 * denom * denom);
  let gv = NoL * sqrt(a2 + (1.0 - a2) * NoV * NoV);
  let gl = NoV * sqrt(a2 + (1.0 - a2) * NoL * NoL);
  let visibility = 0.5 / max(1e-6, gv + gl);
  let F = mix(f0, 1.0, exp2((-5.55473 * VoH - 6.98316) * VoH));
  return D * F * visibility * NoL;
}
`

/**
 * Surface radiance injection with:
 * - Astra P1 #3: strict [0, textureDimensions(field) - 1] clamping + one-sided border derivatives.
 * - Confidence-weighted diffuse beauty injection (depth gap + normal alignment + receiver bit)
 *   to eliminate ceiling halos / specular-bleed blobs.
 */
export function makeInjectKernel(
  cell: number,
  grid: readonly [number, number, number],
  reversedDepth: boolean,
  hasKeyShare = false,
) {
  const spanVec = spanExpr(cell, grid)
  const shellLimit = Math.max(0.24, cell * 1.8).toFixed(4)
  const normalOffset = Math.max(0.09, cell * 0.65).toFixed(4)
  const gapLo = Math.max(0.07, cell * 0.42).toFixed(4)
  const gapHi = Math.max(0.22, cell * 1.25).toFixed(4)
  const sunLimit = (Math.max(...grid) * cell * 0.5).toFixed(2)
  const bgCheck = reversedDepth ? 'z <= 1e-5' : 'z >= 0.99999'

  return wgslFn(`
fn inject(id:vec3u, field:texture_3d<f32>, linear:sampler, lamps:texture_2d<f32>, count:i32,
          gain:f32, sun:vec3f, key:vec3f, centre:vec3f, view:mat4x4f, projection:mat4x4f,
          inverse:mat4x4f, world:mat4x4f, depth:texture_depth_2d, beauty:texture_2d<f32>,
          normal:texture_2d<f32>, reflection:texture_2d<f32>, detail:texture_2d<f32>,
          keyRG:texture_2d<f32>) -> vec4f {
  let dims = vec3i(textureDimensions(field));
  let maxCell = dims - vec3i(1);
  let cell = clamp(vec3i(id), vec3i(0), maxCell);
  let sample = textureLoad(field, cell, 0);
  // Keep the solid core dark. Linear filtering must not interpolate a lit back face through it.
  if(sample.a <= 0.0 || sample.a > ${shellLimit}) { return vec4f(0.0, 0.0, 0.0, sample.a); }

  // P1 #3: Clamped central differences inside, exact one-sided derivatives at all 6 borders.
  let xHi = min(cell.x + 1, maxCell.x);
  let xLo = max(cell.x - 1, 0);
  let yHi = min(cell.y + 1, maxCell.y);
  let yLo = max(cell.y - 1, 0);
  let zHi = min(cell.z + 1, maxCell.z);
  let zLo = max(cell.z - 1, 0);
  let gradient = vec3f(
    (textureLoad(field, vec3i(xHi, cell.y, cell.z), 0).a - textureLoad(field, vec3i(xLo, cell.y, cell.z), 0).a) / max(1.0, f32(xHi - xLo)),
    (textureLoad(field, vec3i(cell.x, yHi, cell.z), 0).a - textureLoad(field, vec3i(cell.x, yLo, cell.z), 0).a) / max(1.0, f32(yHi - yLo)),
    (textureLoad(field, vec3i(cell.x, cell.y, zHi), 0).a - textureLoad(field, vec3i(cell.x, cell.y, zLo), 0).a) / max(1.0, f32(zHi - zLo))
  );
  let n = gradient * inverseSqrt(max(1e-6, dot(gradient, gradient)));
  // The field already covers half a voxel. Reserve the other half of the trilinear
  // footprint on this side of the surface, including diagonal walls.
  if(sample.a <= dot(abs(n), vec3f(${cell * 0.5}))) { return vec4f(0.0, 0.0, 0.0, sample.a); }
  let p = (vec3f(cell) + 0.5) * ${cell} - ${spanVec} * 0.5;
  let surface = p - n * sample.a;
  let start = surface + n * ${normalOffset};

  var direct = gain * lampLight(start, n, false, lamps, count, field, linear);
  let nDotSun = dot(n, sun);
  if(nDotSun > 0.0) {
    direct += key * (nDotSun * visibility(start, sun, ${sunLimit}, field, linear, false));
  }
  var light = sample.rgb * (direct * 0.31831 + 0.016 * length(key));

  // Confidence-weighted diffuse beauty injection (eliminates ceiling halo / specular bleed).
  let eye = view * vec4f(surface + centre, 1.0);
  let clip = projection * eye;
  if(clip.w > 1e-5 && all(abs(clip.xy) < vec2f(clip.w))) {
    let ndc = clip.xy / clip.w;
    let uv = ndc * vec2f(0.5, -0.5) + 0.5;
    let dDims = vec2i(textureDimensions(depth));
    let pixel = clamp(vec2i(uv * vec2f(dDims)), vec2i(0), dDims - vec2i(1));
    let z = textureLoad(depth, pixel, 0);
    if(!(${bgCheck})) {
      let hdr = textureLoad(beauty, pixel, 0);
      let spec = textureLoad(reflection, pixel, 0);
      // Reject sky, glass, transparents, unlit and highlights via the MRT receiver sentinel.
      if(hdr.a > 0.5 && spec.a >= 0.0 && spec.a <= 1.05) {
        let sampleNdc = (vec2f(pixel) + 0.5) / vec2f(dDims) * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0);
        let pos = inverse * vec4f(sampleNdc, z, 1.0);
        let screenViewZ = pos.z / select(pos.w, 1e-6, abs(pos.w) < 1e-6);
        let gap = abs(screenViewZ - eye.z);
        let gapConf = 1.0 - smoothstep(${gapLo}, ${gapHi}, gap);
        let edgeConf = 1.0 - smoothstep(0.84, 0.99, max(abs(ndc.x), abs(ndc.y)));
        let packedN = textureLoad(normal, pixel, 0).rgb * 2.0 - 1.0;
        let viewN = packedN * inverseSqrt(max(1e-5, dot(packedN, packedN)));
        let screenN = (world * vec4f(viewN, 0.0)).xyz;
        let normalConf = smoothstep(0.32, 0.78, dot(n, screenN));
        // Exclude mirror/glazed surfaces whose beauty is dominated by direct specular glints
        // (and subtract analytical direct-sun GGX specular from remaining surfaces within MRT 28 B/px).
        let roughConf = smoothstep(0.10, 0.36, spec.a);
        let confidence = gapConf * edgeConf * normalConf * roughConf;
        if(confidence > 0.01) {
          let channels = textureLoad(detail, pixel, 0).rg;
          let toEye = select(-pos.xyz, vec3f(0.0, 0.0, 1.0), projection[3].w > 0.5);
          let V = (world * vec4f(toEye * inverseSqrt(max(1e-12, dot(toEye, toEye))), 0.0)).xyz;
          // The existing RG8 target supplies scalar F0 (luma for tinted metals).
          let sunSpec = key * directSunGgx(screenN, V, sun, spec.a, channels.g);
          // Never subtract a glint from a fully shadowed pixel when the sun share is available.
          let directSpec = ${hasKeyShare ? 'min(sunSpec, hdr.rgb * vec3f(textureLoad(keyRG, pixel, 0).rg, channels.r))' : 'sunSpec'};
          // Inject diffuse-only radiance with soft luminance knee so hot emitters/speculars don't halo ceilings.
          let drawn = max(hdr.rgb - directSpec, vec3f(0.0));
          let diffuseHdr = max(drawn - ownReflection(spec.rgb, drawn, channels.g), vec3f(0.0));
          let lum = dot(diffuseHdr, vec3f(0.2126, 0.7152, 0.0722));
          let softDiffuse = diffuseHdr / (1.0 + lum * 0.22);
          light = mix(light, min(softDiffuse, vec3f(4.5)), confidence * 0.72);
        }
      }
    }
  }
  return vec4f(clamp(light, vec3f(0.0), vec3f(4.5)), sample.a);
}
${DIRECT_SUN_GGX_WGSL}
${OWN_REFLECTION_WGSL}
${lightingBlock(cell, spanVec)}`)
}

// Both half-resolution volumes interpolate over two fine voxels in each axis.
// Subtract the half voxel already covered by the structural field.
function coarseFootprint(cell: number, fnName: string) {
  return `
fn ${fnName}(centre:vec3f, stepUv:vec3f, field:texture_3d<f32>, linear:sampler) -> vec4f {
  var gradient = vec3f(0.0);
  for(var k=0; k<3; k++) {
    var d = vec3f(0.0);
    d[k] = stepUv[k];
    gradient[k] = textureSampleLevel(field, linear, centre + d, 0.0).a
                - textureSampleLevel(field, linear, centre - d, 0.0).a;
  }
  if(dot(gradient, gradient) < 0.01){return vec4f(0.0, 0.0, 0.0, ${cell * 2.6});}
  let n = normalize(gradient);
  return vec4f(n, dot(abs(n), vec3f(${cell * 1.5})));
}`
}

/**
 * Blocker-aware coarse prefilter for wide diffuse cones + bounded second bounce.
 * Rejects deep-solid neighbors and cross-blocker jumps so thin walls/ceilings never bleed light.
 */
export function makePrefilterKernel(cell: number, grid: readonly [number, number, number]) {
  const spanVec = spanExpr(cell, grid)
  const shellMax = (cell * 1.45).toFixed(4)
  const shellNear = (cell * 0.35).toFixed(4)
  const clearance = (cell * 0.25).toFixed(4)
  const jumpLo = (cell * 0.4).toFixed(4)
  const jumpHi = (cell * 1.35).toFixed(4)
  const bounceStart = (cell * 1.45).toFixed(4)
  const hitThresh = (cell * 0.72).toFixed(4)

  return wgslFn(`
fn prefilter(id:vec3u, cache:texture_3d<f32>, linear:sampler, field:texture_3d<f32>) -> vec4f {
  let stepUv = vec3f(${cell}) / ${spanVec};
  let centre = (2.0 * vec3f(id) + 1.0) * stepUv;
  let distance = textureSampleLevel(field, linear, centre, 0.0).a;
  let empty = vec4f(0.0, 0.0, 0.0, distance);
  if(distance < ${cell * 1.5} || distance > ${cell * 4.6}){return empty;}
  let projected = prefilterFootprint(centre, stepUv, field, linear);
  let guard = projected.w;
  if(distance < guard || distance > guard + ${2 * cell}){return empty;}
  // Pull the filter back to the lit shell on the same side, without crossing it.
  let axis = projected.xyz / ${spanVec};
  let uv = centre - axis * (distance - ${cell});
  let base = textureSampleLevel(cache, linear, uv, 0.0);
  if(base.a <= 0.0 || base.a > ${shellMax}){return empty;}

  var spreadSum = vec3f(0.0);
  var weightSum = 0.0;
  for(var k=0; k<3; k++) {
    var d = vec3f(0.0);
    d[k] = stepUv[k] * 1.5;
    let uvF = clamp(uv + d, vec3f(0.002), vec3f(0.998));
    let uvB = clamp(uv - d, vec3f(0.002), vec3f(0.998));
    let front = textureSampleLevel(cache, linear, uvF, 0.0);
    let back = textureSampleLevel(cache, linear, uvB, 0.0);

    // Blocker-aware weights: stay on the same surface shell AND verify midpoint SDF
    // stays open so thin ceilings/walls (e.g. 12 cm slab) never bleed across neighbors.
    let midF = textureSampleLevel(field, linear, 0.5 * (uv + uvF), 0.0).a;
    let midB = textureSampleLevel(field, linear, 0.5 * (uv + uvB), 0.0).a;
    let wF = smoothstep(0.0, ${clearance}, min(front.a, midF))
           * (1.0 - smoothstep(${shellNear}, ${shellMax}, abs(front.a)))
           * (1.0 - smoothstep(${jumpLo}, ${jumpHi}, abs(front.a - base.a)));
    let wB = smoothstep(0.0, ${clearance}, min(back.a, midB))
           * (1.0 - smoothstep(${shellNear}, ${shellMax}, abs(back.a)))
           * (1.0 - smoothstep(${jumpLo}, ${jumpHi}, abs(back.a - base.a)));
    spreadSum += front.rgb * wF + back.rgb * wB;
    weightSum += wF + wB;
  }

  let avgNeighbor = select(base.rgb, spreadSum / max(weightSum, 1e-4), weightSum > 0.01);
  let blendRatio = clamp(weightSum / 6.0, 0.0, 1.0) * 0.36;
  var light = mix(base.rgb, avgNeighbor, blendRatio);

  // Bounded non-recursive second bounce along surface normal (stops at first blocker, <= 32%).
  {
    let rho = textureSampleLevel(field, linear, uv, 0.0).rgb;
    var t = clamp(${bounceStart} - base.a, ${cell * 0.5}, ${cell});
    for(var i=0; i<5; i++) {
      let q = uv + axis * t;
      if(any(abs(q - 0.5) > vec3f(0.49))){break;}
      let tap = textureSampleLevel(cache, linear, q, 0.0);
      if(tap.a <= 0.0){break;}
      if(tap.a < ${hitThresh}) {
        light += rho * min(tap.rgb, vec3f(2.0)) * (0.32 / (1.0 + 0.22 * t * t));
        break;
      }
      t += max(tap.a * 0.92, ${cell * 0.35});
    }
  }
  return vec4f(clamp(light, vec3f(0.0), vec3f(4.5)), distance);
}
${coarseFootprint(cell, 'prefilterFootprint')}`)
}

export function makeAirLightKernel(cell: number, grid: readonly [number, number, number]) {
  const spanVec = spanExpr(cell, grid)
  const airStep = (2 * cell).toFixed(4)
  const sunLimit = (Math.max(...grid) * cell * 0.5).toFixed(2)
  return wgslFn(`
fn airLight(id:vec3u, field:texture_3d<f32>, linear:sampler, lamps:texture_2d<f32>,
            count:i32, gain:f32, sun:vec3f) -> vec4f {
  let p = (vec3f(id) + 0.5) * ${airStep} - ${spanVec} * 0.5;
  let uv = clamp(p / ${spanVec} + 0.5, vec3f(0.002), vec3f(0.998));
  let distance = textureSampleLevel(field, linear, uv, 0.0).a;
  let air = smoothstep(-0.02, 0.24, distance);
  if(air <= 0.0){return vec4f(0.0);}
  var local = vec3f(0.0);
  if(count > 0 && distance >= ${cell * 1.5}){
    var guard = ${cell * 2.6};
    if(distance < guard){
      guard = airFootprint(uv, vec3f(${cell}) / ${spanVec}, field, linear).w;
    }
    if(distance >= guard){
      local = lampLight(p, vec3f(0.0), true, lamps, count, field, linear);
    }
  }
  return vec4f(min(local * gain, vec3f(8.0)), visibility(p, sun, ${sunLimit}, field, linear, false)) * air;
}
${coarseFootprint(cell, 'airFootprint')}
${lightingBlock(cell, spanVec)}`)
}
