import { expect, test } from 'bun:test'
import {
  CurtainWallConfig,
  calculateLevelMiters,
  MaterialPresetPayloadSchema,
  registerLibraryMaterials,
  SceneMaterial,
  sceneRegistry,
  unregisterLibraryMaterials,
  useScene,
  WallNode,
} from '@pascal-app/core'
import {
  generateExtrudedWall,
  getWallFinishData,
  hasMaterialsForGroups,
  resolveMaterialRef,
  WallCutoutCache,
  type WallCutoutViewerState,
  type WallMaterialsResolver,
} from '@pascal-app/viewer'
import { Mesh, PerspectiveCamera, Raycaster, Texture, Vector3 } from 'three'
import type { MeshStandardNodeMaterial } from 'three/webgpu'
import { createStore } from 'zustand/vanilla'
import { getCurtainAwareWallMaterials } from './curtain-wall-materials'

test('painted frames keep shared texture updates and do not dispose the paint material on edits', () => {
  const ref = 'library:preset-metal'
  const shared = resolveMaterialRef(ref, undefined, 'rendered') as MeshStandardNodeMaterial
  const wall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    wallType: 'curtain',
    slots: { 'curtain-frame': ref },
  })
  const first = getCurtainAwareWallMaterials(wall)
  expect(first.visible[0]).toBe(shared)
  const previousMap = shared.map
  const texture = new Texture()
  let disposed = false
  const onDispose = () => {
    disposed = true
  }
  shared.addEventListener('dispose', onDispose)
  try {
    shared.map = texture
    expect((first.visible[0] as MeshStandardNodeMaterial).map).toBe(texture)
    const next = getCurtainAwareWallMaterials({
      ...wall,
      curtainWall: CurtainWallConfig.parse({ glassOpacity: 0.6 }),
    })
    expect(next.visible[0]).toBe(shared)
    expect(disposed).toBe(false)
    expect(next.visible[1]!.opacity).toBe(0.6)
  } finally {
    shared.map = previousMap
    shared.removeEventListener('dispose', onDispose)
    texture.dispose()
  }
})

test('scene material edits update the frame while preserving glass and solid panel settings', () => {
  const material = SceneMaterial.parse({
    id: 'smat_curtainframe',
    name: 'Frame finish',
    material: { preset: 'metal' },
  })
  const wall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    wallType: 'curtain',
    slots: { 'curtain-frame': `scene:${material.id}` },
  })
  const first = getCurtainAwareWallMaterials(wall, 'rendered', true, 'clay', undefined, {
    [material.id]: material,
  })
  const edited = SceneMaterial.parse({
    ...material,
    material: {
      preset: 'custom',
      properties: { color: '#ff0000', roughness: 0.2, metalness: 0.9 },
    },
  })
  const next = getCurtainAwareWallMaterials(wall, 'rendered', true, 'clay', undefined, {
    [material.id]: edited,
  })
  expect(next.visible[0]).not.toBe(first.visible[0])
  expect((next.visible[0] as MeshStandardNodeMaterial).color.getHexString()).toBe('ff0000')
  expect((next.visible[0] as MeshStandardNodeMaterial).roughness).toBe(0.2)
  expect(next.visible[1]!.opacity).toBe(0.3)
})

test('late library frame paint replaces the fallback without turning curtain glass opaque', () => {
  const id = 'mtl_curtain_continuity'
  const ref = `library:${id}`
  const wall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    wallType: 'curtain',
    slots: { 'curtain-frame': ref },
    curtainWall: { glassOpacity: 0.42, glassRoughness: 0.19 },
  })
  const first = getCurtainAwareWallMaterials(wall)
  try {
    registerLibraryMaterials([
      {
        id,
        label: 'Late frame paint',
        category: 'colors',
        preset: MaterialPresetPayloadSchema.parse({
          maps: {},
          mapProperties: { color: '#2468ac', metalness: 0.8, roughness: 0.23 },
        }),
      },
    ])
    const next = getCurtainAwareWallMaterials(wall)
    const frame = next.visible[0] as MeshStandardNodeMaterial
    const glass = next.visible[1] as MeshStandardNodeMaterial
    expect(frame).not.toBe(first.visible[0])
    expect(frame).toBe(resolveMaterialRef(ref, undefined, 'rendered'))
    expect(frame.color.getHexString()).toBe('2468ac')
    expect(frame.metalness).toBe(0.8)
    expect(frame.roughness).toBe(0.23)
    expect(glass.transparent).toBe(true)
    expect(glass.opacity).toBe(0.42)
    expect(glass.depthWrite).toBe(false)
    expect(glass.roughness).toBe(0.19)
  } finally {
    unregisterLibraryMaterials([id])
  }
})

test('exterior curtain glass is flagged as opening glazing while interior glass partitions stay interior', () => {
  const exteriorWall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    wallType: 'curtain',
    frontSide: 'interior',
    backSide: 'exterior',
  })
  const interiorWall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    wallType: 'curtain',
    frontSide: 'interior',
    backSide: 'interior',
  })
  const extGlass = getCurtainAwareWallMaterials(exteriorWall).visible[1] as MeshStandardNodeMaterial
  const intGlass = getCurtainAwareWallMaterials(interiorWall).visible[1] as MeshStandardNodeMaterial
  expect(extGlass.userData.isGlass).toBe(true)
  expect(extGlass.userData.isOpeningGlass).toBe(true)
  expect(intGlass.userData.isGlass).toBe(true)
  expect(intGlass.userData.isOpeningGlass).toBeUndefined()
})

