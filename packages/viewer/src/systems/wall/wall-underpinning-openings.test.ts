// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  emitter,
  sceneRegistry,
  useScene,
  WALL_SURFACE_SLOT_DEFAULTS,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { createStore } from 'zustand/vanilla'
import { flushAfterViewerFrame } from '../../lib/frame-demand'
import { clearMaterialCache } from '../../lib/materials'
import { hasMaterialsForGroups } from '../../lib/pointer-events'
import useViewer from '../../store/use-viewer'
import { materialsForVariant } from './wall-presentation'

type PaletteState = Pick<
  ReturnType<typeof useViewer.getState>,
  | 'wallMode'
  | 'shading'
  | 'textures'
  | 'sceneTheme'
  | 'colorPreset'
  | 'selection'
  | 'previewSelectedIds'
  | 'hoveredId'
  | 'hoverHighlightMode'
>

import { RenderCompiler } from '../../engine/compiler/render-compiler'
import { groupedGeometryToPlain } from '../../lib/grouped-plain-geometry'
import { WallPresentation } from './wall-presentation'

// Drive the presentation controller with the original grouped fixture. Check every
// published range against the palette before using it on the raycast mesh.
function presentGroups(
  wall: WallNode,
  mesh: THREE.Mesh,
  state: PaletteState,
  camera: THREE.Camera,
  resolver?: WallMaterialsResolver,
  capture?: boolean,
) {
  const previous = mesh.material
  const before = useViewer.getState()
  useViewer.setState(state)
  const compiler = new RenderCompiler(new THREE.Group())
  const revision = useScene.document.revision()
  compiler.expectRevision(revision)
  const finish = getWallFinishData(mesh.geometry)
  const parts = groupedGeometryToPlain(
    mesh.geometry,
    { node: wall, depsVersion: 'test', detail: 'high' },
    [],
    (index) => ({ metadata: { paletteIndex: index, wallFinish: finish } }),
  ).parts
  compiler.apply({
    revision,
    upsert: parts.map((part, i) => ({
      nodeType: 'wall',
      nodeId: wall.id,
      key: String(i),
      address: wall.id,
      storeyId: 'base',
      part,
      geometryHash: part.bufferHash!,
      material: new THREE.MeshBasicMaterial(),
      matrix: mesh.matrixWorld,
      frame: mesh.matrixWorld,
    })),
  })
  const controller = new WallPresentation(compiler, resolver)
  const disconnect = controller.connect(() => {})
  try {
    controller.changed(wall.id, wall)
    controller.update(camera)
    if (capture !== undefined) emitter.emit('thumbnail:before-capture', { wholeWalls: capture })
    const record = controller.records.get(wall.id)!
    const palette = materialsForVariant(record.variant!, record.palette)
    for (const [key, { primitive }] of compiler.identity.slots) {
      expect(compiler.previewMeshes.get(key)?.mesh.material ?? primitive.material).toBe(
        palette[primitive.part.metadata!.paletteIndex],
      )
      primitive.material.dispose()
    }
    mesh.material = palette
    if (capture !== undefined) emitter.emit('thumbnail:after-capture')
    return () => {
      mesh.material = previous
    }
  } finally {
    disconnect()
    compiler.clear()
    useViewer.setState(before, true)
  }
}

import { getWallFinishData, getWallFinishRefs } from './wall-finish-data'
import { generateExtrudedWall } from './wall-geometry'
import {
  getMaterialsForWall,
  normalizeWallMaterialsForUnderpinning,
  type WallMaterialsResolver,
} from './wall-materials'

const IN = 0.0254

/** Whether a ray straight through the wall (across its thickness) at (x, y) hits the wall. */
function solidAt(geometry: THREE.BufferGeometry, x: number, y: number): boolean {
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }))
  const ray = new THREE.Raycaster(new THREE.Vector3(x, y, 5), new THREE.Vector3(0, 0, -1))
  return ray.intersectObject(mesh).length > 0
}

const stemWall = (openings?: { u: number; width: number; top: number; bottom: number }[]) =>
  WallNode.parse({
    start: [0, 0],
    end: [6, 0],
    height: 2.5,
    thickness: 0.2,
    frontSide: 'exterior',
    backSide: 'interior',
    underpinning: { rim: 0.3, stem: 0.6, ...(openings ? { openings } : {}) },
  })

