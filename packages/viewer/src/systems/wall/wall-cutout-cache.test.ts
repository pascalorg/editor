import { afterEach, beforeEach, expect, mock, onTestFinished, spyOn, test } from 'bun:test'
import {
  BuildingNode,
  emitter,
  LevelNode,
  MaterialPresetPayloadSchema,
  registerLibraryMaterials,
  SceneMaterial,
  SiteNode,
  sceneRegistry,
  unregisterLibraryMaterials,
  useLiveTransforms,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
// biome-ignore lint/style/noRestrictedImports: Exercise the public render plugin through the viewer compiler.
import { renderPlugin } from '@pascal-app/nodes/render'
import {
  BatchedMesh,
  Matrix4,
  MeshBasicMaterial,
  type MeshStandardMaterial,
  Texture,
  TextureLoader,
  Vector3,
} from 'three'
import { mountStructure } from '../../components/viewer/__tests__/compiled-walls'
import { visitGeometry } from '../../engine/compiler/stand-in'
import { syncCompiledFrames } from '../../lib/compiled-frame-sync'
import { applyMaterialPresetToMaterials } from '../../lib/materials'
import { clearGhost, setGhost } from '../../lib/reveal-ghost'
import { clearRiseTextureScale, setRiseTextureScale } from '../../lib/reveal-texture-scale'
import { clearRevealWipe, setRevealWipe } from '../../lib/reveal-wipe'
import { worldBounds } from '../../lib/world-bounds'
import useViewer from '../../store/use-viewer'
import { wallCompilerHooks } from './compiler-hooks'
import { getMaterialsForWall } from './wall-materials'
import {
  getWallHideState,
  resolveWallPalette,
  visibleMaterialsOf,
  WALL_FACING_HYSTERESIS,
  wallFacingNegative,
} from './wall-presentation'
import { subscribeWallRebuilds } from './wall-rebuild-notifications'

const site = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id, children: ['level_cut'] })
const level = LevelNode.parse({
  id: 'level_cut',
  parentId: building.id,
  children: ['wall_cut', 'wall_other'],
})
const node = WallNode.parse({
  id: 'wall_cut',
  parentId: level.id,
  start: [0, 0],
  end: [4, 0],
  frontSide: 'exterior',
  backSide: 'interior',
  children: ['window_cut'],
})
const other = WallNode.parse({
  ...node,
  id: 'wall_other',
  start: [0, 4],
  end: [5, 4],
  children: [],
})
const opening = WindowNode.parse({
  id: 'window_cut',
  parentId: node.id,
  wallId: node.id,
  position: [2, 1.5, 0],
})
let view: Awaited<ReturnType<typeof mountStructure>>
let previous: ReturnType<typeof useViewer.getState>
let now = 1000
const frame = (id = node.id) => view.compiler.standIns.get(id)!
const hidden = (id = node.id) => frame(id).userData.wallHidden
const face = (id = node.id) => view.materials(id)[1]!
const faceSlot = (id = node.id) =>
  view.slots(id).find((s) => s.primitive.part.metadata?.paletteIndex === 1)!
const original = (id = node.id) => faceSlot(id).primitive.material
const LATE_FINISHES = ['mtl_late_slot', 'mtl_late_legacy']
const registerFinish = (id: string, mapProperties: Record<string, unknown>) =>
  registerLibraryMaterials([
    {
      id,
      label: id,
      category: 'colors',
      preset: MaterialPresetPayloadSchema.parse({ maps: {}, mapProperties }),
    },
  ])
