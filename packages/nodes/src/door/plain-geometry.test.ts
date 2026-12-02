import { afterEach, describe, expect, test } from 'bun:test'
import { DoorNode, LevelNode, WallNode } from '@pascal-app/core'
import { collectGeometryTransferables, validateGeometryResult } from '@pascal-app/core/geometry'
import {
  clearMaterialCache,
  disposeObject3DResources,
  materialForGeometrySlot,
  plainGeometryToObject3D,
} from '@pascal-app/viewer'
import { buildDoorDraft, buildPlainDoorGeometry } from '@pascal-app/viewer/geometry'
import { Box3, type Group, Mesh, type Object3D, Vector3 } from 'three'
import { createBuiltinGeometryBuilder } from '../geometry'
import { resolveDoorGeometryDependenciesForNodes } from './plain-geometry'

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

describe('door plain geometry builder', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['hinged default', { doorType: 'hinged', width: 0.9, height: 2.1 }],
    [
      'hinged open + closer + casing',
      {
        doorType: 'hinged',
        width: 0.9,
        height: 2.1,
        swingAngle: Math.PI / 3,
        doorCloser: true,
        casingFaceA: true,
        casingFaceB: true,
        casingWidth: 0.08,
      },
    ],
    ['double doors open', { doorType: 'double', width: 1.6, height: 2.1, swingAngle: Math.PI / 4 }],
    [
      'french doors with sidelights & transom',
      {
        doorType: 'french',
        width: 1.5,
        height: 2.2,
        sidelightLeft: 0.35,
        sidelightRight: 0.35,
        transomHeight: 0.4,
      },
    ],
    ['pocket half open', { doorType: 'pocket', width: 0.9, height: 2.1, operationState: 0.5 }],
    ['barn open', { doorType: 'barn', width: 1.0, height: 2.1, operationState: 0.6 }],
    ['sliding glass', { doorType: 'sliding', width: 2.0, height: 2.1, operationState: 0.4 }],
    ['folding open', { doorType: 'folding', width: 1.8, height: 2.1, operationState: 0.5 }],
    [
      'garage sectional',
      { doorType: 'garage-sectional', width: 2.6, height: 2.2, operationState: 0.35 },
    ],
    ['garage rollup', { doorType: 'garage-rollup', width: 2.6, height: 2.2, operationState: 0.5 }],
    ['garage tiltup', { doorType: 'garage-tiltup', width: 2.6, height: 2.2, operationState: 0.4 }],
    [
      'arched door with panic bar',
      {
        doorType: 'hinged',
        width: 1.0,
        height: 2.2,
        openingShape: 'arch',
        archHeight: 0.35,
        panicBar: true,
        threshold: false,
      },
    ],
    [
      'rounded top paneled',
      {
        doorType: 'hinged',
        width: 0.95,
        height: 2.15,
        openingShape: 'rounded',
        cornerRadius: 0.25,
        segments: [
          {
            type: 'panel',
            heightRatio: 0.5,
            columnRatios: [0.5, 0.5],
            dividerThickness: 0.04,
            panelDepth: 0.01,
            panelInset: 0.04,
          },
          {
            type: 'panel',
            heightRatio: 0.5,
            columnRatios: [0.5, 0.5],
            dividerThickness: 0.04,
            panelDepth: 0.01,
            panelInset: 0.04,
          },
        ],
      },
    ],
    [
      'arched passage opening with casing',
      {
        openingKind: 'opening',
        openingShape: 'arch',
        archHeight: 0.35,
        width: 1.2,
        height: 2.1,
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
        thickness: 0.2,
        height: 2.8,
      })
      const node = DoorNode.parse({ parentId: wall.id, position: [3, 1.05, 0], ...overrides })
      const nodes = { [level.id]: level, [wall.id]: wall, [node.id]: node }
      const deps = resolveDoorGeometryDependenciesForNodes(node, nodes)

      const draft = buildDoorDraft(node, deps)
      const draftStats = measureTree(draft)

      const plain = buildPlainDoorGeometry({
        node,
        deps,
        detail: 'high',
        depsVersion: 'test',
      })
      validateGeometryResult(plain)

      // Structured clone + transferable round-trip (worker seam contract).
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
      // Merged plain output never exceeds draft mesh count and shrinks multi-part doors substantially.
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
      height: 2.8,
    })
    const base = DoorNode.parse({
      parentId: wall.id,
      doorType: 'hinged',
      width: 0.9,
      height: 2.1,
      position: [1, 1.05, 0],
      rotation: [0, 0, 0],
    })
    const hashOf = (node: DoorNode, wallThickness = 0.2) => {
      const hostedWall = { ...wall, thickness: wallThickness }
      const nodes = { [level.id]: level, [wall.id]: hostedWall, [node.id]: node }
      const deps = resolveDoorGeometryDependenciesForNodes(node, nodes)
      return buildPlainDoorGeometry({
        node,
        deps,
        detail: 'high',
        depsVersion: 'v1',
      }).geometryHash
    }

    const baseHash = hashOf(base)
    expect(baseHash.length).toBeGreaterThan(0)

    // Placement, name, visibility, and material slots/appearance MUST NOT change geometryHash.
    expect(
      hashOf({
        ...base,
        position: [5.5, 1.2, -3],
        rotation: [0, 1.5, 0],
        name: 'Front entry',
        visible: false,
        slots: { panel: 'library:preset-wood', frame: 'library:preset-metal' },
      }),
    ).toBe(baseHash)

    // Shape inputs MUST change geometryHash.
    const mutations: Array<[string, Partial<DoorNode>, number?]> = [
      ['width', { width: 1.0 }],
      ['height', { height: 2.3 }],
      ['doorType', { doorType: 'double' }],
      [
        'segments',
        {
          segments: [
            {
              type: 'glass',
              heightRatio: 0.6,
              columnRatios: [1],
              dividerThickness: 0.03,
              panelDepth: 0.01,
              panelInset: 0.04,
            },
            {
              type: 'panel',
              heightRatio: 0.4,
              columnRatios: [1],
              dividerThickness: 0.03,
              panelDepth: 0.01,
              panelInset: 0.04,
            },
          ],
        },
      ],
      ['swingDirection', { swingDirection: 'outward' }],
      ['hingesSide', { hingesSide: 'right' }],
      ['swingAngle', { swingAngle: 0.5 }],
      ['frameDepth', { frameDepth: 0.14 }],
      ['frameThickness', { frameThickness: 0.08 }],
      ['openingShape', { openingShape: 'arch', archHeight: 0.3 }],
      ['threshold', { threshold: false }],
      ['doorCloser', { doorCloser: true }],
      ['panicBar', { panicBar: true }],
      ['handleStyle', { handleStyle: 'knob' }],
      ['casingFaceA', { casingFaceA: true, casingWidth: 0.08 }],
      ['sidelightLeft', { sidelightLeft: 0.3 }],
      ['transomHeight', { transomHeight: 0.35 }],
      ['openingKind', { openingKind: 'opening' }],
      ['wallThickness', {}, 0.35],
    ]

    for (const [label, patch, wallThickness] of mutations) {
      const next = DoorNode.parse({ ...base, ...patch })
      expect(
        hashOf(next, wallThickness ?? 0.2),
        `expected ${label} to change geometryHash`,
      ).not.toBe(baseHash)
    }
  })

  test('glass slot stays transparent in both normal and clay modes', () => {
    const node = DoorNode.parse({
      doorType: 'french',
      width: 1.4,
      height: 2.1,
      segments: [
        {
          type: 'glass',
          heightRatio: 0.7,
          columnRatios: [1],
          dividerThickness: 0.03,
          panelDepth: 0.01,
          panelInset: 0.04,
        },
        {
          type: 'panel',
          heightRatio: 0.3,
          columnRatios: [1],
          dividerThickness: 0.03,
          panelDepth: 0.01,
          panelInset: 0.04,
        },
      ],
    })
    const result = buildPlainDoorGeometry({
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

  test('reveal parts stay non-paintable while casing parts expose casing-a and casing-b slots', () => {
    const level = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [6, 0],
      thickness: 0.2,
      height: 2.8,
    })
    const node = DoorNode.parse({
      parentId: wall.id,
      position: [3, 1.05, 0],
      doorType: 'pocket',
      width: 0.9,
      height: 2.1,
      casingFaceA: true,
      casingFaceB: true,
      casingWidth: 0.08,
    })
    const deps = resolveDoorGeometryDependenciesForNodes(node, {
      [level.id]: level,
      [wall.id]: wall,
      [node.id]: node,
    })
    const result = buildPlainDoorGeometry({
      node,
      deps,
      detail: 'high',
      depsVersion: 'v1',
    })
    const obj = plainGeometryToObject3D(result, node.id) as Group
    let revealCount = 0
    const casingSlots = new Set<string>()
    obj.traverse((child) => {
      if (!(child instanceof Mesh)) return
      if (child.name === 'opening-casing') {
        casingSlots.add(child.userData.slotId)
      } else if (child.userData.slotId == null) {
        revealCount += 1
      }
    })
    expect(revealCount).toBeGreaterThan(0)
    expect(casingSlots).toEqual(new Set(['casing-a', 'casing-b']))
    disposeObject3DResources(obj)
  })

  test('builtin geometry builder resolves wall-hosted door dependencies', () => {
    const level = LevelNode.parse({})
    const wall = WallNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [4, 0],
      thickness: 0.28,
      height: 2.8,
    })
    const door = DoorNode.parse({
      parentId: wall.id,
      position: [2, 1.05, 0],
      width: 0.9,
      height: 2.1,
    })
    const nodes = { [level.id]: level, [wall.id]: wall, [door.id]: door }
    const deps = resolveDoorGeometryDependenciesForNodes(door, nodes)
    expect(deps.wallThickness).toBeCloseTo(0.28, 6)

    const builder = createBuiltinGeometryBuilder(nodes)
    const built = builder(door)
    expect(built).not.toBeNull()
    expect(built!.parts.length).toBeGreaterThan(0)
    validateGeometryResult(built!)
  })
})
