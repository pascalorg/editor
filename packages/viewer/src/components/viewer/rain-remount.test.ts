import { expect, spyOn, test } from 'bun:test'
import { BuildingNode, LevelNode, useScene } from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { createElement } from 'react'
import { Vector3 } from 'three'
import { onlyKinds } from '../../lib/__tests__/viewer-kinds'
import { drawRainShelter, isUnderRainRoof } from '../../lib/daylight/rain-shelter'
import { useRain } from '../../lib/daylight/weather-rain'
import useViewer from '../../store/use-viewer'
import { RainWeather } from './rain-particles'

test('a rain that is mounted again reads its roofs anew, and holds none of the last one', async () => {
  const [viewer, scene] = [useViewer.getState(), useScene.getState()]
  const stubs = {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const real = Object.fromEntries(
    Object.keys(stubs).map((key) => [key, Reflect.get(globalThis, key)]),
  )
  Object.assign(globalThis, stubs)
  const quiet = spyOn(console, 'warn').mockImplementation(() => {})
  const nodes = Object.fromEntries(
    [
      BuildingNode.parse({ id: 'building_a', children: ['level_a'] }),
      LevelNode.parse({
        id: 'level_a',
        parentId: 'building_a',
        level: 0,
        children: ['canopy_a'],
      } as never),
      { id: 'canopy_a', type: 'plugin:canopy', parentId: 'level_a' },
    ].map((node) => [node.id, node]),
  )
  const corners = [
    [-6, 3, -5],
    [6, 3, -5],
    [6, 3, 5],
    [-6, 3, 5],
  ] as const
  const restoreKinds = onlyKinds({
    'plugin:canopy': { rainCover: () => [0, 1, 2, 0, 2, 3].map((i) => corners[i]!) },
  })
  useScene.setState({ nodes: nodes as never })
  useViewer.setState({ renderQuality: 'ultra', renderContext: 'viewer', weather: 'overcast' })
  const [indoors, eye] = [new Vector3(0, 1, 0), new Vector3(0, 0, 5)]
  const rain = async () => {
    const mounted = await create(createElement(RainWeather))
    await act(async () => useRain.getState().setLevel(1))
    await act(async () => mounted.advanceFrames(3, 1 / 60))
    return mounted
  }
  try {
    const first = await rain()
    expect(isUnderRainRoof(indoors)).toBe(true)
    await act(async () => first.unmount())

    // Another scene has had the map in between. The document is the very same one as before.
    drawRainShelter(eye, false, [], () => [])
    expect(isUnderRainRoof(indoors)).toBe(false)
    const second = await rain()
    expect(isUnderRainRoof(indoors)).toBe(true)
    await act(async () => second.unmount())
  } finally {
    restoreKinds()
    await act(async () => useRain.getState().setLevel(null))
    useViewer.setState(viewer, true)
    useScene.setState(scene, true)
    drawRainShelter(new Vector3(), false, [], () => [])
    Object.assign(globalThis, real)
    quiet.mockRestore()
  }
}, 20_000)