function update(patch: Partial<ReturnType<typeof useViewer.getState>> = {}, delta = 200) {
  now += delta
  useViewer.setState(patch)
  syncCompiledFrames()
}
beforeEach(async () => {
  previous = useViewer.getState()
  spyOn(performance, 'now').mockImplementation(() => now)
  useViewer.setState({
    wallMode: 'cutaway',
    shading: 'solid',
    textures: false,
    colorPreset: 'clay',
    sceneTheme: 'studio',
    selection: { ...previous.selection, selectedIds: [] },
    previewSelectedIds: [],
    hoveredId: null,
    hoverHighlightMode: 'default',
    nodesRevealing: [],
  })
  view = await mountStructure([site, building, level, node, opening, other], renderPlugin.nodes!)
  view.engine.camera.rotation.set(0, 0, 0)
  await view.settle()
})
afterEach(async () => {
  mock.restore()
  unregisterLibraryMaterials(LATE_FINISHES)
  useLiveTransforms.getState().clearAll()
  await view.close()
  useViewer.setState(previous, true)
})
test('a wall or its opening in play lifts only its host until the reveal ends, respecting down', () => {
  for (const id of [node.id, opening.id]) {
    expect(hidden()).toBe(true)
    update({ nodesRevealing: [id] })
    expect(hidden()).toBe(false)
    expect(hidden(other.id)).toBe(true)
    expect(useViewer.getState().wallMode).toBe('cutaway')
    update({ nodesRevealing: [] })
    expect(hidden()).toBe(true)
  }
  update({ wallMode: 'down', nodesRevealing: [node.id] })
  expect(hidden()).toBe(true)
})
test('full-height orbit and appearance changes never revisit wall transforms or enumerate the graph', async () => {
  update({ wallMode: 'up' })
  useScene.getState().updateNode(node.id, { name: 'West' })
  const scans = useScene.document.diagnostics.nodeEnumerations
  await view.settle()
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(scans)
  const direction = spyOn(view.engine.camera, 'getWorldDirection')
  const matrices = spyOn(frame(), 'updateWorldMatrix')
  const registry = spyOn(sceneRegistry.byType.wall!, 'values')
  const writes = spyOn(view.compiler, 'setDisplayMaterial')
  for (let i = 0; i < 100; i++) {
    view.engine.camera.rotation.y = i
    update()
  }
  expect(direction).not.toHaveBeenCalled()
  expect(registry).not.toHaveBeenCalled()
  expect(writes).not.toHaveBeenCalled()
  expect(useScene.document.diagnostics.nodeEnumerations).toBe(scans)
  update({ hoveredId: node.id, hoverHighlightMode: 'delete' })
  expect(matrices).not.toHaveBeenCalled()
})
test('only facing flips write stamps and draw materials, coalescing small movements and the first 100 ms', () => {
  const mesh = frame()
  let count = 0
  const property = Object.getOwnPropertyDescriptor(mesh.userData, 'wallHidden')!
  Object.defineProperty(mesh.userData, 'wallHidden', {
    configurable: true,
    get: property.get,
    set: (v) => {
      property.set!(v)
      count++
    },
  })
  const camera = view.engine.camera
  const materials = spyOn(view.compiler, 'setDisplayMaterial')
  const matrices = spyOn(mesh, 'updateWorldMatrix')
  camera.position.x += 0.1
  update({}, 10)
  camera.rotation.y = Math.PI
  update({}, 40)
  expect(hidden()).toBe(true)
  expect(materials).not.toHaveBeenCalled()
  update()
  expect(hidden()).toBe(false)
  expect(count).toBe(1)
  const writes = materials.mock.calls.length
  expect(writes).toBeGreaterThan(0)
  camera.rotation.y += 0.5
  update()
  expect(materials.mock.calls.length).toBe(writes)
  expect(count).toBe(1)
  expect(matrices).not.toHaveBeenCalled()
  const stale = new MeshBasicMaterial()
  view.compiler.setDisplayMaterial(faceSlot().primitive.key, stale)
  stale.dispose()
  expect(face()).not.toBe(original())
  mesh.userData.wallHidden = true
  camera.rotation.y += 0.5
  update()
  expect(hidden()).toBe(false)
  expect(face()).toBe(original())
})
test('one unique wall switches between alternate batches before drawing, with current clip bounds and shadows', () => {
  const slot = faceSlot()
  const page = view.compiler.pages.get(slot.pageId)!
  expect(page.mesh).toBeInstanceOf(BatchedMesh)
  expect(page.alternate?.getVisibleAt(slot.instanceId)).toBe(true)
  expect(view.compiler.previewMeshes.has(slot.primitive.key)).toBe(false)
  view.compiler.preview(slot.primitive.key, new Matrix4().makeTranslation(500, 0, 0))
  expect(page.alternate!.boundingSphere).toEqual(page.mesh.boundingSphere)
  const shadows = spyOn(view.compiler, 'onShadowsChanged')
  const states = []
  for (const wallMode of ['up', 'translucent', 'cutaway'] as const) {
    update({ wallMode })
    states.push([hidden(), page.alternate!.getVisibleAt(slot.instanceId)])
    if (wallMode === 'translucent')
      expect(view.compiler.previewMeshes.get(slot.primitive.key)?.mesh.castShadow).toBe(true)
  }
  expect(states).toEqual([
    [false, false],
    [false, false],
    [true, true],
  ])
  expect(shadows).toHaveBeenCalled()
})
test('replacing and editing a wall updates only the affected paths and publishes the new facing once', async () => {
  const first = frame(other.id)
  const next = WallNode.parse({ ...other, id: 'wall_fresh' })
  useScene.getState().deleteNode(other.id)
  useScene.getState().createNode(next, level.id)
  await view.settle()
  expect(view.compiler.standIns.has(other.id)).toBe(false)
  expect(frame(next.id)).not.toBe(first)
  expect(hidden(next.id)).toBe(true)
  const untouched = original()
  const untouchedWorld = spyOn(frame(), 'updateWorldMatrix')
  const notices: string[] = []
  onTestFinished(subscribeWallRebuilds((id) => notices.push(id)))
  useScene.getState().updateNode(next.id, { start: next.end, end: next.start })
  await view.settle()
  expect(hidden(next.id)).toBe(false)
  expect(frame(next.id).matrixWorld.elements[10]).toBeCloseTo(-1)
  expect(notices).toEqual([next.id])
  expect(original()).toBe(untouched)
  expect(untouchedWorld).not.toHaveBeenCalled()
  useScene.getState().updateNode(next.id, { frontSide: 'interior', backSide: 'exterior' })
  await view.settle()
  expect(hidden(next.id)).toBe(true)
})
for (const ancestor of [site, building, level]) {
  test(`live ${ancestor.type} rotation refreshes each descendant on preview, cancel and commit`, async () => {
    const rev = useScene.document.revision()
    const stored = useScene.getState().nodes
    const rotate = () =>
      useLiveTransforms.getState().set(ancestor.id, { position: [0, 0, 0], rotation: Math.PI })
    const check = (value: boolean) => {
      for (const wall of [node, other]) expect(hidden(wall.id)).toBe(value)
    }
    check(true)
    rotate()
    update()
    check(false)
    expect(useScene.document.revision()).toBe(rev)
    expect(useScene.getState().nodes).toBe(stored)
    useLiveTransforms.getState().clear(ancestor.id)
    update()
    check(true)
    rotate()
    update()
    check(false)
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [ancestor.id]: { ...ancestor, rotation: [0, Math.PI, 0] },
      },
    })
    useLiveTransforms.getState().clear(ancestor.id)
    await view.settle()
    check(false)
  })
}
test('room-wide and hovered paint survive capture, reveal and appearance changes and release to the current palette', async () => {
  const preview = new MeshBasicMaterial()
  const before = original()
  const restores = [node, other].map((w) => view.compiler.previewMaterials(w.id, () => preview)!)
  update({ hoveredId: node.id, hoverHighlightMode: 'paint', nodesRevealing: [other.id] })
  expect(hidden(other.id)).toBe(false)
  for (const wall of [node, other]) expect(face(wall.id)).toBe(preview)
  update({ shading: 'rendered', textures: true })
  await view.settle()
  emitter.emit('thumbnail:before-capture', { wholeWalls: true })
  for (const wall of [node, other]) expect(face(wall.id)).toBe(preview)
  emitter.emit('thumbnail:after-capture')
  for (const restore of restores) restore()
  expect(face(other.id)).toBe(original(other.id))
  expect(hidden(other.id)).toBe(false)
  expect(original()).not.toBe(before)
  update({ nodesRevealing: [], hoveredId: null })
  expect(hidden(other.id)).toBe(true)
  expect(face(other.id)).not.toBe(original(other.id))
  preview.dispose()
})
test('incompatible paint groups retire on a rebuild, and region paint drops selection immediately', async () => {
  update({ wallMode: 'up', selection: { ...previous.selection, selectedIds: [node.id] } })
  expect(face()).not.toBe(original())
  const preview = new MeshBasicMaterial()
  const restore = view.compiler.previewMaterials(node.id, () => preview)!
  useScene.getState().updateNode(node.id, {
    faceRegions: [{ id: 'wainscot', face: 'a', v1: 0.9, finish: 'library:x' }],
  })
  await view.settle()
  expect(face()).not.toBe(preview)
  expect(face()).toBe(original())
  expect(view.materials(node.id)[2]).toBeDefined()
  restore()
  preview.dispose()
})
test('a capture shows the plain curtain glass or its cutaway, never the delete or selection highlight', async () => {
  useScene.getState().updateNode(node.id, { wallType: 'curtain' })
  await view.settle()
  const visible = original()
  expect(visible.opacity).toBe(
    resolveWallPalette(useScene.document.get(node.id)!).visible[1]!.opacity,
  )
  expect(visible.transparent).toBe(true)
  expect(visible.opacity).toBeLessThan(1)
  const cut = face()
  expect(cut).not.toBe(visible)
  for (const highlight of [
    { hoveredId: node.id, hoverHighlightMode: 'delete' },
    { selection: { ...previous.selection, selectedIds: [node.id] } },
  ] as const) {
    update(highlight)
    const highlighted = face()
    expect(highlighted).not.toBe(cut)
    for (const wholeWalls of [true, false]) {
      emitter.emit('thumbnail:before-capture', { wholeWalls })
      expect(face()).toBe(wholeWalls ? visible : cut)
      expect(original()).toBe(visible)
      emitter.emit('thumbnail:after-capture')
      expect(face()).toBe(highlighted)
    }
    update({ hoveredId: null, selection: { ...previous.selection, selectedIds: [] } })
  }
})
test('repeated highlights keep the current draws and the plain visible palette', () => {
  update({ wallMode: 'up' })
  const palette = visibleMaterialsOf.get(frame())
  expect(palette![1]).toBe(original())
  const writes = spyOn(view.compiler, 'setDisplayMaterial')
  const selection = { ...previous.selection, selectedIds: [node.id] }
  update({ hoveredId: node.id })
  expect(writes).not.toHaveBeenCalled()
  update({ selection })
  const selected = face()
  expect(selected).not.toBe(original())
  const count = writes.mock.calls.length
  expect(count).toBeGreaterThan(0)
  update({ selection: { ...selection, selectedIds: [node.id] } })
  expect(writes).toHaveBeenCalledTimes(count)
  expect(face()).toBe(selected)
  update({ hoverHighlightMode: 'delete' })
  expect(face()).not.toBe(selected)
  expect(writes.mock.calls.length).toBeGreaterThan(count)
  expect(visibleMaterialsOf.get(frame())).toBe(palette)
  update({ hoveredId: null, selection: { ...selection, selectedIds: [] }, wallMode: 'cutaway' })
  expect(hidden()).toBe(true)
  expect(face()).not.toBe(original())
  expect(visibleMaterialsOf.get(frame())).toBe(palette)
})

