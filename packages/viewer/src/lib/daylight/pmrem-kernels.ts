import { DataTexture, FloatType, RGBAFormat, Vector3 } from 'three'

export const FACE_SIZE = 256
// Match r187 PMREMGenerator's roughness levels and filtered-importance sampling.
export const LAST_MIP = Math.log2(FACE_SIZE) - 3
export const GGX_SAMPLES = 256
export const ROUGH_LEVELS = 3
export const INTEGRATION_SIZE = 16

// For V=N the GGX importance samples depend only on mip roughness. Store the
// tangent-space direction and source LOD once instead of recomputing them per pixel.
export function reflectionKernel() {
  const values = new Float32Array((LAST_MIP - ROUGH_LEVELS) * GGX_SAMPLES * 4)
  for (let mip = 1; mip <= LAST_MIP - ROUGH_LEVELS; mip++) {
    const roughness = 1 - Math.sqrt(1 - mip / LAST_MIP)
    const alpha2 = roughness ** 4
    for (let i = 0; i < GGX_SAMPLES; i++) {
      const u = i / GGX_SAMPLES
      let angle = 0
      for (let bits = i, weight = Math.PI; bits; bits >>= 1, weight *= 0.5) {
        if (bits & 1) angle += weight
      }
      const invQ = 1 / (1 - u + alpha2 * u)
      const z = Math.max(0, (1 - u - alpha2 * u) * invQ)
      const radius = Math.sqrt(Math.max(0, 1 - z * z))
      const lod =
        Math.log2(FACE_SIZE * alpha2 * invQ) + 0.5 * Math.log2(6 / (GGX_SAMPLES * alpha2)) + 0.5
      values.set(
        [radius * Math.cos(angle), radius * Math.sin(angle), z, Math.max(lod, 0)],
        ((mip - 1) * GGX_SAMPLES + i) * 4,
      )
    }
  }
  const table = new DataTexture(values, GGX_SAMPLES, LAST_MIP - ROUGH_LEVELS, RGBAFormat, FloatType)
  table.needsUpdate = true
  return table
}

// Opposite texels have the same solid angle. Store one hemisphere of the
// native 16×16 cubemap quadrature, and choose the facing texel in the shader.
export function integrationKernel() {
  const values = new Float32Array(3 * INTEGRATION_SIZE ** 2 * 4)
  const ray = new Vector3()
  let offset = 0
  for (let face = 0; face < 3; face++) {
    for (let y = 0; y < INTEGRATION_SIZE; y++) {
      for (let x = 0; x < INTEGRATION_SIZE; x++) {
        const u = (2 * (x + 0.5)) / INTEGRATION_SIZE - 1
        const v = (2 * (y + 0.5)) / INTEGRATION_SIZE - 1
        if (face === 0) ray.set(1, u, v)
        else if (face === 1) ray.set(u, 1, v)
        else ray.set(u, v, 1)
        const weight = ray.length() ** -3
        ray.normalize().toArray(values, offset)
        values[offset + 3] = weight
        offset += 4
      }
    }
  }
  const table = new DataTexture(values, 3 * INTEGRATION_SIZE ** 2, 1, RGBAFormat, FloatType)
  table.needsUpdate = true
  return table
}
