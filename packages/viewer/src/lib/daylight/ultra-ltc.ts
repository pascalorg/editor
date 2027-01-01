import type { DataTexture } from 'three'
import { RectAreaLightTexturesLib } from 'three/addons/lights/RectAreaLightTexturesLib.js'
import { texture } from 'three/tsl'
import { spanFar } from './ultra-sdf-kernels'

// The installed declarations expose the static fields only on init()'s return type.
const library = RectAreaLightTexturesLib as typeof RectAreaLightTexturesLib &
  Partial<ReturnType<typeof RectAreaLightTexturesLib.init>>

/**
 * Shared 64x64 RGBA16F Linearly Transformed Cosines (Heitz et al. 2016) LUT pair from
 * `three@0.187.0`'s `RectAreaLightTexturesLib` (64 KiB total, lazily initialized once).
 * Never dispose these shared singleton textures on per-pass teardown.
 */
export function getSharedLtcTextures(): {
  ltc1: DataTexture
  ltc2: DataTexture
  ltc1Node: ReturnType<typeof texture>
  ltc2Node: ReturnType<typeof texture>
} {
  if (!library.LTC_HALF_1 || !library.LTC_HALF_2) library.init()
  const ltc1 = library.LTC_HALF_1!
  const ltc2 = library.LTC_HALF_2!
  return {
    ltc1,
    ltc2,
    ltc1Node: texture(ltc1),
    ltc2Node: texture(ltc2),
  }
}

/**
 * Exact Heitz 2016 LTC rectangular-portal WGSL functions + live exterior sky/clouds PMREM
 * reflection through window openings.
 *
 * Expects caller to supply `skyRefl` (pre-evaluated exterior sky PMREM radiance
 * along the pixel's reflected ray).
 */