test('all appearance inputs and an authored material update without moving the camera', async () => {
  update({ wallMode: 'up' })
  for (const patch of [
    { shading: 'rendered' },
    { colorPreset: 'white' },
    { sceneTheme: 'dark' },
    { textures: true },
  ] as const) {
    update(patch)
    await view.settle()
    const expected = resolveWallPalette(node).visible
    for (const [index, mat] of view.materials(node.id).entries()) expect(mat).toBe(expected[index])
  }
  useScene.getState().updateNode(node.id, { material: { properties: { color: '#ff0000' } } })
  await view.settle()
  expect(face().color.getHexString()).toBe('ff0000')
})
test('scene palette edits and late library registration replace cached materials immediately', async () => {
  const red = SceneMaterial.parse({
    id: 'mat_edited',
    name: 'red',
    material: { properties: { color: '#ff0000' } },
  })
  const painted = WallNode.parse({
    ...node,
    slots: { a: `scene:${red.id}`, b: 'library:mtl_late_slot' },
  })
  useScene.setState({ nodes: { [node.id]: painted }, materials: { [red.id]: red } })
  useViewer.setState({ wallMode: 'up', textures: true })
  await view.settle()
  const [, before, unresolved] = view.materials(node.id)
  const blue = SceneMaterial.parse({ ...red, material: { properties: { color: '#0000ff' } } })
  useScene.setState({ materials: { [red.id]: blue } })
  await view.settle()
  expect(face() === before).toBe(false)
  registerFinish('mtl_late_slot', { color: '#00ff00' })
  await view.settle()
  expect(view.materials(node.id)[2] === unresolved).toBe(false)
})

