import { afterEach, expect, test } from 'bun:test'
import { DoorNode, LevelNode, useInteractive, useScene, WallNode } from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Exercise the public render plugin through the viewer compiler.
import { renderPlugin } from '@pascal-app/nodes/render'
import { PerspectiveCamera, Scene } from 'three'
import { mountStructure } from '../../components/viewer/__tests__/compiled-walls'
import useViewer from '../../store/use-viewer'
import { RainSurfaces } from './rain-surfaces'
import { setRainProgram } from './weather-rain'

const level = LevelNode.parse({ id: 'level_rain', children: ['wall_rain'] })
const wall = WallNode.parse({
  id: 'wall_rain',
  parentId: level.id,
  start: [0, 0],
  end: [4, 0],
  children: ['door_rain'],
})
const door = DoorNode.parse({
  id: 'door_rain',
  parentId: wall.id,
  wallId: wall.id,
  position: [2, 1.05, 0],
})

const interactive = useInteractive.getState()
afterEach(() => {
  useInteractive.setState(interactive, true)
  setRainProgram(false)
})

test('the rain looks again once a door has landed, which publishes no geometry revision', async () => {
  const view = await mountStructure([level, wall, door], renderPlugin.nodes!)
  let looks = 0
  const prewarm = {
    ready: Promise.resolve(),
    done: Promise.resolve(),
    stats: {},
    take: () => [],
    look: () => void looks++,
    release() {},
  }
  try {
    await view.settle()
    const rain = new RainSurfaces(
      new Scene(),
      {},
      () => {},
      () => prewarm as never,
    )
    const frames = (count: number) => {
      for (let i = 0; i < count; i++) rain.step('rain', new PerspectiveCamera(), null)
    }
    frames(200)
    looks = 0
    frames(200)
    expect(looks).toBe(0)

    const { geometryRevision } = useViewer.getState()
    const parts = view.slots(door.id).map(({ primitive }) => primitive.matrix.elements.join())
    useInteractive.getState().setDoorOpenState(door.id, { swingAngle: Math.PI / 2 })
    useScene.getState().markDirty(door.id)
    await view.settle()
    const landed = view.slots(door.id).map(({ primitive }) => primitive.matrix.elements.join())
    expect(landed).not.toEqual(parts)
    expect(useViewer.getState().geometryRevision).toBe(geometryRevision)
    frames(200)
    // A bounded number of times: nothing new is left to find.
    expect(looks).toBe(5)
    rain.dispose()
  } finally {
    await view.close()
  }
})
