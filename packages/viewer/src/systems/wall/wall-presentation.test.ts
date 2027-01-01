import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  emitter,
  LevelNode,
  MaterialPresetPayloadSchema,
  SiteNode,
  useScene,
  WallNode,
} from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Exercise the public render plugin through the viewer compiler.
import { renderPlugin } from '@pascal-app/nodes/render'
import { clearMaterialCache, flushAfterViewerFrame as flushBuiltViewer } from '@pascal-app/viewer'
import { type Color, type Material, Texture, TextureLoader } from 'three'
import { mountStructure } from '../../components/viewer/__tests__/compiled-walls'
import { syncCompiledFrames } from '../../lib/compiled-frame-sync'
import { flushAfterViewerFrame } from '../../lib/frame-demand'
import { applyMaterialPresetToMaterials } from '../../lib/materials'
import useViewer from '../../store/use-viewer'
import { resolveWallPalette } from './wall-presentation'

type Finish = Material & { color: Color; map: Texture | null; normalMap: Texture | null }

const site = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id, children: ['level_dado'] })
const level = LevelNode.parse({
  id: 'level_dado',
  parentId: building.id,
  children: ['wall_dado'],
})
const dado = (finish: string) => [{ id: 'dado', face: 'a' as const, v0: 0, v1: 1.28, finish }]
/** A plaster wall with a tiled dado, that the cutaway hides. */
const wall = WallNode.parse({
  id: 'wall_dado',
  parentId: level.id,
  start: [0, 0],
  end: [4, 0],
  height: 2.5,
  frontSide: 'exterior',
  backSide: 'interior',
  faceRegions: dado('#2e6b4a'),
})
/** The walls' palettes come from the nodes package, which reads the built viewer and its caches. */
const endFrame = () => {
  flushAfterViewerFrame()
  flushBuiltViewer()
}
let view: Awaited<ReturnType<typeof mountStructure>>
let previous: ReturnType<typeof useViewer.getState>
const drawn = () => view.materials(wall.id) as Finish[]
const palette = () => resolveWallPalette(useScene.document.get(wall.id) as WallNode, finish())
const finish = () => view.compiler.standIns.get(wall.id)!.userData.wallFinish
const hidden = () => view.compiler.standIns.get(wall.id)!.userData.wallHidden

beforeEach(async () => {
  previous = useViewer.getState()
  useViewer.setState({
    wallMode: 'up',
    shading: 'rendered',
    textures: true,
    selection: { ...previous.selection, selectedIds: [] },
    previewSelectedIds: [],
    hoveredId: null,
    hoverHighlightMode: 'default',
    nodesRevealing: [],
  })
  view = await mountStructure([site, building, level, wall], renderPlugin.nodes!)
  view.engine.camera.rotation.set(0, 0, 0)
})
afterEach(async () => {
  await view.close()
  useViewer.setState(previous, true)
})

function expectDado(color: string) {
  const materials = drawn()
  expect(finish().refs).toEqual([color])
  expect(materials).toHaveLength(4)
  for (const material of materials) expect(material).toBeDefined()
  expect(`#${materials[3]!.color.getHexString()}`).toBe(color)
}

test('the regions of a wall wear their finish as soon as the wall is first built', async () => {
  await view.settle()
  expectDado('#2e6b4a')
})

// A capture awaits its pixels, and the frames drawn meanwhile may rebuild a wall.
test.each([true, false])(
  'a wall repainted during a capture is drawn with its new finish (whole: %p)',
  async (wholeWalls) => {
    useViewer.setState({ wallMode: 'cutaway' })
    await view.settle()
    expect(hidden()).toBe(true)
    emitter.emit('thumbnail:before-capture', { wholeWalls })
    expect(hidden()).toBe(!wholeWalls)
    useScene.getState().updateNode(wall.id, { faceRegions: dado('#a03050') })
    await view.settle()
    expect(drawn()).toEqual(wholeWalls ? palette().visible : palette().invisible)
    if (wholeWalls) expectDado('#a03050')
    emitter.emit('thumbnail:after-capture')
    expect(hidden()).toBe(true)
    expect(drawn()).toEqual(palette().invisible)
    useViewer.setState({ wallMode: 'up' })
    syncCompiledFrames()
    expectDado('#a03050')
  },
)

test.each([
  ['selected', 'visible', { wallMode: 'up' }],
  ['hovered while hidden', 'invisible', { wallMode: 'cutaway', hoveredId: wall.id }],
  ['about to be deleted', 'visible', { hoverHighlightMode: 'delete', hoveredId: wall.id }],
] as const)(
  'a %s wall takes a normal map that lands after its colour map, and frees the clone it replaces',
  async (state, base, patch) => {
    useScene.getState().updateNode(wall.id, { faceRegions: [] })
    if (state === 'selected')
      useViewer.setState({ selection: { ...previous.selection, selectedIds: [wall.id] } })
    useViewer.setState(patch)
    await view.settle()
    const source = palette()[base][1] as Finish
    const { map, normalMap } = source
    let land = (_: Texture) => {}
    const late = new Promise<Texture>((resolve) => {
      land = resolve
    })
    const loader = spyOn(TextureLoader.prototype, 'loadAsync').mockImplementation(async (url) =>
      url.includes('normal') ? late : new Texture(),
    )
    const dress = (maps: Record<string, string>) =>
      applyMaterialPresetToMaterials(
        source,
        MaterialPresetPayloadSchema.parse({ maps, mapProperties: {} }),
      )
    const albedoMap = `/${base}-${state.length}-albedo.png`
    try {
      dress({ albedoMap })
      await Bun.sleep(0)
      await view.settle()
      const first = drawn()[1]!
      expect(first).not.toBe(source)
      expect(source.map).not.toBeNull()
      expect(first.map).toBe(source.map)
      expect(first.normalMap ?? null).toBeNull()
      let freed = 0
      first.addEventListener('dispose', () => freed++)

      dress({ albedoMap, normalMap: `/${base}-${state.length}-normal.png` })
      land(new Texture())
      await Bun.sleep(0)
      await view.settle()
      const second = drawn()[1]!
      expect(source.normalMap).not.toBeNull()
      expect(second).not.toBe(first)
      expect(second.normalMap).toBe(source.normalMap)
      endFrame()
      expect(freed).toBe(1)
      let released = 0
      second.addEventListener('dispose', () => released++)
      clearMaterialCache()
      expect(released).toBe(0)
      endFrame()
      expect(released).toBe(1)
    } finally {
      loader.mockRestore()
      source.map = map
      source.normalMap = normalMap
    }
  },
)