test('a late library finish on a legacy painted face replaces the fallback without a camera move', async () => {
  const painted = WallNode.parse({ ...node, materialPreset: 'library:mtl_late_legacy' })
  useScene.setState({ nodes: { [node.id]: painted } })
  useViewer.setState({ wallMode: 'up', textures: true, shading: 'rendered' })
  await view.settle()
  const fallback = face()
  registerFinish('mtl_late_legacy', { color: '#2468ac', roughness: 0.27, metalness: 0.63 })
  await view.settle()
  const resolved = face()
  expect(resolved).not.toBe(fallback)
  expect(resolved.color.getHexString()).toBe('2468ac')
  expect(resolved).toMatchObject({ roughness: 0.27, metalness: 0.63 })
  for (const time of [1.04, 1.2, 2]) {
    update({}, time * 1000)
    expect(face()).toBe(resolved)
  }
})

test.each([
  ['selected', { selectedIds: ['wall_cut'], hoveredId: null }],
  ['about to be deleted', { selectedIds: [], hoveredId: 'wall_cut' }],
] as const)(
  'a wall that is %s picks up late textures with a stationary camera',
  async (_, { selectedIds, hoveredId }) => {
    update({
      wallMode: 'up',
      hoverHighlightMode: 'delete',
      hoveredId,
      selection: { ...previous.selection, selectedIds: [...selectedIds] },
    })
    await view.settle()
    const source = original() as MeshStandardMaterial
    const { map, normalMap } = source
    expect(face()).not.toBe(source)
    spyOn(TextureLoader.prototype, 'loadAsync').mockImplementation(async () => new Texture())
    onTestFinished(() => {
      source.map?.dispose()
      source.normalMap?.dispose()
      Object.defineProperty(source, 'map', { configurable: true, writable: true, value: map })
      source.normalMap = normalMap
    })
    applyMaterialPresetToMaterials(
      source,
      MaterialPresetPayloadSchema.parse({
        maps: { albedoMap: '/late-albedo.png', normalMap: '/late-normal.png' },
        mapProperties: {},
      }),
    )
    await Bun.sleep(0)
    await view.settle()
    const late = source.map
    expect(late).not.toBeNull()
    expect(source.normalMap).not.toBeNull()
    expect(face().map === late).toBe(true)
    expect(face().normalMap === source.normalMap).toBe(true)
    let reads = 0
    Object.defineProperty(source, 'map', {
      configurable: true,
      get: () => {
        reads++
        return late
      },
    })
    for (let i = 0; i < 100; i++) update()
    expect(reads).toBe(0)
  },
)

