import type { SiteWater } from '@pascal-app/core'
import {
  horizonAerialFade,
  paneTintNode,
  type SceneAtmosphereSource,
  windowGainNode,
} from '@pascal-app/viewer'
import { cameraPosition, color, mix, output, positionWorld, vec4 } from 'three/tsl'
import type { MeshLambertNodeMaterial } from 'three/webgpu'

/** A sheet of water in the Solid shading mode: one colour, that joins the sky where it is open. */
export function paintSolidWater(
  material: MeshLambertNodeMaterial,
  water: Pick<SiteWater, 'color'>,
  horizon?: SceneAtmosphereSource['fogRadiance'] | null,
) {
  material.colorNode = color(water.color ?? '#24667d')
  if (!horizon) return
  const ray = positionWorld.sub(cameraPosition)
  material.fog = false
  material.outputNode = vec4(
    mix(
      output.rgb,
      horizon(ray.normalize()).mul(paneTintNode()),
      horizonAerialFade(ray, { from: 460, to: 2650 }),
    ).mul(windowGainNode()),
    output.a,
  )
}
