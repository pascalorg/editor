import { describe, expect, test } from 'bun:test'
import { BuildingNode, ElevatorNode, LevelNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import {
  buildPlainElevatorGeometry,
  resolveElevatorGeometryDependenciesForNodes,
} from './plain-geometry'

describe('buildPlainElevatorGeometry', () => {
  test('builds shaft, cab, doors, and multi-level landings from building levels', () => {
    const building = BuildingNode.parse({})
    const ground = LevelNode.parse({ parentId: building.id, level: 0, height: 3.0 })
    const upper = LevelNode.parse({ parentId: building.id, level: 1, height: 3.0 })
    const elevator = ElevatorNode.parse({
      parentId: building.id,
      fromLevelId: ground.id,
      toLevelId: upper.id,
      shaftStyle: 'solid',
      doorStyle: 'center-opening',
      doorPanelStyle: 'glass-frame',
    })
    building.children = [ground.id, upper.id, elevator.id]

    const nodes = Object.fromEntries([building, ground, upper, elevator].map((n) => [n.id, n]))
    const deps = resolveElevatorGeometryDependenciesForNodes(elevator, nodes)
    const result = buildPlainElevatorGeometry({
      node: elevator,
      deps,
      detail: 'high',
      depsVersion: 'test',
    })

    validateGeometryResult(result)
    const slotIds = new Set(result.parts.map((part) => part.materialSlot))
    expect(slotIds.has('shaft')).toBe(true)
    expect(slotIds.has('cab')).toBe(true)
    expect(slotIds.has('doors')).toBe(true)
    expect(slotIds.has('glass')).toBe(true)
    expect(slotIds.has('panel')).toBe(true)
    // Two 3m storeys -> shaft spans ~6m vertically
    expect(result.bounds[4] - result.bounds[1]).toBeCloseTo(6.0, 1)

    const clone = cloneGeometryResult(result)
    expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(
      result,
    )
  })

  test('expresses legacy level-parented elevator elevations relative to the parent level', () => {
    const building = BuildingNode.parse({})
    const ground = LevelNode.parse({ parentId: building.id, level: 0, height: 3.0 })
    const upper = LevelNode.parse({ parentId: building.id, level: 1, height: 3.0 })
    const legacyElevator = ElevatorNode.parse({
      parentId: upper.id,
      fromLevelId: ground.id,
      toLevelId: upper.id,
    })
    upper.children = [legacyElevator.id]
    building.children = [ground.id, upper.id]

    const nodes = Object.fromEntries(
      [building, ground, upper, legacyElevator].map((n) => [n.id, n]),
    )
    const deps = resolveElevatorGeometryDependenciesForNodes(legacyElevator, nodes)
    expect(deps.shaftBaseY).toBeCloseTo(-3.0, 5)
    expect(deps.defaultEntryBaseY).toBeCloseTo(-3.0, 5)
    expect(deps.entries?.map((entry) => entry.baseY)).toEqual([-3.0, 0])
    expect(deps.totalHeight).toBeCloseTo(6.0, 5)

    const result = buildPlainElevatorGeometry({
      node: legacyElevator,
      deps,
      detail: 'high',
      depsVersion: 'test',
    })
    validateGeometryResult(result)
    // In upper-level local coordinates (baseY = 3), Y spans -3..3 so world Y spans 0..6
    expect(result.bounds[1]).toBeCloseTo(-3.0, 2)
    expect(result.bounds[4]).toBeCloseTo(3.0, 2)
  })

  test('builds standalone elevator without a building and supports glass shaft and solid/segmented doors', () => {
    for (const doorPanelStyle of ['glass-frame', 'solid-panel', 'segmented-panel'] as const) {
      const node = ElevatorNode.parse({
        shaftStyle: 'glass',
        doorStyle: 'single-left',
        doorPanelStyle,
      })
      const result = buildPlainElevatorGeometry({
        node,
        deps: {},
        detail: 'high',
        depsVersion: 'test',
      })
      validateGeometryResult(result)
      expect(result.parts.length).toBeGreaterThan(0)
      const glassPart = result.parts.find((part) => part.materialSlot === 'glass')
      expect(glassPart).toBeDefined()
      expect(glassPart!.occluder).toBe(false)
    }
  })

  test('geometryHash excludes placement, slot paints, id, and depsVersion', () => {
    const aNode = ElevatorNode.parse({ position: [0, 0, 0], rotation: 0 })
    const bNode = ElevatorNode.parse({
      position: [5, 0, -2],
      rotation: Math.PI / 2,
      slots: { shaft: '#445566', doors: '#112233' },
    })
    const a = buildPlainElevatorGeometry({
      node: aNode,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const b = buildPlainElevatorGeometry({
      node: bNode,
      deps: {},
      detail: 'high',
      depsVersion: 'v2',
    })
    expect(a.geometryHash).toBe(b.geometryHash)
  })
})
