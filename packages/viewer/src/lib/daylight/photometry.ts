import { Color, MathUtils, Vector3 } from 'three'

/** Irradiance that renders at exposure 1 (≈ a clear afternoon exterior). */
const METER_REF = 3.2
/** Image-based lighting gain on the sky environment. */
export const ENV_INTENSITY = 0.88
/** Limit dark-room adaptation and keep headroom above the metered interior midtones. */
const INTERIOR_EV = 1.68
const INTERIOR_BIAS_EV = -0.16
// A horizontal 18% grey card under the 256px disc-free PMREM returned 0.77–0.83
// of the analytic estimate (fair 6°/18°/42°, overcast 18°). Keep one sky scale for
// exposure and white balance, independent of sun angle or viewer location.
const PMREM_DIFFUSE_GAIN = 0.8

/** Cosine-weighted hemisphere probes for the sky irradiance colour. */
const HEMISPHERE = [
  new Vector3(0, 1, 0),
  ...Array.from({ length: 6 }, (_, i) =>
    new Vector3(Math.cos((i * Math.PI) / 3), 0.6, Math.sin((i * Math.PI) / 3)).normalize(),
  ),
  ...Array.from({ length: 6 }, (_, i) =>
    new Vector3(
      Math.cos((i * Math.PI) / 3 + 0.5),
      0.15,
      Math.sin((i * Math.PI) / 3 + 0.5),
    ).normalize(),
  ),
]

/** Integrate once per sky change. A Lambertian 18% grey card returns 0.18 * E / π. */
export function skyIrradiance(radiance: (direction: Vector3) => Color) {
  const skyIrr = new Color(0, 0, 0)
  let weight = 0
  for (const d of HEMISPHERE) {
    skyIrr.add(radiance(d).multiplyScalar(d.y))
    weight += d.y
  }
  return skyIrr.multiplyScalar((Math.PI / weight) * ENV_INTENSITY * PMREM_DIFFUSE_GAIN)
}

export function meterEV(irradiance: number, max = 2.2, bias = 0) {
  return MathUtils.clamp(Math.log2(METER_REF / Math.max(irradiance, 1e-4)) * 0.6 + bias, -0.5, max)
}

export function indoorEV(irradiance: number) {
  return meterEV(irradiance, INTERIOR_EV, INTERIOR_BIAS_EV)
}