test('getCurtainAwareWallMaterials forwards underpinning through WallCutoutCache so rim and stem stay opaque when hidden', () => {
  const previousNodes = useScene.getState().nodes
  sceneRegistry.clear()
  const wall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    height: 2.5,
    thickness: 0.2,
    frontSide: 'exterior',
    backSide: 'interior',
    underpinning: { rim: 0.3, stem: 0.6 },
  })
  const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
  const mesh = new Mesh(geometry)
  mesh.updateMatrixWorld(true)
  sceneRegistry.nodes.set(wall.id, mesh)
  sceneRegistry.byType.wall!.add(wall.id)
  useScene.setState({ nodes: { ...previousNodes, [wall.id]: wall } })
  const viewerStore = createStore<WallCutoutViewerState>(() => ({
    wallMode: 'cutaway',
    shading: 'rendered',
    textures: true,
    colorPreset: 'clay',
    sceneTheme: 'studio',
    selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [] },
    previewSelectedIds: [],
    hoveredId: null,
    hoverHighlightMode: 'default',
  }))
  const cache = new WallCutoutCache(viewerStore, getCurtainAwareWallMaterials)
  const camera = new PerspectiveCamera()
  camera.position.set(2, 2, 5)
  camera.lookAt(2, 1, 0)
  camera.updateMatrixWorld(true)
  try {
    expect(getWallFinishData(geometry)?.underpinning).toBeDefined()
    for (const [step, mode] of (['cutaway', 'down', 'translucent'] as const).entries()) {
      viewerStore.setState({ wallMode: mode })
      cache.update(camera, step + 1)
      const mats = mesh.material as import('three').Material[]
      const position = geometry.getAttribute('position')
      for (const group of geometry.groups) {
        const mat = mats[group.materialIndex ?? 0]!
        for (let at = group.start; at < group.start + group.count; at += 3) {
          const y = (position.getY(at) + position.getY(at + 1) + position.getY(at + 2)) / 3
          if (y < -0.02) expect(mat.transparent).toBe(false)
          else if (y > 0.1 && group.materialIndex !== 0) expect(mat.transparent).toBe(true)
        }
      }
    }
  } finally {
    geometry.dispose()
    sceneRegistry.clear()
    useScene.setState({ nodes: previousNodes })
  }
})

test('7-argument getCurtainAwareWallMaterials host wrappers cover cold-mounted underpinning groups without throwing on raycast', () => {
  const previousNodes = useScene.getState().nodes
  sceneRegistry.clear()
  const wall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    height: 2.5,
    thickness: 0.2,
    frontSide: 'exterior',
    backSide: 'interior',
    underpinning: { rim: 0.3, stem: 0.6 },
  })
  const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
  const mesh = new Mesh(geometry, getCurtainAwareWallMaterials(wall).visible)
  mesh.updateMatrixWorld(true)
  expect(hasMaterialsForGroups(mesh)).toBe(false)

  sceneRegistry.nodes.set(wall.id, mesh)
  sceneRegistry.byType.wall!.add(wall.id)
  useScene.setState({ nodes: { ...previousNodes, [wall.id]: wall } })
  const viewerStore = createStore<WallCutoutViewerState>(() => ({
    wallMode: 'cutaway',
    shading: 'rendered',
    textures: true,
    colorPreset: 'clay',
    sceneTheme: 'studio',
    selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [] },
    previewSelectedIds: [],
    hoveredId: null,
    hoverHighlightMode: 'default',
  }))
  const legacySevenArgWrapper: WallMaterialsResolver = (
    w,
    shading,
    textures,
    colorPreset,
    sceneTheme,
    materials,
    finishRefs,
  ) =>
    getCurtainAwareWallMaterials(
      w,
      shading,
      textures,
      colorPreset,
      sceneTheme,
      materials,
      finishRefs,
    )
  const cache = new WallCutoutCache(viewerStore, legacySevenArgWrapper)
  const camera = new PerspectiveCamera()
  camera.position.set(2, 2, 5)
  camera.lookAt(2, 1, 0)
  camera.updateMatrixWorld(true)
  try {
    cache.update(camera, 1)
    expect(hasMaterialsForGroups(mesh)).toBe(true)
    const bodyRay = new Raycaster(new Vector3(2, 1.2, 5), new Vector3(0, 0, -1))
    const skirtRay = new Raycaster(new Vector3(2, -0.5, 5), new Vector3(0, 0, -1))
    expect(bodyRay.intersectObject(mesh).length).toBeGreaterThan(0)
    expect(skirtRay.intersectObject(mesh).length).toBeGreaterThan(0)
  } finally {
    geometry.dispose()
    sceneRegistry.clear()
    useScene.setState({ nodes: previousNodes })
  }
})

test('opaque paint on curtain glazing retains its depth-writing surface', () => {
  const ref = 'library:preset-metal'
  const opaque = resolveMaterialRef(ref, undefined, 'rendered')
  const wall = WallNode.parse({
    start: [0, 0],
    end: [4, 0],
    wallType: 'curtain',
    slots: { 'curtain-glass': ref },
  })
  const painted = getCurtainAwareWallMaterials(wall).visible[1]!
  expect(painted).toBe(opaque)
  expect(painted.transparent).toBe(false)
  expect(painted.depthWrite).toBe(true)
  expect(painted.userData.isOpeningGlass).toBeUndefined()
})
