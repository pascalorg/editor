import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  createTerrainField,
  encodeTerrainField,
  LevelNode,
  SiteNode,
  TerrainTileNode,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { activeTerrainVersion, useTerrainVersion } from './use-terrain-version'

const savedScene = useScene.getState()
const savedViewer = useViewer.getState()

afterEach(() => {
  useViewer.setState(savedViewer)
  useScene.setState(savedScene)
  clearSceneHistory()
})

/** One site with a house on it; `terrainVersion` left out is the first model. */
function lot(key: string, terrainVersion?: 2): AnyNode[] {
  return [
    SiteNode.parse({ id: `site_${key}`, terrainVersion, children: [`building_${key}`] }),
    BuildingNode.parse({
      id: `building_${key}`,
      parentId: `site_${key}`,
      children: [`level_${key}`],
    }),
    LevelNode.parse({ id: `level_${key}`, parentId: `building_${key}` }),
  ]
}

test('the ground tools on offer follow the selected site, not the first one', async () => {
  const nodes = [...lot('old'), ...lot('new', 2)]
  useScene
    .getState()
    .setScene(Object.fromEntries(nodes.map((node) => [node.id, node])), ['site_old', 'site_new'])

  const dom = new Window()
  const replaced = { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true }
  const before = Object.keys(replaced).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, replaced)
  const root = createRoot(dom.document.createElement('div') as unknown as HTMLElement)
  let version: number | undefined
  const expectVersion = (expected: number) =>
    expect([version, activeTerrainVersion()]).toEqual([expected, expected])
  const Probe = () => {
    version = useTerrainVersion()
    return null
  }
  const select = (path: { levelId?: string | null; buildingId?: string | null }) =>
    act(async () =>
      useViewer.setState((state) => ({
        selection: { ...state.selection, levelId: null, buildingId: null, ...path } as never,
      })),
    )
  try {
    await select({})
    await act(async () => root.render(<Probe />))
    expectVersion(1)
    await select({ levelId: 'level_new', buildingId: 'building_new' })
    expectVersion(2)
    await select({ buildingId: 'building_old' })
    expectVersion(1)
    await select({ buildingId: 'building_new' })
    expectVersion(2)

    // A site without a version is on the second model as soon as it has a tile.
    await select({ levelId: 'level_old' })
    expectVersion(1)
    await act(async () => {
      const tile = TerrainTileNode.parse({
        id: 'terrain-tile_old',
        parentId: 'site_old',
        ix: 0,
        iz: 0,
        heights: encodeTerrainField(createTerrainField({ cols: 65, rows: 65 })).heights,
      })
      useScene.getState().createNode(tile, 'site_old' as never)
    })
    expectVersion(2)
  } finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
