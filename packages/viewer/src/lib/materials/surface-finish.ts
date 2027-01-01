import type { MeshStandardNodeMaterial } from 'three/webgpu'
import { applyRainFinish, rainFinish } from '../daylight/weather-rain'
import { applyDryFinish, dryFinish } from './anti-tiling'

// Apart from `anti-tiling`, which the engine entry reads: rain brings the rooms and their stores.

/** Rain falls on every opaque surface and pane, so it also gives a finish to those without one. */
export function stochasticFinish(material: MeshStandardNodeMaterial) {
  const finish = dryFinish(material)
  const rain = rainFinish(material)
  if (!rain) return finish
  return finish
    ? { ...finish, rain, key: `${finish.key}|${rain}` }
    : ({ mode: 'off', wet: false, rain, key: rain } as const)
}

/** Build only on a compile-local material. The source retains its maps and finish for export. */
export function applyStochasticFinish(
  local: MeshStandardNodeMaterial,
  finish: NonNullable<ReturnType<typeof stochasticFinish>>,
) {
  applyDryFinish(local, finish)
  if ('rain' in finish) applyRainFinish(local)
}
