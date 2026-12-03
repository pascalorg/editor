import { describe, expect, test } from 'bun:test'
import { RoofSegmentNode, SKYLIGHT_TYPE_PRESETS, SkylightNode } from '@pascal-app/core'
import {
  cloneGeometryResult,
  collectGeometryTransferables,
  type JsonValue,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { buildPlainSkylightGeometry, skylightSegmentLocalPose } from './plain-geometry'

describe('buildPlainSkylightGeometry', () => {
  for (const skylightType of ['flat', 'walk-on', 'lantern', 'opening', 'sliding'] as const) {
    test(`builds valid plain frame and glass buffers for ${skylightType} skylight`, () => {
      const preset = SKYLIGHT_TYPE_PRESETS[skylightType]
      const node = SkylightNode.parse({
        skylightType,
        width: preset.width,
        height: preset.height,
        frameThickness: preset.frameThickness,
        frameDepth: preset.frameDepth,
        glassThickness: preset.glassThickness,
        curb: preset.curb,
        curbHeight: preset.curbHeight,
        lanternHeight: preset.lanternHeight,
        lanternTopScale: skylightType === 'lantern' ? 0.25 : preset.lanternTopScale,
        openingAngle: preset.openingAngle,
        operationState: preset.operationState,
        motorHousing: skylightType === 'opening',
        slideDirection: preset.slideDirection,
      })

      const result = buildPlainSkylightGeometry({
        node,
        deps: {},
        detail: 'high',
        depsVersion: 'test',
      })

      validateGeometryResult(result)
      expect(result.parts.length).toBe(2)
      const slots = new Set(result.parts.map((part) => part.materialSlot))
      expect(slots.has('frame')).toBe(true)
      expect(slots.has('glass')).toBe(true)
      const glass = result.parts.find((part) => part.materialSlot === 'glass')!
      expect(glass.occluder).toBe(false)
      expect(glass.side).toBe('double')

      const clone = cloneGeometryResult(result)
      expect(structuredClone(clone, { transfer: collectGeometryTransferables(clone) })).toEqual(
        result,
      )
    })
  }

  test('opening skylight lifts glass and frame higher when open than when closed', () => {
    const closed = buildPlainSkylightGeometry({
      node: SkylightNode.parse({
        skylightType: 'opening',
        openingAngle: Math.PI / 6,
        operationState: 0,
      }),
      deps: {},
      detail: 'high',
      depsVersion: 'test',
    })
    const open = buildPlainSkylightGeometry({
      node: SkylightNode.parse({
        skylightType: 'opening',
        openingAngle: Math.PI / 6,
        operationState: 1,
      }),
      deps: {},
      detail: 'high',
      depsVersion: 'test',
    })

    expect(open.bounds[4]).toBeGreaterThan(closed.bounds[4] + 0.3)
    expect(open.geometryHash).not.toBe(closed.geometryHash)
  })

  test('geometryHash excludes placement, appearance, id, and depsVersion', () => {
    const base = SkylightNode.parse({
      skylightType: 'flat',
      position: [0, 0, 0],
      rotation: 0,
    })
    const movedAndPainted = SkylightNode.parse({
      skylightType: 'flat',
      position: [3, 2, -1],
      rotation: 0.7,
      materialPreset: 'library:dark-metal',
      glassMaterialPreset: 'library:tinted-glass',
    })

    const a = buildPlainSkylightGeometry({
      node: base,
      deps: {},
      detail: 'high',
      depsVersion: 'v1',
    })
    const b = buildPlainSkylightGeometry({
      node: movedAndPainted,
      deps: {},
      detail: 'high',
      depsVersion: 'v2',
    })

    expect(a.geometryHash).toBe(b.geometryHash)
  })

  test('computes slope-aligned segment local pose and clips to trimmed roof segment', () => {
    const segment = RoofSegmentNode.parse({
      width: 6,
      depth: 6,
      pitch: 30,
      wallHeight: 0.4,
      trim: { left: 1.5 },
    })
    const node = SkylightNode.parse({
      roofSegmentId: segment.id,
      position: [0, 0, 1.2],
    })
    const pose = skylightSegmentLocalPose(node, segment)
    expect(pose.position[1]).toBeGreaterThan(0.5)

    const result = buildPlainSkylightGeometry({
      node,
      deps: { segment: segment as unknown as JsonValue },
      detail: 'high',
      depsVersion: 'test',
    })
    validateGeometryResult(result)
    expect(result.parts.length).toBeGreaterThan(0)
  })
})
