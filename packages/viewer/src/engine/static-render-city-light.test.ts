import { afterEach, expect, test } from 'bun:test'
import { BoxGeometry, Color, Mesh, Vector3 } from 'three'
import type { Node } from 'three/webgpu'
import { MeshBasicNodeMaterial } from 'three/webgpu'
import { cityLight } from '../lib/daylight/city-facade'
import { setActiveDaylightAtmosphere } from '../lib/daylight/runtime'
import { type Arms, createSettledArms, drawBoth } from './__tests__/retained-arms'
import { bake, REPLAYED, retainedWorld } from './__tests__/retained-world'

const BLOCKS = 5

function skyline() {
  const world = retainedWorld()
  const material = new MeshBasicNodeMaterial()
  const { sky, sun, sunDirection, lamp, haze, hazeRange } = cityLight
  material.colorNode = lamp.rgb
    .mul(sun.rgb)
    .add(sunDirection)
    .add(haze.mul(hazeRange.y.sub(hazeRange.x)))
    .add(sky.rgb)
  for (let i = 0; i < BLOCKS; i++) {
    const block = new Mesh(new BoxGeometry(), material)
    block.position.set(i - 2, 2, -6)
    world.scene.add(bake(block))
  }
  return world
}

let arms: Arms<ReturnType<typeof skyline>>
afterEach(() => {
  arms.retained.controller.dispose()
  setActiveDaylightAtmosphere(null)
})

test('the city follows an easing exposure and horizon with one upload per frame', async () => {
  const source = {
    skyRadiance: (direction: Node) => direction,
    fogRadiance: (direction: Node) => direction,
    sunDirection: new Vector3(0, 1, 0),
    sunColor: new Color(1, 0.5, 0.25),
    sunIntensity: 2,
    skyColor: new Color(0.1, 0.2, 0.3),
    whiteBalance: new Vector3(0.5, 1, 2),
    fogStart: 300,
    fogEnd: 3000,
  }
  setActiveDaylightAtmosphere(source as never)
  arms = await createSettledArms(skyline)
  for (let frame = 1; frame <= 10; frame++) {
    source.whiteBalance.x += 0.03
    source.fogEnd += 25
    source.sunIntensity -= 0.1
    // The two arms read the same bytes in the same frame, so nothing arrives one frame late.
    const drawn = drawBoth(arms, ({ camera }) => camera.position.setX(frame / 10))
    expect(drawn).toEqual({ replayed: REPLAYED + BLOCKS, reasons: {} })
  }
  expect(cityLight.hazeRange.value.toArray()).toEqual([300, 3250])
})
