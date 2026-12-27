import { afterEach, beforeEach, expect, test } from 'bun:test'
import { create } from '@react-three/test-renderer'
import { Color, Vector3 } from 'three'
import { vec3 } from 'three/tsl'
import type { Scene } from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { SceneAtmosphere, type SceneAtmosphereSource } from './scene-atmosphere'
import { SceneEnvironment } from './scene-environment'

let previous: ReturnType<typeof useViewer.getState>
beforeEach(() => {
  previous = useViewer.getState()
})
afterEach(() => useViewer.setState(previous, true))

const atmosphere = (): SceneAtmosphereSource => ({
  skyRadiance: () => vec3(1),
  reflectionRadiance: () => vec3(1),
  fogRadiance: () => vec3(1),
  environmentNode: vec3(1),
  sunDirection: new Vector3(0, 1, 0),
  sunColor: new Color('#ffffff'),
  sunIntensity: 1,
  moonDirection: new Vector3(0, -1, 0),
  moonColor: new Color('#ffffff'),
  moonIntensity: 0,
  skyColor: new Color('#ffffff'),
  groundColor: new Color('#ffffff'),
  hemisphereIntensity: 1,
  ambientIntensity: 1,
  exposure: 1,
  fogStart: 10,
  fogEnd: 100,
})

/** The environment strength with an atmosphere (daylight), then without it, turn after turn. */
async function strengths(startWithAtmosphere: boolean, turns: number) {
  const source = atmosphere()
  const view = (shown: boolean, environment = true) => (
    <>
      {shown && <SceneAtmosphere source={source} />}
      {environment && <SceneEnvironment />}
    </>
  )
  const renderer = await create(view(startWithAtmosphere))
  const scene = renderer.scene.instance as unknown as Scene
  const seen: [boolean, number][] = [[startWithAtmosphere, scene.environmentIntensity]]
  for (let turn = 1; turn < turns; turn++) {
    const shown = seen.length % 2 === 0 ? startWithAtmosphere : !startWithAtmosphere
    await renderer.update(view(shown))
    seen.push([shown, scene.environmentIntensity])
  }
  await renderer.update(view(false, false))
  const left = scene.environmentIntensity
  await renderer.unmount()
  return { seen, left }
}

for (const first of [true, false])
  test(`switching the daylight off and on keeps each look's own sky strength (${first ? 'daylight' : 'plain'} first)`, async () => {
    const { seen, left } = await strengths(first, 7)
    const on = seen.filter(([shown]) => shown).map(([, strength]) => strength)
    const off = seen.filter(([shown]) => !shown).map(([, strength]) => strength)
    expect(new Set(on)).toEqual(new Set([1]))
    expect(new Set(off).size).toBe(1)
    expect(off[0]).toBeLessThan(1)
    // Both gone, the scene is as it was found.
    expect(left).toBe(1)
  })
