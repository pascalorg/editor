import type { LawnNode } from '@pascal-app/core'
import { DoubleSide } from 'three'
import {
  attribute,
  Fn,
  float,
  If,
  mix,
  normalWorldGeometry,
  positionLocal,
  smoothstep,
  texture,
  uniform,
  vec2,
} from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { swardTexture } from './turf-textures'

export function lawnGroundMaterial(node: LawnNode, painted: boolean, feathered = false) {
  const material = new MeshStandardNodeMaterial({
    vertexColors: true,
    roughness: 0.98,
    side: DoubleSide,
    ...(feathered
      ? {
          transparent: true,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -1,
        }
      : {}),
  })
  material.name = 'lawn-sward'
  const detailed = uniform(1)
  const map = swardTexture(material)
  const p = positionLocal.xz
  const phase = (node.seed % 113) / 113
  material.colorNode = Fn(() => {
    const shade = float(1).toVar()
    If(detailed.greaterThan(0), () => {
      const close = texture(map, p.mul(1.28).add(phase)).r
      const crossing = texture(map, vec2(p.y, p.x.negate()).mul(0.72).sub(phase)).r
      const grain = close.mul(1.75).add(crossing.mul(0.55)).add(0.04)
      shade.assign(painted ? mix(1, grain, attribute('lawnCover', 'float')) : grain)
    })
    return shade
  })()
  if (feathered) {
    // Smooth boundary feathering + automatic steep-slope yield so lawns draped across hillsides
    // dissolve naturally into the ground and never cover exposed vertical cliff rock.
    const slopeYield = smoothstep(0.68, 0.84, normalWorldGeometry.y)
    material.opacityNode = attribute('lawnEdgeAlpha', 'float').mul(slopeYield)
  }
  return { material, detailed }
}