export const ULTRA_LTC_PORTAL_WGSL = `
fn ltcUv(N:vec3f, V:vec3f, rough:f32) -> vec2f {
  let dotNV = clamp(dot(N, V), 0.0, 1.0);
  let coords = vec2f(rough, sqrt(max(0.0, 1.0 - dotNV)));
  return coords * (63.0 / 64.0) + (0.5 / 64.0);
}

fn ltcEdgeVectorFormFactor(v1:vec3f, v2:vec3f) -> vec3f {
  let x = clamp(dot(v1, v2), -1.0, 1.0);
  let y = abs(x);
  let a = (y * 0.0145206 + 0.4965155) * y + 0.8543985;
  let b = (y + 4.1616724) * y + 3.4175940;
  let v = a / b;
  let thetaSintheta = select(inverseSqrt(max(1.0 - x * x, 1e-7)) * 0.5 - v, v, x > 0.0);
  return cross(v1, v2) * thetaSintheta;
}

fn ltcClippedSphereFormFactor(f:vec3f) -> f32 {
  let l = length(f);
  return max((l * l + f.z) / (l + 1.0), 0.0);
}

fn ltcEvaluateRect(N:vec3f, V:vec3f, P:vec3f, mInv:mat3x3f,
                   p0:vec3f, p1:vec3f, p2:vec3f, p3:vec3f) -> f32 {
  // Same emitting half-space as LTC_Evaluate. Reject coplanar corners before normalize().
  if(dot(cross(p1 - p0, p3 - p0), P - p0) <= 0.0) { return 0.0; }
  // Build orthonormal tangent basis aligned with V around N (Heitz 2016).
  let vProj = V - N * dot(V, N);
  let vLenSq = dot(vProj, vProj);
  let fallbackT = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(N.y) > 0.95);
  let T1 = select(normalize(cross(fallbackT, N)), vProj * inverseSqrt(max(1e-12, vLenSq)), vLenSq > 1e-12);
  let T2 = -cross(N, T1);
  let basisT = transpose(mat3x3f(T1, T2, N));
  let mat = mInv * basisT;

  let c0 = normalize(mat * (p0 - P));
  let c1 = normalize(mat * (p1 - P));
  let c2 = normalize(mat * (p2 - P));
  let c3 = normalize(mat * (p3 - P));

  var vf = vec3f(0.0);
  vf += ltcEdgeVectorFormFactor(c0, c1);
  vf += ltcEdgeVectorFormFactor(c1, c2);
  vf += ltcEdgeVectorFormFactor(c2, c3);
  vf += ltcEdgeVectorFormFactor(c3, c0);
  return ltcClippedSphereFormFactor(vf);
}

// Evaluates exact LTC specular for up to MAX_PORTALS rectangular windows plus live sky/cloud PMREM
// reflection when the reflected ray passes through the window aperture, occluded by 1 SDF ray.
// windowGain scales the radiance. A portal's own gain is how far it is open, so it stops at 1.
fn evaluatePortalSpecularLtc(p1:vec3f, nw:vec3f, viewDir:vec3f, reflDir:vec3f,
                             rough:f32, f0:f32, skyRefl:vec3f, windowGain:f32,
                             portals:texture_2d<f32>, count:i32,
                             ltc1:texture_2d<f32>, ltc2:texture_2d<f32>, ltcSampler:sampler,
                             cache1:texture_3d<f32>, linear:sampler) -> vec4f {
  let uvLtc = ltcUv(nw, viewDir, clamp(rough, 0.04, 1.0));
  let t1 = textureSampleLevel(ltc1, ltcSampler, uvLtc, 0.0);
  let t2 = textureSampleLevel(ltc2, ltcSampler, uvLtc, 0.0);
  // Column-major mat3 matching Three.js RectAreaLight / Heitz LTC_MAT_1 layout.
  let mInv = mat3x3f(
    vec3f(t1.x, 0.0, t1.y),
    vec3f(0.0, 1.0, 0.0),
    vec3f(t1.z, 0.0, t1.w)
  );
  let fresnelScale = f0 * t2.x + (1.0 - f0) * t2.y;
  if(fresnelScale <= 1e-4) { return vec4f(0.0); }

  var bestRad = vec3f(0.0);
  var bestScore = 0.0;
  var bestWeight = 0.0;
  var bestHit = vec3f(0.0);
  var bestNormal = vec3f(0.0, 1.0, 0.0);

  for(var i=0; i<count; i++) {
    let row0 = textureLoad(portals, vec2i(0, i), 0);
    let row1 = textureLoad(portals, vec2i(1, i), 0);
    let pCenter = row0.xyz;
    let halfW = row0.w;
    let pNormal = row1.xyz;
    let halfH = row1.w;

    let rel = p1 - pCenter;
    let planeDist = dot(rel, pNormal);
    if(planeDist <= 0.0) { continue; }
    let toCenter = pCenter - p1;
    let distCenter = length(toCenter);
    if(distCenter > 26.0 || dot(toCenter, nw) <= -length(vec2f(halfW, halfH))) { continue; }

    let upRef = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(pNormal.y) > 0.95);
    let pRight = normalize(cross(upRef, pNormal));
    let pUp = cross(pNormal, pRight);

    let hw = pRight * halfW;
    let hh = pUp * halfH;
    // CCW quad facing pNormal into the room.
    let q0 = pCenter - hw - hh;
    let q1 = pCenter + hw - hh;
    let q2 = pCenter + hw + hh;
    let q3 = pCenter - hw + hh;

    let specIntegral = min(1.0, ltcEvaluateRect(nw, viewDir, p1, mInv, q0, q1, q2, q3));
    if(specIntegral <= 0.002) { continue; }

    // Check if the pixel's mirror reflection ray traverses this window opening to sample live sky/clouds PMREM.
    var skyHitWeight = 0.0;
    var mrp = pCenter;
    let denom = dot(reflDir, pNormal);
    if(denom < -1e-4) {
      let tPlane = -planeDist / denom;
      let hit = p1 + reflDir * tPlane;
      let local = hit - pCenter;
      let u = dot(local, pRight);
      let v = dot(local, pUp);
      let feather = max(0.04, tPlane * rough * 0.45);
      let inU = 1.0 - smoothstep(halfW - feather * 0.25, halfW + feather, abs(u));
      let inV = 1.0 - smoothstep(halfH - feather * 0.25, halfH + feather, abs(v));
      skyHitWeight = inU * inV * (1.0 - smoothstep(0.18, 0.55, rough));
      mrp = pCenter + pRight * clamp(u, -halfW, halfW) + pUp * clamp(v, -halfH, halfH);
    } else {
      let projPt = p1 + reflDir * max(0.25, distCenter);
      let local = (projPt - pNormal * dot(projPt - pCenter, pNormal)) - pCenter;
      mrp = pCenter + pRight * clamp(dot(local, pRight), -halfW, halfW)
                    + pUp * clamp(dot(local, pUp), -halfH, halfH);
    }

    let row2 = textureLoad(portals, vec2i(2, i), 0);
    // A portal is one aperture. Blend incident radiances before applying its opening and BRDF.
    let open = clamp(row2.w, 0.0, 1.0);
    let portalRad = max(row2.rgb, vec3f(0.0));
    let skyThroughPortal = select(portalRad, skyRefl, all(skyRefl >= vec3f(0.0)));
    let effectiveRad = mix(portalRad, skyThroughPortal, skyHitWeight) * open;
    let rad = effectiveRad * (specIntegral * fresnelScale);
    let score = rad.x + rad.y + rad.z;
    if(score > bestScore) {
      bestScore = score;
      bestRad = rad;
      bestWeight = specIntegral;
      bestHit = mrp;
      bestNormal = pNormal;
    }
  }

  if(bestScore <= 0.002) { return vec4f(0.0); }
  let vis = portalVisibility(p1 + nw * 0.35, bestHit, bestNormal, cache1, linear);
  return vec4f(bestRad * (vis * windowGain), bestWeight * vis);
}

// Cascade 1 makes every wall at least one 0.5 m voxel thick, so the receiver's wall and the wall
// around the window both stand up to 0.2 m proud of what is drawn. Start clear of the first (the
// caller's 0.35 m) and stop 0.45 m short of the window's plane, clear of the second. Fail closed
// outside the cascade, so distant pixels never show an unoccluded window.
fn portalVisibility(start:vec3f, hit:vec3f, normal:vec3f,
                    cache1:texture_3d<f32>, linear:sampler) -> f32 {
  let path = hit - start;
  let limit = max(1e-4, length(path));
  let dir = path / limit;
  let plane = max(1e-4, dot(start - hit, normal));
  let end = limit * (1.0 - min(1.0, 0.45 / plane));
  var vis = 1.0;
  // Beside a floor or a corner the start is still inside their padding. Over the first metre only
  // closing in on a surface counts as occlusion, so compare with the best clearance so far.
  var clearance = -0.1;
  var t = 0.0;
  for(var i=0; i<12; i++) {
    if(t >= end || vis < 0.02) { break; }
    let coord = (start + dir * t) / ${spanFar} + 0.5;
    if(any(abs(coord - 0.5) > vec3f(0.495))) { return 0.0; }
    let d = textureSampleLevel(cache1, linear, coord, 0.0).a;
    clearance = max(clearance, min(0.15, max(d, 0.25 * t - 0.1)));
    vis = min(vis, smoothstep(clearance - 0.13, clearance, d));
    // Shorter than the thinnest wall in the cascade, so no step jumps over one.
    t += max(d * 0.92, 0.4);
  }
  // A ray that skims the window's wall, or runs out of steps, leaves part of its path untested.
  return vis * (1.0 - smoothstep(1.2, 2.4, limit - min(t, end)));
}
`