test('public facing semantics match the compiled stamp through mode round trips', async () => {
  for (const frontSide of ['interior', 'exterior'] as const)
    for (const backSide of ['interior', 'exterior'] as const) {
      useScene.getState().updateNode(node.id, { frontSide, backSide })
      await view.settle()
      for (const wallMode of ['up', 'cutaway', 'down', 'translucent'] as const)
        for (const angle of [0, Math.PI]) {
          view.engine.camera.rotation.y = angle
          update({ wallMode })
          const expected = getWallHideState(
            { ...node, frontSide, backSide },
            frame(),
            wallMode,
            view.engine.camera.getWorldDirection(new Vector3()),
          )
          expect(hidden()).toBe(wallMode !== 'translucent' && expected)
        }
    }
})
test('hysteresis holds both sides near zero and switches beyond the band', () => {
  const e = WALL_FACING_HYSTERESIS
  expect(wallFacingNegative(-e / 2, undefined)).toBe(true)
  expect(wallFacingNegative(0, undefined)).toBe(false)
  for (const dot of [-e / 2, 0, e / 2]) {
    expect(wallFacingNegative(dot, false)).toBe(false)
    expect(wallFacingNegative(dot, true)).toBe(true)
  }
  expect(wallFacingNegative(-2 * e, false)).toBe(true)
  expect(wallFacingNegative(2 * e, true)).toBe(false)
})

