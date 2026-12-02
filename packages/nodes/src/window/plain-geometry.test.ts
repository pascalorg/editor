import { afterEach, describe, expect, test } from 'bun:test'
import { LevelNode, WallNode, WindowNode } from '@pascal-app/core'
import { collectGeometryTransferables, validateGeometryResult } from '@pascal-app/core/geometry'
import {
  clearMaterialCache,
  disposeObject3DResources,
  materialForGeometrySlot,
  plainGeometryToObject3D,
} from '@pascal-app/viewer'
import { buildPlainWindowGeometry, buildWindowDraft } from '@pascal-app/viewer/geometry'
import { Box3, Mesh, type Object3D, Vector3 } from 'three'
import { createBuiltinGeometryBuilder } from '../geometry'
import { resolveWindowGeometryDependenciesForNodes } from './plain-geometry'

function measureTree(root: Object3D): { bounds: Box3; triangles: number; meshes: number } {
  root.updateMatrixWorld(true)
  const bounds = new Box3()
  const v = new Vector3()
  let triangles = 0
  let meshes = 0
  root.traverse((child) => {
    if (!(child instanceof Mesh) || !child.visible) return
    meshes += 1
    const geom = child.geometry
    const pos = geom.getAttribute('position')
    if (!pos) return
    const idx = geom.getIndex()
    triangles += (idx ? idx.count : pos.count) / 3
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(child.matrixWorld)
      bounds.expandByPoint(v)
    }
  })
  return { bounds, triangles, meshes }
}

afterEach(() => {
  clearMaterialCache()
})

