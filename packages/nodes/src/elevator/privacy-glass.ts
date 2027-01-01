import { Color, type Material } from 'three'
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'

const FROST_COLOR = new Color('#f4dfb7')

export function withElevatorGlassTransparency(material: Material, defaultFinish: boolean) {
  // Standard glass has baked Fresnel opacity and a daylight shader selected by roughness.
  // A physical material without transmission keeps these properties uniform-driven.
  const glass =
    material instanceof MeshStandardNodeMaterial
      ? new MeshPhysicalNodeMaterial().copy(material)
      : material.clone()
  if (glass instanceof MeshPhysicalNodeMaterial) {
    glass.opacityNode = null
    if (defaultFinish) glass.roughness = 0.08
  }
  glass.depthWrite = false
  glass.opacity = defaultFinish || material.opacity === 1 ? 0.2 : material.opacity
  glass.transparent = true
  return glass
}

export function createPrivacyUpdater(glass: Material & { color?: Color; roughness?: number }) {
  const { opacity, roughness } = glass
  const clear = glass.color?.clone()
  let previous = 0
  return (amount: number) => {
    const t = Math.min(1, Math.max(0, amount))
    if (previous === t) return
    previous = t
    glass.opacity = opacity + (0.985 - opacity) * t
    // Distance haze is composited from the scene depth after the glass is drawn. Without the pane's
    // own depth, the haze of a city kilometres behind lands on the frost, in the city's outline.
    glass.depthWrite = t > 0.5
    if (roughness !== undefined) glass.roughness = roughness + (0.72 - roughness) * t
    if (clear) glass.color?.lerpColors(clear, FROST_COLOR, t)
  }
}
