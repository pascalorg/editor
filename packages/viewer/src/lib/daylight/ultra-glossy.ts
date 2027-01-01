/**
 * How much of a pixel's room reflection a traced hit may hide, in multiples of the hit's own light.
 * What is brighter than that is a lamp's highlight, which the hit surface does not cover, or the
 * hit is a voxel the light cache leaves dark: it holds direct light only, and none inside solids.
 */
const HIT_REACH = 2.5

/** `hit` is the reflected light the cone found, already times Fresnel and coverage. */
export const ULTRA_GLOSSY_WGSL = `
fn tracedReflection(room:vec3f, hit:vec3f, coverage:f32) -> vec3f {
  let luma = vec3f(0.2126, 0.7152, 0.0722);
  let hidden = room * coverage;
  let share = min(1.0, ${HIT_REACH} * dot(hit, luma) / max(dot(hidden, luma), 1e-6));
  return room + hit - hidden * share;
}

// Indoors a glaze takes its whole traced reflection; satin keeps part of the smooth room one.
fn glossyShare(rough:f32, indoors:f32) -> f32 {
  let glaze = indoors * (1.0 - smoothstep(0.35, 0.5, rough));
  return mix(0.78, 1.0, glaze) * (1.0 - smoothstep(0.54, 0.74, rough));
}`
