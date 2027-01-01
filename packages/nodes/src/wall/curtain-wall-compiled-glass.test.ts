import { afterEach, expect, test } from 'bun:test'
import { CurtainWallConfig, sceneRegistry, useScene, WallNode } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import type { Material } from 'three'
import { mountWalls } from '../__tests__/compiled-scene'

const initial = useScene.getState()
afterEach(() => {
  sceneRegistry.clear()
  useScene.setState(initial)
})

test('the panes the compiler draws are façade glazing outdoors only, and nothing else of the wall is', async () => {
  const curtainWall = CurtainWallConfig.parse({ glassColor: '#142232', glassOpacity: 0.66 })
  const wall = (z: number, sides: object) =>
    WallNode.parse({ start: [0, z], end: [6, z], wallType: 'curtain', curtainWall, ...sides })
  const facade = wall(0, { frontSide: 'interior', backSide: 'exterior' })
  const partition = wall(8, { frontSide: 'interior', backSide: 'interior' })
  const walls = [facade, partition]
  useScene.setState({ nodes: Object.fromEntries(walls.map((w) => [w.id, w])), materials: {} })
  const previous = useViewer.getState()
  useViewer.setState({ wallMode: 'up', textures: true, shading: 'rendered' })
  const view = await mountWalls(walls.map(({ id }) => id))
  /** The materials on the pages that draw a wall: its panes, and the rest. */
  const drawn = (id: string) => {
    const { identity, pages } = view.engine.compiler
    const materials = Array.from(identity.nodes.get(id)!, (key) => {
      const { pageId, primitive } = identity.slots.get(key)!
      return [primitive.part.metadata?.paletteIndex, pages.get(pageId)?.mesh.material] as const
    }).filter((entry): entry is [number, Material] => entry[0] !== undefined && !!entry[1])
    return {
      panes: materials.filter(([index]) => index === 1).map(([, material]) => material),
      rest: materials.filter(([index]) => index !== 1).map(([, material]) => material),
    }
  }
  try {
    await view.settle()
    for (const [{ id }, opening] of [
      [facade, true],
      [partition, undefined],
    ] as const) {
      const { panes, rest } = drawn(id)
      expect(panes.length).toBeGreaterThan(0)
      for (const pane of panes) {
        expect(pane.userData).toMatchObject({ isGlass: true })
        expect(pane.userData.isOpeningGlass).toBe(opening)
        expect(pane).toMatchObject({ transparent: true, opacity: 0.66 })
      }
      expect(rest.length).toBeGreaterThan(0)
      for (const material of rest) expect(material.userData.isOpeningGlass).toBeUndefined()
    }
  } finally {
    await view.dispose()
    useViewer.setState(previous, true)
  }
})