describe('wall underpinning openings', () => {
  test("a crawl space's vent and access go through the stem skirt, the stem around them stays", () => {
    const vent = { u: 1, width: 16 * IN, top: 0.33, bottom: 0.33 + 8 * IN }
    const access = { u: 4, width: 24 * IN, top: 0.33, bottom: 0.33 + 16 * IN }
    const wall = stemWall([vent, access])
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))

    expect(solidAt(geometry, vent.u, -(vent.top + vent.bottom) / 2)).toBe(false)
    expect(solidAt(geometry, access.u, -(access.top + access.bottom) / 2)).toBe(false)
    // beside, above and below the openings the stem is solid concrete
    expect(solidAt(geometry, 2.5, -0.5)).toBe(true)
    expect(solidAt(geometry, vent.u, -vent.top + 0.01)).toBe(true)
    expect(solidAt(geometry, vent.u, -vent.bottom - 0.02)).toBe(true)
    expect(solidAt(geometry, access.u + access.width / 2 + 0.05, -0.5)).toBe(true)
    // the rim and the wall body above are untouched
    expect(solidAt(geometry, vent.u, -0.15)).toBe(true)
    expect(solidAt(geometry, vent.u, 1)).toBe(true)
    geometry.dispose()
  })

  test('a stem with no openings (a slab house) stays solid', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    for (const u of [1, 2.5, 4]) expect(solidAt(geometry, u, -0.5)).toBe(true)
    geometry.dispose()
  })

  test('the stem draws with the foundation finish, the rim with the face above it', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finishData = getWallFinishData(geometry)
    const refs = getWallFinishRefs(geometry)
    const foundation = 3 + refs.indexOf(WALL_SURFACE_SLOT_DEFAULTS.foundation)
    expect(foundation).toBeGreaterThanOrEqual(3)
    const sources = finishData?.underpinning?.sources ?? []
    const isCap = (index: number) => index === 0 || sources[index - (3 + refs.length)] === 0
    const position = geometry.getAttribute('position')
    const vertex = (at: number) => geometry.index?.getX(at) ?? at
    const seen = { stem: new Set<number>(), rim: new Set<number>() }
    for (const group of geometry.groups) {
      for (let at = group.start; at < group.start + group.count; at += 3) {
        const y =
          (position.getY(vertex(at)) +
            position.getY(vertex(at + 1)) +
            position.getY(vertex(at + 2))) /
          3
        if (isCap(group.materialIndex ?? 0)) continue
        if (y < -0.35) seen.stem.add(group.materialIndex!)
        else if (y < -0.05) seen.rim.add(group.materialIndex!)
      }
    }
    expect([...seen.stem]).toEqual([foundation])
    expect(seen.rim.has(foundation)).toBe(false)
    expect(seen.rim.size).toBeGreaterThan(0)
    geometry.dispose()
  })

  test('below-base rim and stem stay opaque in cutaway, down, and translucent modes while the wall body hides', () => {
    const previousNodes = useScene.getState().nodes
    sceneRegistry.clear()
    try {
      for (const textures of [true, false]) {
        for (const withOpening of [false, true]) {
          const wall = stemWall()
          const window = WindowNode.parse({
            parentId: wall.id,
            wallId: wall.id,
            position: [3, 1.2, 0],
            width: 1,
            height: 1,
          })
          const wallWithChild = withOpening ? { ...wall, children: [window.id] } : wall
          const geometry = generateExtrudedWall(
            wallWithChild,
            withOpening ? [window] : [],
            calculateLevelMiters([wallWithChild]),
          )
          const mesh = new THREE.Mesh(geometry)
          mesh.updateMatrixWorld(true)
          sceneRegistry.nodes.set(wall.id, mesh)
          sceneRegistry.byType.wall!.add(wall.id)
          useScene.setState({
            nodes: {
              ...previousNodes,
              [wall.id]: wallWithChild,
              ...(withOpening ? { [window.id]: window } : {}),
            },
          })
          const viewerStore = createStore<PaletteState>(() => ({
            wallMode: 'up',
            shading: 'rendered',
            textures,
            colorPreset: 'clay',
            sceneTheme: 'studio',
            selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [] },
            previewSelectedIds: [],
            hoveredId: null,
            hoverHighlightMode: 'default',
          }))
          const show = (camera: THREE.Camera) =>
            presentGroups(wall, mesh, viewerStore.getState(), camera, undefined)
          const camera = new THREE.PerspectiveCamera()
          camera.position.set(3, 2, 5)
          camera.lookAt(3, 1, 0)
          camera.updateMatrixWorld(true)

          const position = geometry.getAttribute('position')
          const vertex = (at: number) => geometry.index?.getX(at) ?? at

          for (const mode of ['up', 'cutaway', 'down', 'translucent'] as const) {
            viewerStore.setState({ wallMode: mode })
            show(camera)
            const materials = mesh.material as THREE.Material[]
            expect(Array.isArray(materials)).toBe(true)

            let belowBaseCount = 0
            let aboveBaseSideCount = 0
            for (const group of geometry.groups) {
              const material = materials[group.materialIndex ?? 0]
              expect(material).toBeDefined()
              for (let at = group.start; at < group.start + group.count; at += 3) {
                const y =
                  (position.getY(vertex(at)) +
                    position.getY(vertex(at + 1)) +
                    position.getY(vertex(at + 2))) /
                  3
                if (y < -0.02) {
                  belowBaseCount += 1
                  expect(material!.transparent).toBe(false)
                  expect(material!.depthWrite).toBe(true)
                } else if (y > 0.1 && group.materialIndex !== 0) {
                  aboveBaseSideCount += 1
                  expect(material!.transparent).toBe(mode !== 'up')
                }
              }
            }
            expect(belowBaseCount).toBeGreaterThan(0)
            expect(aboveBaseSideCount).toBeGreaterThan(0)
          }

          geometry.dispose()
          sceneRegistry.clear()
        }
      }
    } finally {
      sceneRegistry.clear()
      useScene.setState({ nodes: previousNodes })
    }
  })

  test('material cache eviction never disposes shared visible materials reused by underpinning', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    const first = getMaterialsForWall(
      wall,
      'rendered',
      false,
      'clay',
      'studio',
      {},
      finish?.refs ?? [],
      finish?.underpinning,
    )
    const sharedVisible = first.visible[0]!
    let disposedShared = false
    const originalDispose = sharedVisible.dispose.bind(sharedVisible)
    sharedVisible.dispose = () => {
      disposedShared = true
      originalDispose()
    }
    try {
      const updated = WallNode.parse({ ...wall, wallType: 'standard', frontSide: 'interior' })
      getMaterialsForWall(
        updated,
        'rendered',
        false,
        'clay',
        'studio',
        {},
        ['library:preset-brick'],
        finish?.underpinning,
      )
      expect(disposedShared).toBe(false)
    } finally {
      sharedVisible.dispose = originalDispose
      geometry.dispose()
    }
  })

  test('getMaterialsForWall preserves arg 8 WallMaterialOverride compatibility and supports combined override + underpinning', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    const customMat = new THREE.MeshBasicMaterial({ color: 0x336699 })
    const customSecondary = new THREE.MeshBasicMaterial({ color: 0x996633 })
    const override = {
      hash: 'compat-override',
      create: () => ({ visible: [customMat, customSecondary, customSecondary] }),
    }
    try {
      // Legacy 8-argument signature with WallMaterialOverride in slot 8.
      const legacyCall = getMaterialsForWall(
        wall,
        'rendered',
        true,
        'clay',
        'studio',
        {},
        [],
        override,
      )
      expect(legacyCall.visible[0]).toBe(customMat)
      expect(legacyCall.visible[1]).toBe(customSecondary)

      // 9-argument canonical call with override + underpinning palette.
      const combinedCall = getMaterialsForWall(
        wall,
        'rendered',
        true,
        'clay',
        'studio',
        {},
        finish?.refs ?? [],
        override,
        finish?.underpinning,
      )
      expect(combinedCall.visible[0]).toBe(customMat)
      expect(combinedCall.visible[1]).toBe(customSecondary)
      expect(combinedCall.invisible.length).toBe(
        3 + (finish?.refs.length ?? 0) + (finish?.underpinning?.sources.length ?? 0),
      )
      for (const idx of finish?.underpinning?.opaqueIndices ?? []) {
        expect(combinedCall.invisible[idx]).toBe(combinedCall.visible[idx])
      }
      const baseLen = 3 + (finish?.refs.length ?? 0)
      for (let i = baseLen; i < combinedCall.visible.length; i += 1) {
        expect(combinedCall.invisible[i]).toBe(combinedCall.visible[i])
      }
    } finally {
      customMat.dispose()
      customSecondary.dispose()
      geometry.dispose()
    }
  })

  test('curtain walls with textures off reserve finishSlots before underpinning slots', () => {
    const curtainWall = WallNode.parse({
      ...stemWall(),
      wallType: 'curtain',
    })
    const finishRefs = ['library:preset-brick']
    const underpinning = { sources: [0], opaqueIndices: [3] }
    const mats = getMaterialsForWall(
      curtainWall,
      'rendered',
      false,
      'clay',
      'studio',
      {},
      finishRefs,
      underpinning,
    )
    expect(mats.visible).toHaveLength(5)
    expect(mats.invisible).toHaveLength(5)
    expect(mats.translucent).toHaveLength(5)
    expect(mats.visible[4]).toBeDefined()
    expect(mats.invisible[3]).toBe(mats.visible[3])
    expect(mats.invisible[4]).toBe(mats.visible[4])
    expect(mats.translucent[4]).toBe(mats.visible[4])
  })

  test('normalizes 7-argument wall material resolvers on cold mount so rim/stem stay opaque and raycasts never throw', () => {
    const previousNodes = useScene.getState().nodes
    sceneRegistry.clear()
    // Simulate a legacy host wrapper passing only the 7 original arguments (omitting `underpinning`).
    const sevenArgWrapper: WallMaterialsResolver = (
      w,
      shading,
      textures,
      colorPreset,
      sceneTheme,
      sceneMaterials,
      finishRefs,
    ) =>
      getMaterialsForWall(w, shading, textures, colorPreset, sceneTheme, sceneMaterials, finishRefs)

    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    expect(finish?.underpinning).toBeDefined()
    const mesh = new THREE.Mesh(geometry, getMaterialsForWall(wall).visible)
    mesh.updateMatrixWorld(true)
    expect(hasMaterialsForGroups(mesh)).toBe(false)

    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall!.add(wall.id)
    useScene.setState({ nodes: { ...previousNodes, [wall.id]: wall } })

    const viewerStore = createStore<PaletteState>(() => ({
      wallMode: 'up',
      shading: 'rendered',
      textures: true,
      colorPreset: 'clay',
      sceneTheme: 'studio',
      selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [] },
      previewSelectedIds: [],
      hoveredId: null,
      hoverHighlightMode: 'default',
    }))
    const show = (camera: THREE.Camera) =>
      presentGroups(wall, mesh, viewerStore.getState(), camera, sevenArgWrapper)
    const camera = new THREE.PerspectiveCamera()
    camera.position.set(3, 2, 5)
    camera.lookAt(3, 1, 0)
    camera.updateMatrixWorld(true)

    try {
      const bodyRay = new THREE.Raycaster(new THREE.Vector3(3, 1.2, 5), new THREE.Vector3(0, 0, -1))
      const skirtRay = new THREE.Raycaster(
        new THREE.Vector3(3, -0.5, 5),
        new THREE.Vector3(0, 0, -1),
      )

      const cases: Array<{ state: Partial<PaletteState>; expectHiddenBody: boolean }> = [
        {
          state: { wallMode: 'up', hoveredId: null, hoverHighlightMode: 'default' },
          expectHiddenBody: false,
        },
        {
          state: { wallMode: 'cutaway', hoveredId: null, hoverHighlightMode: 'default' },
          expectHiddenBody: true,
        },
        {
          state: { wallMode: 'down', hoveredId: null, hoverHighlightMode: 'default' },
          expectHiddenBody: true,
        },
        {
          state: { wallMode: 'translucent', hoveredId: null, hoverHighlightMode: 'default' },
          expectHiddenBody: true,
        },
        {
          state: { wallMode: 'down', hoveredId: wall.id, hoverHighlightMode: 'delete' },
          expectHiddenBody: true,
        },
      ]
      const position = geometry.getAttribute('position')
      const vertex = (at: number) => geometry.index?.getX(at) ?? at

      for (const [_step, { state, expectHiddenBody }] of cases.entries()) {
        viewerStore.setState(state)
        show(camera)
        expect(hasMaterialsForGroups(mesh)).toBe(true)
        expect(bodyRay.intersectObject(mesh).length).toBeGreaterThan(0)
        expect(skirtRay.intersectObject(mesh).length).toBeGreaterThan(0)

        const mats = mesh.material as THREE.Material[]
        for (const group of geometry.groups) {
          const mat = mats[group.materialIndex ?? 0]!
          for (let at = group.start; at < group.start + group.count; at += 3) {
            const y =
              (position.getY(vertex(at)) +
                position.getY(vertex(at + 1)) +
                position.getY(vertex(at + 2))) /
              3
            if (y < -0.02) {
              expect(mat.transparent).toBe(false)
            } else if (expectHiddenBody && y > 0.1 && group.materialIndex !== 0) {
              expect(mat.transparent).toBe(true)
            }
          }
        }
      }

      // Capture restoration also normalizes 7-arg wrappers for underpinned groups.
      const beforeCapture = mesh.material
      const restore = presentGroups(
        wall,
        mesh,
        viewerStore.getState(),
        camera,
        sevenArgWrapper,
        true,
      )
      expect(hasMaterialsForGroups(mesh)).toBe(true)
      expect(bodyRay.intersectObject(mesh).length).toBeGreaterThan(0)
      restore()
      expect(mesh.material).toBe(beforeCapture)

      // Canonical 8-arg results pass through without allocating a wrapper object.
      const canonical = getMaterialsForWall(
        wall,
        'rendered',
        true,
        'clay',
        'studio',
        {},
        finish?.refs ?? [],
        finish?.underpinning,
      )
      expect(
        normalizeWallMaterialsForUnderpinning(
          canonical,
          finish?.refs.length ?? 0,
          finish?.underpinning,
        ),
      ).toBe(canonical)
    } finally {
      geometry.dispose()
      sceneRegistry.clear()
      useScene.setState({ nodes: previousNodes })
    }
  })

  test('stem-only 7-argument resolvers keep opaqueIndices opaque across hidden and delete modes', () => {
    const stemOnly = WallNode.parse({
      start: [0, 0],
      end: [4, 0],
      height: 2.5,
      thickness: 0.2,
      underpinning: { rim: 0, stem: 0.6 },
    })
    const geometry = generateExtrudedWall(stemOnly, [], calculateLevelMiters([stemOnly]))
    const finish = getWallFinishData(geometry)
    expect(finish?.underpinning).toBeDefined()
    expect(finish!.underpinning!.opaqueIndices.length).toBeGreaterThan(0)
    const unnormalized = getMaterialsForWall(
      stemOnly,
      'rendered',
      true,
      'clay',
      'studio',
      {},
      finish?.refs ?? [],
    )
    const normalized = normalizeWallMaterialsForUnderpinning(
      unnormalized,
      finish?.refs.length ?? 0,
      finish?.underpinning,
    )
    for (const idx of finish!.underpinning!.opaqueIndices) {
      expect(normalized.invisible[idx]?.transparent).toBe(false)
      expect(normalized.translucent[idx]?.transparent).toBe(false)
      expect(normalized.deleteInvisible[idx]?.transparent).toBe(false)
      expect(normalized.deleteTranslucent[idx]?.transparent).toBe(false)
    }
    geometry.dispose()
  })

  test('interleaved 8-arg WallRenderer calls never evict 7-arg cache entries and non-whole capture drops delete highlights', () => {
    const previousNodes = useScene.getState().nodes
    sceneRegistry.clear()
    const sevenArgWrapper: WallMaterialsResolver = (
      w,
      shading,
      textures,
      colorPreset,
      sceneTheme,
      sceneMaterials,
      finishRefs,
    ) =>
      getMaterialsForWall(w, shading, textures, colorPreset, sceneTheme, sceneMaterials, finishRefs)

    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    expect(finish?.underpinning).toBeDefined()

    const sevenArgEntry = sevenArgWrapper(
      wall,
      'rendered',
      true,
      'clay',
      'studio',
      {},
      finish?.refs ?? [],
    )
    let disposedLegacy = false
    const trackedInvisible = sevenArgEntry.invisible[0]!
    const origDispose = trackedInvisible.dispose.bind(trackedInvisible)
    trackedInvisible.dispose = () => {
      disposedLegacy = true
      origDispose()
    }

    const mesh = new THREE.Mesh(geometry, getMaterialsForWall(wall).visible)
    mesh.updateMatrixWorld(true)
    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall!.add(wall.id)
    useScene.setState({ nodes: { ...previousNodes, [wall.id]: wall } })
    const viewerStore = createStore<PaletteState>(() => ({
      wallMode: 'cutaway',
      shading: 'rendered',
      textures: true,
      colorPreset: 'clay',
      sceneTheme: 'studio',
      selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [] },
      previewSelectedIds: [],
      hoveredId: wall.id,
      hoverHighlightMode: 'delete',
    }))
    const show = (camera: THREE.Camera) =>
      presentGroups(wall, mesh, viewerStore.getState(), camera, sevenArgWrapper)
    const camera = new THREE.PerspectiveCamera()
    camera.position.set(3, 2, 5)
    camera.lookAt(3, 1, 0)
    camera.updateMatrixWorld(true)
    try {
      show(camera)
      // Simulate WallRenderer's 8-arg call for the same underpinned wall: must not evict/dispose 7-arg cache.
      getMaterialsForWall(
        wall,
        'rendered',
        true,
        'clay',
        'studio',
        {},
        finish?.refs ?? [],
        finish?.underpinning,
      )
      expect(disposedLegacy).toBe(false)

      // Move camera to exercise WallCutoutCache after renderer call, then capture with wholeWalls=false.
      camera.position.x += 0.2
      show(camera)
      const deleteMat = mesh.material as THREE.Material[]
      const restore = presentGroups(
        wall,
        mesh,
        viewerStore.getState(),
        camera,
        sevenArgWrapper,
        false,
      )
      const plainInvisible = normalizeWallMaterialsForUnderpinning(
        sevenArgWrapper(wall, 'rendered', true, 'clay', 'studio', {}, finish?.refs ?? []),
        finish?.refs.length ?? 0,
        finish?.underpinning,
      ).invisible
      expect(mesh.material).not.toBe(deleteMat)
      expect(mesh.material).toBe(plainInvisible)
      restore()
      expect(mesh.material).toBe(deleteMat)

      // Removing underpinning from the wall evicts any stale -u cache entry cleanly.
      const withoutUnderpinning = WallNode.parse({
        ...wall,
        underpinning: undefined,
      })
      getMaterialsForWall(withoutUnderpinning, 'rendered', true, 'clay', 'studio', {}, [])
    } finally {
      trackedInvisible.dispose = origDispose
      geometry.dispose()
      sceneRegistry.clear()
      useScene.setState({ nodes: previousNodes })
    }
  })

  test('normalizeWallMaterialsForUnderpinning invalidates WeakMap cache when a custom resolver mutates arrays in place', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    expect(finish?.underpinning?.sources.length).toBeGreaterThan(0)

    const initial = getMaterialsForWall(
      wall,
      'rendered',
      true,
      'clay',
      'studio',
      {},
      finish?.refs ?? [],
    )
    const mutableEntry = {
      ...initial,
      visible: initial.visible.slice(),
      invisible: initial.invisible.slice(),
      translucent: initial.translucent.slice(),
      deleteVisible: initial.deleteVisible.slice(),
      deleteInvisible: initial.deleteInvisible.slice(),
      deleteTranslucent: initial.deleteTranslucent.slice(),
    }
    const freshMat = new THREE.MeshBasicMaterial({ color: 0xabcdef })
    const sourceIdx = finish!.underpinning!.sources[0]!
    const slotIdx = 3 + (finish?.refs.length ?? 0)
    try {
      const first = normalizeWallMaterialsForUnderpinning(
        mutableEntry,
        finish?.refs.length ?? 0,
        finish?.underpinning,
      )
      expect(first.visible[slotIdx]).toBe(mutableEntry.visible[sourceIdx])

      // Mutate in place (both array item + hash, as well as replacing array without new wrapper object)
      mutableEntry.visible = mutableEntry.visible.slice()
      mutableEntry.visible[sourceIdx] = freshMat
      mutableEntry.materialHash = `${mutableEntry.materialHash}|mutated`

      const second = normalizeWallMaterialsForUnderpinning(
        mutableEntry,
        finish?.refs.length ?? 0,
        finish?.underpinning,
      )
      expect(second).not.toBe(first)
      expect(second.visible[slotIdx]).toBe(freshMat)
      expect(second.invisible[slotIdx]).toBe(freshMat)
    } finally {
      freshMat.dispose()
      geometry.dispose()
    }
  })

  test('stem-only opaque normalization replaces hidden (visible=false, transparent=false) cutaway materials', () => {
    const stemOnly = WallNode.parse({
      start: [0, 0],
      end: [4, 0],
      height: 2.5,
      thickness: 0.2,
      underpinning: { rim: 0, stem: 0.6 },
    })
    const geometry = generateExtrudedWall(stemOnly, [], calculateLevelMiters([stemOnly]))
    const finish = getWallFinishData(geometry)
    const opaqueIdx = finish!.underpinning!.opaqueIndices[0]!
    const base = getMaterialsForWall(
      stemOnly,
      'rendered',
      true,
      'clay',
      'studio',
      {},
      finish?.refs ?? [],
    )
    const hiddenCutaway = new THREE.MeshBasicMaterial({
      color: 0x000000,
      visible: false,
      transparent: false,
    })
    try {
      const customEntry = {
        ...base,
        invisible: base.invisible.map((m, idx) => (idx === opaqueIdx ? hiddenCutaway : m)),
        translucent: base.translucent.map((m, idx) => (idx === opaqueIdx ? hiddenCutaway : m)),
      }
      const normalized = normalizeWallMaterialsForUnderpinning(
        customEntry,
        finish?.refs.length ?? 0,
        finish?.underpinning,
      )
      expect(normalized.invisible[opaqueIdx]).toBe(normalized.visible[opaqueIdx])
      expect(normalized.invisible[opaqueIdx]!.visible).toBe(true)
      expect(normalized.translucent[opaqueIdx]).toBe(normalized.visible[opaqueIdx])
      expect(normalized.translucent[opaqueIdx]!.visible).toBe(true)
    } finally {
      hiddenCutaway.dispose()
      geometry.dispose()
    }
  })

  test('oversized host overrides cannot occupy reserved underpinning slots in 8-arg or normalized 7-arg calls', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    expect(finish?.underpinning?.sources.length).toBeGreaterThan(0)
    const refs = finish?.refs ?? []
    const baseCount = 3 + refs.length
    const firstSource = finish!.underpinning!.sources[0]!
    const m0 = new THREE.MeshBasicMaterial({ color: 0x111111 })
    const m1 = new THREE.MeshBasicMaterial({ color: 0x222222 })
    const m2 = new THREE.MeshBasicMaterial({ color: 0x333333 })
    const extraHostMat = new THREE.MeshBasicMaterial({ color: 0xff00ff })
    const oversizedVisible = [m0, m1, m2, ...refs.map(() => m1), extraHostMat]
    const oversizedOverride = {
      hash: 'oversized-override',
      create: () => ({ visible: oversizedVisible }),
    }
    try {
      // Canonical 8-arg getMaterialsForWall slices extra slots before appending underpinning sources.
      const canonical = getMaterialsForWall(
        wall,
        'rendered',
        true,
        'clay',
        'studio',
        {},
        refs,
        oversizedOverride,
        finish?.underpinning,
      )
      expect(canonical.visible[baseCount]).toBe(canonical.visible[firstSource])
      expect(canonical.visible[baseCount]).not.toBe(extraHostMat)

      // 7-arg resolver returning an oversized array also gets its underpinning slot overwritten cleanly.
      const sevenArgOversized = getMaterialsForWall(
        wall,
        'rendered',
        true,
        'clay',
        'studio',
        {},
        refs,
        oversizedOverride,
      )
      const normalized = normalizeWallMaterialsForUnderpinning(
        sevenArgOversized,
        refs.length,
        finish?.underpinning,
      )
      expect(normalized.visible[baseCount]).toBe(normalized.visible[firstSource])
      expect(normalized.visible[baseCount]).not.toBe(extraHostMat)
      expect(normalized.invisible[baseCount]).toBe(normalized.visible[firstSource])
      expect(normalized.translucent[baseCount]).toBe(normalized.visible[firstSource])
    } finally {
      m0.dispose()
      m1.dispose()
      m2.dispose()
      extraHostMat.dispose()
      geometry.dispose()
    }
  })

  test('un-underpinned lookups never dispose active -u palettes on mounted geometry and clearMaterialCache cleans them', () => {
    const previousNodes = useScene.getState().nodes
    sceneRegistry.clear()
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    expect(finish?.underpinning).toBeDefined()

    const activeEntry = getMaterialsForWall(
      wall,
      'rendered',
      true,
      'clay',
      'studio',
      {},
      finish?.refs ?? [],
      finish?.underpinning,
    )
    let disposedActive = false
    const trackedDeleteInvisible = activeEntry.deleteInvisible[0]!
    const origDispose = trackedDeleteInvisible.dispose.bind(trackedDeleteInvisible)
    trackedDeleteInvisible.dispose = () => {
      disposedActive = true
      origDispose()
    }

    const mesh = new THREE.Mesh(geometry, getMaterialsForWall(wall).visible)
    mesh.updateMatrixWorld(true)
    sceneRegistry.nodes.set(wall.id, mesh)
    sceneRegistry.byType.wall!.add(wall.id)
    useScene.setState({ nodes: { ...previousNodes, [wall.id]: wall } })
    const viewerStore = createStore<PaletteState>(() => ({
      wallMode: 'cutaway',
      shading: 'rendered',
      textures: true,
      colorPreset: 'clay',
      sceneTheme: 'studio',
      selection: { buildingId: null, levelId: null, zoneId: null, selectedIds: [] },
      previewSelectedIds: [],
      hoveredId: wall.id,
      hoverHighlightMode: 'delete',
    }))
    const show = (camera: THREE.Camera) =>
      presentGroups(wall, mesh, viewerStore.getState(), camera, getMaterialsForWall)
    const camera = new THREE.PerspectiveCamera()
    camera.position.set(3, 2, 5)
    camera.lookAt(3, 1, 0)
    camera.updateMatrixWorld(true)
    try {
      show(camera)
      const deleteMat = mesh.material
      expect(deleteMat).toBe(activeEntry.deleteInvisible)

      // Removing underpinning on the node while mounted geometry/cutout still reference `-u`
      // followed by a caller omitting underpinning must not dispose the active `-u` entry.
      const withoutUnderpinning = WallNode.parse({ ...wall, underpinning: undefined })
      useScene.setState({ nodes: { ...previousNodes, [wall.id]: withoutUnderpinning } })
      getMaterialsForWall(withoutUnderpinning, 'rendered', true, 'clay', 'studio', {}, [])
      expect(disposedActive).toBe(false)

      const restore = presentGroups(
        wall,
        mesh,
        viewerStore.getState(),
        camera,
        getMaterialsForWall,
        false,
      )
      expect(disposedActive).toBe(false)
      expect(mesh.material).toBe(activeEntry.invisible)
      expect(mesh.material).not.toBe(deleteMat)
      restore()
      expect(mesh.material).toBe(deleteMat)

      clearMaterialCache()
      expect(disposedActive).toBe(false)
      flushAfterViewerFrame()
      expect(disposedActive).toBe(true)
    } finally {
      trackedDeleteInvisible.dispose = origDispose
      geometry.dispose()
      sceneRegistry.clear()
      useScene.setState({ nodes: previousNodes })
    }
  })

  test('in-place opaque material visibility mutations invalidate WeakMap cache without hash or array changes', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    const opaqueIdx = finish!.underpinning!.opaqueIndices[0]!
    const refs = finish?.refs ?? []
    const base = getMaterialsForWall(wall, 'rendered', true, 'clay', 'studio', {}, refs)
    const customStem = new THREE.MeshBasicMaterial({
      color: 0x654321,
      visible: true,
      transparent: false,
    })
    try {
      const mutableEntry = {
        ...base,
        invisible: base.invisible.map((m, idx) => (idx === opaqueIdx ? customStem : m)),
        translucent: base.translucent.map((m, idx) => (idx === opaqueIdx ? customStem : m)),
      }
      const first = normalizeWallMaterialsForUnderpinning(
        mutableEntry,
        refs.length,
        finish?.underpinning,
      )
      expect(first.invisible[opaqueIdx]).toBe(customStem)

      // Mutate customStem.visible in place without touching materialHash or replacing array slots.
      customStem.visible = false
      const second = normalizeWallMaterialsForUnderpinning(
        mutableEntry,
        refs.length,
        finish?.underpinning,
      )
      const fresh = normalizeWallMaterialsForUnderpinning(
        {
          ...mutableEntry,
          visible: mutableEntry.visible.slice(),
          invisible: mutableEntry.invisible.slice(),
          translucent: mutableEntry.translucent.slice(),
          deleteVisible: mutableEntry.deleteVisible.slice(),
          deleteInvisible: mutableEntry.deleteInvisible.slice(),
          deleteTranslucent: mutableEntry.deleteTranslucent.slice(),
        },
        refs.length,
        finish?.underpinning,
      )
      expect(second).not.toBe(first)
      expect(second.invisible[opaqueIdx]).toBe(second.visible[opaqueIdx])
      expect(second.invisible[opaqueIdx]!.visible).toBe(true)
      expect(second.translucent[opaqueIdx]).toBe(second.visible[opaqueIdx])
      expect(fresh.invisible[opaqueIdx]).toBe(fresh.visible[opaqueIdx])

      // Mutating back to visible=true recomputes again and restores the opaque custom stem.
      customStem.visible = true
      const third = normalizeWallMaterialsForUnderpinning(
        mutableEntry,
        refs.length,
        finish?.underpinning,
      )
      expect(third.invisible[opaqueIdx]).toBe(customStem)
    } finally {
      customStem.dispose()
      geometry.dispose()
    }
  })

  test('short source palettes invalidate WeakMap cache for all 4 variants and all 4 in-place cutaway mutations', () => {
    const wall = stemWall()
    const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall]))
    const finish = getWallFinishData(geometry)
    const opaqueIdx = finish!.underpinning!.opaqueIndices[0]!
    expect(opaqueIdx).toBe(3)
    const refs = finish?.refs ?? []
    const base = getMaterialsForWall(wall, 'rendered', true, 'clay', 'studio', {}, refs)
    const variants = ['invisible', 'translucent', 'deleteInvisible', 'deleteTranslucent'] as const
    const mutations = [
      {
        key: 'visible',
        mutate: (m: THREE.Material) => {
          m.visible = false
        },
        reset: (m: THREE.Material) => {
          m.visible = true
        },
      },
      {
        key: 'transparent',
        mutate: (m: THREE.Material) => {
          m.transparent = true
        },
        reset: (m: THREE.Material) => {
          m.transparent = false
        },
      },
      {
        key: 'depthWrite',
        mutate: (m: THREE.Material) => {
          m.depthWrite = false
        },
        reset: (m: THREE.Material) => {
          m.depthWrite = true
        },
      },
      {
        key: 'opacity',
        mutate: (m: THREE.Material) => {
          m.opacity = 0.5
        },
        reset: (m: THREE.Material) => {
          m.opacity = 1
        },
      },
    ] as const

    const shortVisible = base.visible.slice(0, 3)
    const shortDeleteVisible = base.deleteVisible.slice(0, 3)
    try {
      for (const variant of variants) {
        for (const { mutate, reset } of mutations) {
          const customStem = new THREE.MeshBasicMaterial({
            color: 0x334455,
            visible: true,
            transparent: false,
            depthWrite: true,
            opacity: 1,
          })
          try {
            const mutableEntry = {
              ...base,
              visible: shortVisible.slice(),
              deleteVisible: shortDeleteVisible.slice(),
              [variant]: base[variant].map((m, idx) => (idx === opaqueIdx ? customStem : m)),
            }
            const first = normalizeWallMaterialsForUnderpinning(
              mutableEntry,
              refs.length,
              finish?.underpinning,
            )
            expect(first[variant][opaqueIdx]).toBe(customStem)

            mutate(customStem)
            const second = normalizeWallMaterialsForUnderpinning(
              mutableEntry,
              refs.length,
              finish?.underpinning,
            )
            const fresh = normalizeWallMaterialsForUnderpinning(
              {
                ...mutableEntry,
                visible: mutableEntry.visible.slice(),
                invisible: mutableEntry.invisible.slice(),
                translucent: mutableEntry.translucent.slice(),
                deleteVisible: mutableEntry.deleteVisible.slice(),
                deleteInvisible: mutableEntry.deleteInvisible.slice(),
                deleteTranslucent: mutableEntry.deleteTranslucent.slice(),
              },
              refs.length,
              finish?.underpinning,
            )
            const expectedSource = variant.startsWith('delete')
              ? shortDeleteVisible[0]!
              : shortVisible[0]!
            expect(second).not.toBe(first)
            expect(second[variant][opaqueIdx]).toBe(expectedSource)
            expect(second[variant][opaqueIdx]).toBe(fresh[variant][opaqueIdx])

            reset(customStem)
            const restored = normalizeWallMaterialsForUnderpinning(
              mutableEntry,
              refs.length,
              finish?.underpinning,
            )
            expect(restored[variant][opaqueIdx]).toBe(customStem)
          } finally {
            customStem.dispose()
          }
        }
      }
    } finally {
      geometry.dispose()
    }
  })
})