describe('window plain geometry builder', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['fixed default', { windowType: 'fixed', width: 1.2, height: 1.4 }],
    [
      'fixed 3x2 grid + casing + interior stool',
      {
        windowType: 'fixed',
        width: 1.6,
        height: 1.4,
        columnRatios: [1, 2, 1],
        rowRatios: [1, 1],
        casingFaceA: true,
        casingFaceB: true,
        sillInterior: true,
      },
    ],
    [
      'sliding open',
      { windowType: 'sliding', width: 1.6, height: 1.2, operationState: 0.5, sashGrid: true },
    ],
    ['casement open', { windowType: 'casement', width: 0.9, height: 1.3, operationState: 0.5 }],
    [
      'french casement arch open',
      {
        windowType: 'casement',
        casementStyle: 'french',
        openingShape: 'arch',
        archHeight: 0.3,
        width: 1.4,
        height: 1.6,
        operationState: 0.4,
      },
    ],
    ['awning open', { windowType: 'awning', width: 1.0, height: 0.8, operationState: 0.5 }],
    ['hopper open', { windowType: 'hopper', width: 1.0, height: 0.7, operationState: 0.5 }],
    [
      'tilt-turn open',
      {
        windowType: 'tilt-turn',
        tiltTurnMode: 'turn',
        width: 1.0,
        height: 1.4,
        operationState: 0.6,
      },
    ],
    [
      'single-hung open',
      { windowType: 'single-hung', width: 1.0, height: 1.5, operationState: 0.5 },
    ],
    [
      'double-hung open',
      { windowType: 'double-hung', width: 1.0, height: 1.6, operationState: 0.4 },
    ],
    ['bay window', { windowType: 'bay', width: 2.2, height: 1.5 }],
    ['bow window', { windowType: 'bow', width: 2.4, height: 1.5 }],
    ['louvered open', { windowType: 'louvered', width: 0.9, height: 1.2, operationState: 0.5 }],
    [
      'rounded louvered',
      {
        windowType: 'louvered',
        openingShape: 'rounded',
        cornerRadius: 0.2,
        width: 1.0,
        height: 1.2,
      },
    ],
    [
      'decorative bifold shutters',
      {
        windowType: 'fixed',
        width: 1.8,
        height: 1.3,
        shutters: 'louvered',
        shutterOpen: 0.5,
      },
    ],
    [
      'roller shutter box half-open',
      {
        windowType: 'casement',
        width: 1.2,
        height: 1.4,
        rollerShutter: 'box',
        rollerShutterOpen: 0.5,
      },
    ],
    [
      'roller shutter concealed closed',
      {
        windowType: 'fixed',
        width: 1.2,
        height: 1.4,
        rollerShutter: 'concealed',
        rollerShutterOpen: 0,
      },
    ],
    [
      'cased passage opening',
      {
        openingKind: 'opening',
        width: 1.2,
        height: 1.2,
        casingFaceA: true,
        casingFaceB: true,
      },
    ],
  ]

  for (const [label, overrides] of cases) {
    test(`matches draft geometry bounds and triangle count (${label})`, () => {
      const level = LevelNode.parse({})
      const wall = WallNode.parse({
        parentId: level.id,
        start: [0, 0],
        end: [6, 0],
        thickness: 0.22,
        height: 3.0,
      })
      const node = WindowNode.parse({ parentId: wall.id, position: [3, 1.5, 0], ...overrides })
      const nodes = { [level.id]: level, [wall.id]: wall, [node.id]: node }
      const deps = resolveWindowGeometryDependenciesForNodes(node, nodes)

      const draft = buildWindowDraft(node, deps)
      const draftStats = measureTree(draft)

      const plain = buildPlainWindowGeometry({
        node,
        deps: deps as never,
        detail: 'high',
        depsVersion: 'test',
      })
      validateGeometryResult(plain)

      const transfers = collectGeometryTransferables(plain)
      if (plain.parts.length > 0) expect(transfers.length).toBeGreaterThan(0)
      const cloned = structuredClone(plain)
      validateGeometryResult(cloned)

      const rebuilt = plainGeometryToObject3D(cloned, node.id)
      const rebuiltStats = measureTree(rebuilt)

      expect(rebuiltStats.triangles).toBe(draftStats.triangles)
      if (draftStats.triangles > 0) {
        expect(rebuiltStats.bounds.min.distanceTo(draftStats.bounds.min)).toBeLessThan(1e-4)
        expect(rebuiltStats.bounds.max.distanceTo(draftStats.bounds.max)).toBeLessThan(1e-4)
      }
      expect(rebuiltStats.meshes).toBeLessThanOrEqual(draftStats.meshes)

      disposeObject3DResources(draft)
      disposeObject3DResources(rebuilt)
    })
  }

  test('geometryHash excludes placement and appearance and responds to every shape input', () => {
    const level = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [6, 0],
      thickness: 0.2,
      height: 3.0,
    })
    const base = WindowNode.parse({
      parentId: wall.id,
      position: [2, 1.4, 0],
      rotation: [0, 0, 0],
      windowType: 'casement',
      width: 1.2,
      height: 1.4,
    })
    const hashOf = (node: WindowNode, wallThickness = 0.2) => {
      const hostedWall = { ...wall, thickness: wallThickness }
      const nodes = { [level.id]: level, [wall.id]: hostedWall, [node.id]: node }
      const deps = resolveWindowGeometryDependenciesForNodes(node, nodes)
      return buildPlainWindowGeometry({
        node,
        deps: deps as never,
        detail: 'high',
        depsVersion: 'v1',
      }).geometryHash
    }

    const baseHash = hashOf(base)
    expect(baseHash.length).toBeGreaterThan(0)

    // Placement along wall (X, Y), name, visibility, and material slots MUST NOT change geometryHash.
    expect(
      hashOf({
        ...base,
        position: [4.2, 1.8, 0],
        name: 'Living room window',
        visible: false,
        slots: { frame: '#223344', glass: 'library:preset-glass', sill: '#555555' },
      }),
    ).toBe(baseHash)

    // Shape inputs MUST change geometryHash.
    const mutations: Array<[string, Partial<WindowNode>, number?]> = [
      ['width', { width: 1.5 }],
      ['height', { height: 1.6 }],
      ['windowType', { windowType: 'double-hung' }],
      ['casementStyle', { casementStyle: 'french' }],
      ['openingShape', { openingShape: 'arch', archHeight: 0.3 }],
      ['frameThickness', { frameThickness: 0.08 }],
      ['frameDepth', { frameDepth: 0.14 }],
      ['sill', { sill: false }],
      ['sillInterior', { sillInterior: true }],
      ['sashGrid', { sashGrid: true, columnRatios: [1, 1], rowRatios: [1, 1] }],
      ['windowHandle', { windowHandle: false }],
      ['operationState', { operationState: 0.5 }],
      ['shutters', { shutters: 'panel' }],
      ['rollerShutter', { rollerShutter: 'box', rollerShutterOpen: 0.5 }],
      ['casingFaceA', { casingFaceA: true }],
      ['openingKind', { openingKind: 'opening' }],
      ['wallThickness', {}, 0.32],
    ]

    for (const [label, patch, wallThickness] of mutations) {
      const next = WindowNode.parse({ ...base, ...patch })
      expect(
        hashOf(next, wallThickness ?? 0.2),
        `expected ${label} to change geometryHash`,
      ).not.toBe(baseHash)
    }
  })

  test('glass slot stays transparent in both normal and clay modes and is non-occluder', () => {
    const node = WindowNode.parse({ windowType: 'fixed', width: 1.2, height: 1.4 })
    const result = buildPlainWindowGeometry({
      node,
      deps: { wallThickness: 0.2 },
      detail: 'high',
      depsVersion: 'v1',
    })
    const glassSlot = result.materialSlots.find((m) => m.slotId === 'glass')
    expect(glassSlot).toBeDefined()
    expect(glassSlot?.surfaceRole).toBe('glazing')
    expect(glassSlot?.shader).toBe('glass')

    const glassParts = result.parts.filter((p) => p.materialSlot === 'glass')
    expect(glassParts.length).toBeGreaterThan(0)
    for (const part of glassParts) {
      expect(part.occluder).toBe(false)
    }

    const normalMat = materialForGeometrySlot(glassSlot!, 'front', {
      textures: true,
      colorPreset: 'clay',
    })
    const clayMat = materialForGeometrySlot(glassSlot!, 'front', {
      textures: false,
      colorPreset: 'clay',
    })
    expect(normalMat.transparent).toBe(true)
    expect(normalMat.opacity).toBeLessThan(1)
    expect(clayMat.transparent).toBe(true)
    expect(clayMat.opacity).toBeLessThan(1)
    expect(clayMat.depthWrite).toBe(false)
  })

  test('builtin geometry builder resolves wall-hosted window dependencies', () => {
    const level = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [5, 0],
      thickness: 0.3,
      height: 2.8,
    })
    const win = WindowNode.parse({
      parentId: wall.id,
      position: [2.5, 1.4, 0],
      width: 1.2,
      height: 1.4,
    })
    const nodes = { [level.id]: level, [wall.id]: wall, [win.id]: win }
    const deps = resolveWindowGeometryDependenciesForNodes(win, nodes)
    expect(deps.wallThickness).toBeCloseTo(0.3, 6)

    const builder = createBuiltinGeometryBuilder(nodes)
    const built = builder(win)
    expect(built).not.toBeNull()
    expect(built!.parts.length).toBeGreaterThan(0)
    validateGeometryResult(built!)
  })

  test('falls back to legacy inline material when slot references are unresolved', () => {
    const legacyRed = {
      preset: 'custom' as const,
      properties: { color: '#cc0000', roughness: 0.5, metalness: 0 },
    }
    const unresolved = WindowNode.parse({
      windowType: 'fixed',
      width: 1.2,
      height: 1.4,
      sill: true,
      material: legacyRed,
      slots: { frame: 'scene:missing', sill: 'scene:missing' },
    })
    const unresolvedPlain = buildPlainWindowGeometry({
      node: unresolved,
      deps: { wallThickness: 0.2 },
      detail: 'high',
      depsVersion: 'v1',
    })
    const frameSlot = unresolvedPlain.materialSlots.find((s) => s.slotId === 'frame')!
    const sillSlot = unresolvedPlain.materialSlots.find((s) => s.slotId === 'sill')!
    const frameMat = materialForGeometrySlot(frameSlot, 'front', { textures: true }) as {
      color: { getHexString(): string }
    }
    const sillMat = materialForGeometrySlot(sillSlot, 'front', { textures: true }) as {
      color: { getHexString(): string }
    }
    expect(frameMat.color.getHexString()).toBe('cc0000')
    expect(sillMat.color.getHexString()).toBe('cc0000')

    // A resolved slot reference still takes precedence over the legacy inline material.
    const resolved = WindowNode.parse({
      ...unresolved,
      slots: { frame: '#228844' },
    })
    const resolvedPlain = buildPlainWindowGeometry({
      node: resolved,
      deps: { wallThickness: 0.2 },
      detail: 'high',
      depsVersion: 'v1',
    })
    const resolvedFrame = materialForGeometrySlot(
      resolvedPlain.materialSlots.find((s) => s.slotId === 'frame')!,
      'front',
      { textures: true },
    ) as { color: { getHexString(): string } }
    expect(resolvedFrame.color.getHexString()).toBe('228844')
  })
})
