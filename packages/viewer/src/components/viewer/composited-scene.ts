import { Fn, If, mix, saturation, screenUV, smoothstep, float as tslFloat, vec3 } from 'three/tsl'
import { backdropGradient } from '../../lib/backdrop'
import { daylightUniforms } from '../../lib/daylight/runtime'
import { backdropDirection, windowGainNode } from '../../lib/daylight/window-radiance'
import {
  undergroundAmbianceNode,
  undergroundBackdrop,
  undergroundDissolve,
  undergroundDissolveGrain,
  undergroundEarthNode,
  undergroundFogAmount,
  worldPositionFromDepth,
} from '../../lib/underground-ambiance'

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
  premultiplied = false,
  glow,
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
  /** `sceneRgb` already carries its coverage, and indoors the sky outshines the room (Ultra). */
  premultiplied?: boolean
  /** Bloom to lay over the sky a camera indoors sees. `sceneRgb` holds it everywhere else. */
  glow?: any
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
      if (premultiplied) bg = bg.mul(windowGainNode())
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
        const dark = premultiplied ? backdrop.mul(contentAlpha) : backdrop
        const grain = undergroundDissolveGrain()
        const dive = undergroundDissolve(screenUV, undergroundAmbianceNode(), grain)
        const worldPosition = worldPositionFromDepth(
          scenePassDepth.sample(screenUV).r,
          camProjInv,
          camWorld,
        )
        out.assign(mix(out, dark, undergroundFogAmount(worldPosition).mul(dive)))
      })
      return out
    })(sceneRgb)
  }

  if (!premultiplied) {
    return { composited: mix(bgGradient, sceneComposite, contentAlpha), sceneComposite }
  }
  // Blending over the clear target weighted the colour once already. Only drop what fog, outlines
  // and the SDF trace leave where nothing was drawn: the clearest glazing covers more than 1/256.
  const covered = contentAlpha.mul(256).clamp(0, 1)
  let composited = bgGradient.mul(contentAlpha.oneMinus()).add(sceneComposite.mul(covered))
  if (glow) {
    const uncovered = covered.oneMinus().mul(daylightUniforms.cameraOutside.oneMinus())
    composited = composited.add((graded ? gradeRgb(glow) : glow).mul(uncovered))
  }
  return { composited, sceneComposite }
}