// biome-ignore lint/style/noRestrictedImports: Exercise the built-in public render plugin.
import { renderPlugin } from '@pascal-app/nodes/render'
import { mountStructure } from '../../components/viewer/__tests__/compiled-walls'

test('wholeWalls capture skips replacing a regrouped paint preview whose groups outgrow the capture palette', async () => {
  const wall = WallNode.parse({ start: [0, 0], end: [4, 0], height: 2.5, thickness: 0.2 })
  const view = await mountStructure([wall], renderPlugin.nodes!)
  const preview = Array.from(
    { length: 9 },
    () => new THREE.MeshBasicMaterial({ color: 0x22aa55, side: THREE.DoubleSide }),
  )
  try {
    await view.settle()
    const existing = view.slots(wall.id)[0]!.primitive
    expect(existing.part.positions.length).toBeGreaterThanOrEqual(9)
    const part = { ...existing.part, metadata: { ...existing.part.metadata, paletteIndex: 8 } }
    view.compiler.apply({
      revision: useScene.document.revision(),
      upsert: [{ ...existing, key: 'extra-preview-range', part }],
    })
    const restore = view.compiler.previewMaterials(
      wall.id,
      (p) => preview[p.metadata!.paletteIndex],
    )!
    const check = () => {
      const shown = view.materials(wall.id)
      for (const { primitive } of view.slots(wall.id)) {
        const index = primitive.part.metadata!.paletteIndex
        expect(shown[index]).toBe(preview[index])
        expect(shown[index]).toBeDefined()
      }
      expect(shown[8]).toBe(preview[8])
    }
    check()
    emitter.emit('thumbnail:before-capture', { wholeWalls: true })
    check()
    expect(
      view.compiler.pick(
        new THREE.Raycaster(new THREE.Vector3(2, 1.2, 5), new THREE.Vector3(0, 0, -1)),
      ).length,
    ).toBeGreaterThan(0)
    emitter.emit('thumbnail:after-capture')
    check()
    restore()
  } finally {
    await view.close()
    for (const material of preview) material.dispose()
  }
})