test('measuring, fading, wiping and rising a compiled wall leave interaction meshes detached', () => {
  update({ wallMode: 'up' })
  const root = frame()
  const spy = spyOn(root, 'materialize')
  const slot = faceSlot()
  const preview = () => view.compiler.previewMeshes.get(slot.primitive.key)?.mesh
  const original = slot.primitive.material
  let count = 0
  visitGeometry(root, () => {
    count++
  })
  expect(count).toBeGreaterThan(0)
  expect(worldBounds(root).max.x).toBeCloseTo(4)
  for (const opacity of [0.7, 0.25]) {
    setGhost(root, opacity)
    expect(preview()?.material.opacity).toBe(opacity)
    expect(preview()?.castShadow).toBe(opacity > 0.5)
    expect(original.opacity).toBe(1)
  }
  clearGhost(root)
  expect(preview()).toBeUndefined()
  setRevealWipe(root, { axis: 'y', from: 0, to: 3 }, 1)
  expect(preview()?.material.maskNode).toBeDefined()
  expect(preview()?.castShadow).toBe(false)
  clearRevealWipe(root)
  expect(preview()).toBeUndefined()
  const uv = slot.primitive.part.uvs!.slice()
  setRiseTextureScale(root, 0.4, 0)
  expect(preview()?.geometry.getAttribute('uv').array).not.toEqual(uv)
  expect(slot.primitive.part.uvs).toEqual(uv)
  clearRiseTextureScale(root)
  expect(preview()).toBeUndefined()
  expect(spy).not.toHaveBeenCalled()
})

test('whole wall capture uses the mounted curtain resolver and restores the exact prior draw', async () => {
  const glass = new MeshBasicMaterial({ transparent: true, opacity: 0.3 })
  onTestFinished(() => glass.dispose())
  spyOn(wallCompilerHooks('wall')!, 'getWallMaterialsResolver').mockReturnValue(
    (wall, shading, textures, preset, theme, scene, refs, underpinning) =>
      getMaterialsForWall(
        wall,
        shading,
        textures,
        preset,
        theme,
        scene,
        refs,
        { hash: 'custom-curtain', create: () => ({ visible: [glass, glass, glass] }) },
        underpinning,
      ),
  )
  update({ textures: true })
  await view.settle()
  const cut = face()
  expect(hidden()).toBe(true)
  expect(visibleMaterialsOf.get(frame())![1]).toBe(glass)
  for (const wholeWalls of [true, false]) {
    emitter.emit('thumbnail:before-capture', { wholeWalls })
    expect(face()).toBe(wholeWalls ? glass : cut)
    expect(hidden()).toBe(!wholeWalls)
    emitter.emit('thumbnail:after-capture')
    expect(face()).toBe(cut)
    expect(hidden()).toBe(true)
  }
})
