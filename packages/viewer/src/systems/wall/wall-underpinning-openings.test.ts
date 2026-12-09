// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  sceneRegistry,
  useScene,
  WALL_SURFACE_SLOT_DEFAULTS,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { createStore } from 'zustand/vanilla'
import { hasMaterialsForGroups } from '../../lib/pointer-events'
import { wallsForCapture } from './wall-cutout'
import { WallCutoutCache, type WallCutoutViewerState } from './wall-cutout-cache'
import { getWallFinishData, getWallFinishRefs } from './wall-finish-data'
import {
  getMaterialsForWall,
  normalizeWallMaterialsForUnderpinning,
  type WallMaterialsResolver,
} from './wall-materials'
import { generateExtrudedWall } from './wall-system'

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
          const viewerStore = createStore<WallCutoutViewerState>(() => ({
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
          const cache = new WallCutoutCache(viewerStore)
          const camera = new THREE.PerspectiveCamera()
          camera.position.set(3, 2, 5)
          camera.lookAt(3, 1, 0)
          camera.updateMatrixWorld(true)

          const position = geometry.getAttribute('position')
          const vertex = (at: number) => geometry.index?.getX(at) ?? at

          for (const mode of ['up', 'cutaway', 'down', 'translucent'] as const) {
            viewerStore.setState({ wallMode: mode })
            cache.update(
              camera,
              mode === 'up' ? 1 : mode === 'cutaway' ? 2 : mode === 'down' ? 3 : 4,
            )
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

    const viewerStore = createStore<WallCutoutViewerState>(() => ({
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
    const cache = new WallCutoutCache(viewerStore, sevenArgWrapper)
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

      const cases: Array<{ state: Partial<WallCutoutViewerState>; expectHiddenBody: boolean }> = [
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

      for (const [step, { state, expectHiddenBody }] of cases.entries()) {
        viewerStore.setState(state)
        cache.update(camera, step + 1)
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
      const restore = wallsForCapture(sevenArgWrapper, viewerStore, true)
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
})
