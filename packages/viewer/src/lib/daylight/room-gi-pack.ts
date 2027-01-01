import {
  Fn,
  If,
  instanceIndex,
  int,
  ivec2,
  ivec3,
  Loop,
  storageTexture3D,
  texture,
  textureStore,
  uniform,
  vec3,
  vec4,
} from 'three/tsl'
import { HalfFloatType, Storage3DTexture, type Texture } from 'three/webgpu'

export const NX = 4
export const NY = 3
export const NZ = 4
export const PROBES = NX * NY * NZ
// LightProbeGrid stores seven RGBA sub-volumes with one padding slice on either side.
export const DEPTH = 7 * (NZ + 2)

// r187 projects each SH coefficient into 24 columns (six faces × four row
// blocks). One invocation per probe packs all seven bands and both Z borders.
export function roomCoefficientPack(projected: Texture, count: number) {
  const sums = texture(projected)
  const start = uniform(0, 'int')
  const atlas = new Storage3DTexture(NX, NY, DEPTH)
  atlas.type = HalfFloatType
  const output = storageTexture3D(atlas)
  const dispatch = Fn(() => {
    const probe = start.add(int(instanceIndex)).toVar()
    const coefficients = Array.from({ length: 9 }, () => vec3(0).toVar())
    Loop(24, ({ i }) => {
      for (const [k, sum] of coefficients.entries()) {
        sum.addAssign(sums.load(ivec2(i.add(24 * k), probe)).rgb)
      }
    })
    const bands = [
      vec4(coefficients[0]!, coefficients[1]!.x),
      vec4(coefficients[1]!.yz, coefficients[2]!.xy),
      vec4(coefficients[2]!.z, coefficients[3]!),
      vec4(coefficients[4]!, coefficients[5]!.x),
      vec4(coefficients[5]!.yz, coefficients[6]!.xy),
      vec4(coefficients[6]!.z, coefficients[7]!),
      vec4(coefficients[8]!, 0),
    ]
    const x = probe.mod(NX),
      y = probe.div(NX * NZ),
      z = probe.div(NX).mod(NZ)
    for (const [band, rgba] of bands.entries()) {
      const slice = z.add(1 + band * (NZ + 2))
      textureStore(output, ivec3(x, y, slice), rgba)
      If(z.equal(0), () => {
        textureStore(output, ivec3(x, y, slice.sub(1)), rgba)
      })
      If(z.equal(NZ - 1), () => {
        textureStore(output, ivec3(x, y, slice.add(1)), rgba)
      })
    }
  })().compute(count)
  return { sums, start, atlas, dispatch }
}
