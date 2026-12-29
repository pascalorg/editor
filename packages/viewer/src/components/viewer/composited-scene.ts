import {
  Fn,
  If,
  mix,
  saturation,
  screenUV,
  smoothstep,
  float as tslFloat,
  vec3,
  vec4,
} from 'three/tsl'
import type { NodeBuilder } from 'three/webgpu'
import { backdropGradient } from '../../lib/backdrop'
import {
  undergroundAmbianceNode,
  undergroundBackdrop,
  undergroundDissolve,
  undergroundDissolveGrain,
  undergroundEarthNode,
  undergroundFogAmount,
  worldPositionFromDepth,
} from '../../lib/underground-ambiance'

/** The far plane: with reversed depth 1 is the near one, which an orthographic ray cannot start from. */
const farDepth = Fn((builder: NodeBuilder) =>
  tslFloat(builder.renderer.reversedDepthBuffer ? 0 : 1),
)

/** The world direction of the view ray through this fragment. */
function backdropDirection(projectionInverse: any, world: any) {
  const x = screenUV.x.mul(2).sub(1)
  const y = tslFloat(1).sub(screenUV.y).mul(2).sub(1)
  const ray = projectionInverse.mul(vec4(x, y, farDepth(), 1))
  return world.mul(vec4(ray.xyz, 0)).xyz.normalize()
}

export function buildGuardedCompositedScene({
  contentAlpha,
  sceneRgb,
  scenePassDepth,
  camProjInv,
  camWorld,
  atmosphere,
  backdropUniforms,
  graded,
  gradeRgb,
  transparentBackground,
}: {
  contentAlpha: any
  sceneRgb: any
  scenePassDepth: any
  camProjInv: any
  camWorld: any
  atmosphere: { skyRadiance: (dir: any) => any } | null
  backdropUniforms: {
    background: any
    haze: any
    sky: any
    skyDeep: any
  }
  graded: boolean
  gradeRgb: (rgb: any) => any
  transparentBackground: boolean
}) {
  // Backdrop: world-space view ray per pixel → background / horizon haze / sky gradient
  // (shared formula in lib/backdrop.ts). Guarded behind contentAlpha < 0.999 so opaque
  // geometry pixels skip skyRadiance()'s 10-octave cloud fbm and starfield.
  const bgGradient = Fn(([alpha]: [any]) => {
    const result = vec3(0).toVar()
    If(alpha.lessThan(0.999), () => {
      const worldDir = backdropDirection(camProjInv, camWorld)
      let bg = atmosphere
        ? atmosphere.skyRadiance(worldDir)
        : backdropGradient({
            dirY: worldDir.y,
            background: backdropUniforms.background,
            haze: backdropUniforms.haze,
            sky: backdropUniforms.sky,
            skyDeep: backdropUniforms.skyDeep,
          })
      if (graded) {
        bg = gradeRgb(bg)
      }
      if (!transparentBackground) {
        const bgVar = bg.toVar()
        // Under the ground the backdrop follows the earth factor (guarded so above-ground
        // frames skip both undergroundBackdrop and undergroundDissolveGrain).
        If(undergroundEarthNode().greaterThan(0), () => {
          const grain = undergroundDissolveGrain()
          const earthDive = undergroundDissolve(screenUV, undergroundEarthNode(), grain)
          const dark = undergroundBackdrop(worldDir.y)
          const leaving = smoothstep(tslFloat(0), tslFloat(0.5), undergroundEarthNode())
          const day = saturation(bgVar, tslFloat(1).sub(leaving)).mul(
            tslFloat(1).sub(leaving.mul(0.35)),
          )
          bgVar.assign(mix(day, dark, earthDive))
        })
        bg = bgVar
      }
      result.assign(bg)
    })
    return result
  })(contentAlpha)

  let sceneComposite = sceneRgb
  if (!transparentBackground) {
    sceneComposite = Fn(([baseRgb]: [any]) => {
      const out = baseRgb.toVar()
      // Uniform-guarded: above ground (factor == 0) skips depth reconstruction, fog distance,
      // and underground dissolve grain completely.
      If(undergroundAmbianceNode().greaterThan(0), () => {
        const worldDir = backdropDirection(camProjInv, camWorld)
        const backdrop = undergroundBackdrop(worldDir.y)
        const grain = undergroundDissolveGrain()
        const dive = undergroundDissolve(screenUV, undergroundAmbianceNode(), grain)
        const worldPosition = worldPositionFromDepth(
          scenePassDepth.sample(screenUV).r,
          camProjInv,
          camWorld,
        )
        out.assign(mix(out, backdrop, undergroundFogAmount(worldPosition).mul(dive)))
      })
      return out
    })(sceneRgb)
  }

  return { composited: mix(bgGradient, sceneComposite, contentAlpha), sceneComposite }
}
