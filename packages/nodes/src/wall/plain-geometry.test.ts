import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  calculateLevelMiters,
  DoorNode,
  LevelNode,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import {
  collectGeometryTransferables,
  geometryBounds,
  validateGeometryResult,
} from '@pascal-app/core/geometry'
import { clearMaterialCache } from '@pascal-app/viewer'
import {
  applyWorldPlanarWallUVs,
  generateExtrudedWall,
  WALL_UV_UNIT_SCALE,
  WALL_UV_Y_AXIS,
} from '@pascal-app/viewer/geometry'
import { type Box3, Matrix4, Quaternion, Vector3 } from 'three'
import { createBuiltinGeometryBuilder } from '../geometry'
import { buildCurtainWallGeometry } from './curtain-wall-geometry'
import { getCurtainAwareWallMaterials } from './curtain-wall-materials'
import { buildPlainWallGeometry, buildWallPlainInput } from './plain-geometry'
import { buildRailingWallGeometry } from './railing-wall-geometry'

function boundsOf(geometry: { computeBoundingBox(): void; boundingBox: Box3 | null }) {
  geometry.computeBoundingBox()
  const box = geometry.boundingBox!
  return [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z] as const
}

function triangleCountOf(result: ReturnType<typeof buildPlainWallGeometry>): number {
  return result.parts.reduce(
    (sum, part) => sum + (part.indices ? part.indices.length / 3 : part.positions.length / 9),
    0,
  )
}

describe('wall plain geometry', () => {
  test('standard mitered wall with door and window CSG cuts matches generateExtrudedWall and is cloneable', () => {
    const level = LevelNode.parse({ height: 2.8 })
    const wallA = WallNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [6, 0],
      height: 2.8,
      thickness: 0.2,
    })
    const wallB = WallNode.parse({
      parentId: level.id,
      start: [6, 0],
      end: [6, 5],
      height: 2.8,
      thickness: 0.2,
    })
    const door = DoorNode.parse({
      parentId: wallA.id,
      wallId: wallA.id,
      position: [1.5, 1.05, 0],
      width: 0.9,
      height: 2.1,
    })
    const win = WindowNode.parse({
      parentId: wallA.id,
      wallId: wallA.id,
      position: [4.2, 1.5, 0],
      width: 1.2,
      height: 1.1,
    })
    wallA.children = [door.id, win.id]
    level.children = [wallA.id, wallB.id]
    const nodes = Object.fromEntries(
      [level, wallA, wallB, door, win].map((n) => [n.id, n]),
    ) as Record<AnyNodeId, AnyNode>

    const result = buildPlainWallGeometry(buildWallPlainInput(wallA, nodes))
    expect(() => validateGeometryResult(result)).not.toThrow()
    expect(result.parts.length).toBeGreaterThanOrEqual(3)

    // StructuredClone + transferables round-trip cleanly.
    const cloned = structuredClone(result)
    expect(() => validateGeometryResult(cloned)).not.toThrow()
    expect(collectGeometryTransferables(cloned).length).toBeGreaterThan(0)

    // Exact bounds & triangle parity vs direct generateExtrudedWall + applyWorldPlanarWallUVs.
    const miters = calculateLevelMiters([wallA, wallB])
    const directRaw = generateExtrudedWall(
      wallA,
      [door, win],
      miters,
      0,
      0,
      [{ start: 0, end: 1, elevation: 0 }],
      2.8,
      undefined,
      undefined,
      undefined,
      nodes,
    )
    const angle = Math.atan2(wallA.end[1] - wallA.start[1], wallA.end[0] - wallA.start[0])
    const worldMatrix = new Matrix4().compose(
      new Vector3(wallA.start[0], 0, wallA.start[1]),
      new Quaternion().setFromAxisAngle(WALL_UV_Y_AXIS, -angle),
      WALL_UV_UNIT_SCALE,
    )
    const direct = applyWorldPlanarWallUVs(directRaw, worldMatrix)
    try {
      const expectedBounds = boundsOf(direct)
      const actualBounds = geometryBounds(result.parts)
      for (let i = 0; i < 6; i += 1) {
        expect(actualBounds[i]).toBeCloseTo(expectedBounds[i]!, 5)
      }
      expect(triangleCountOf(result)).toBe(direct.getAttribute('position').count / 3)
    } finally {
      direct.dispose()
    }
  })

  test('curved, curtain, and railing walls match direct builders and preserve glazing metadata', () => {
    const level = LevelNode.parse({ height: 3.0 })
    const curved = WallNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [5, 0],
      height: 3.0,
      thickness: 0.2,
      curveOffset: 1.1,
    })
    const curtain = WallNode.parse({
      parentId: level.id,
      start: [0, 4],
      end: [6, 4],
      height: 3.0,
      thickness: 0.15,
      wallType: 'curtain',
      curtainWall: { spandrel: 'bottom' },
    })
    const railing = WallNode.parse({
      parentId: level.id,
      start: [0, 8],
      end: [4, 8],
      height: 1.05,
      thickness: 0.1,
      wallType: 'railing',
    })
    level.children = [curved.id, curtain.id, railing.id]
    const nodes = Object.fromEntries(
      [level, curved, curtain, railing].map((n) => [n.id, n]),
    ) as Record<AnyNodeId, AnyNode>

    // Curved wall
    const curvedPlain = buildPlainWallGeometry(buildWallPlainInput(curved, nodes))
    expect(() => validateGeometryResult(curvedPlain)).not.toThrow()
    expect(curvedPlain.bounds[5] - curvedPlain.bounds[2]).toBeGreaterThan(1.0)

    // Curtain wall: frame + transparent glazing (occluder=false) + spandrel solid
    const curtainPlain = buildPlainWallGeometry(buildWallPlainInput(curtain, nodes))
    expect(() => validateGeometryResult(curtainPlain)).not.toThrow()
    const glassSlot = curtainPlain.materialSlots.find((s) => s.slotId === 'curtain-glass')
    expect(glassSlot?.surfaceRole).toBe('glazing')
    expect(glassSlot?.shader).toBe('glass')
    expect(glassSlot?.default?.transparent).toBe(true)
    const glassPart = curtainPlain.parts.find((p) => p.materialSlot === 'curtain-glass')
    expect(glassPart?.occluder).toBe(false)
    expect(glassPart?.castShadow).toBe(false)
    const directCurtain = buildCurtainWallGeometry(
      curtain,
      generateExtrudedWall(curtain, [], calculateLevelMiters([curtain]), 0, 0, undefined, 3.0),
    )
    try {
      const expected = boundsOf(directCurtain)
      for (let i = 0; i < 6; i += 1) {
        expect(curtainPlain.bounds[i]).toBeCloseTo(expected[i]!, 4)
      }
    } finally {
      directCurtain.dispose()
    }

    // Railing wall
    const railingPlain = buildPlainWallGeometry(buildWallPlainInput(railing, nodes))
    expect(() => validateGeometryResult(railingPlain)).not.toThrow()
    const directRailing = buildRailingWallGeometry(railing, [], [curved, curtain, railing])
    try {
      const expected = boundsOf(directRailing)
      for (let i = 0; i < 6; i += 1) {
        expect(railingPlain.bounds[i]).toBeCloseTo(expected[i]!, 5)
      }
    } finally {
      directRailing.dispose()
    }

    // Builtin headless geometry builder resolves all three wall variants.
    const builtin = createBuiltinGeometryBuilder(nodes)
    expect(builtin(curved)?.parts.length).toBeGreaterThan(0)
    expect(builtin(curtain)?.parts.length).toBeGreaterThan(0)
    expect(builtin(railing)?.parts.length).toBeGreaterThan(0)
  })

  test('geometryHash excludes appearance/name/visibility and tracks shape, miter, and cutout inputs', () => {
    const level = LevelNode.parse({ height: 2.8 })
    const wall = WallNode.parse({
      parentId: level.id,
      start: [0, 0],
      end: [5, 0],
      height: 2.8,
      thickness: 0.2,
    })
    level.children = [wall.id]
    const baseNodes = { [level.id]: level, [wall.id]: wall } as Record<AnyNodeId, AnyNode>

    const base = buildPlainWallGeometry(buildWallPlainInput(wall, baseNodes))

    // Appearance-only / metadata-only edits keep the exact same geometryHash.
    const restyled = WallNode.parse({
      ...wall,
      name: 'Renamed Wall',
      visible: false,
      slots: { a: 'library:preset-brick', b: 'library:preset-plaster' },
      frontSide: 'exterior',
      backSide: 'interior',
    })
    const restyledResult = buildPlainWallGeometry(
      buildWallPlainInput(restyled, { ...baseNodes, [wall.id]: restyled }),
    )
    expect(restyledResult.geometryHash).toBe(base.geometryHash)

    // Shape edits change geometryHash.
    const thicker = WallNode.parse({ ...wall, thickness: 0.35 })
    expect(
      buildPlainWallGeometry(buildWallPlainInput(thicker, { ...baseNodes, [wall.id]: thicker }))
        .geometryHash,
    ).not.toBe(base.geometryHash)

    const curved = WallNode.parse({ ...wall, curveOffset: 0.6 })
    expect(
      buildPlainWallGeometry(buildWallPlainInput(curved, { ...baseNodes, [wall.id]: curved }))
        .geometryHash,
    ).not.toBe(base.geometryHash)

    // Adding a hosted window cutout changes geometryHash.
    const win = WindowNode.parse({
      parentId: wall.id,
      wallId: wall.id,
      position: [2.5, 1.4, 0],
      width: 1.2,
      height: 1.0,
    })
    const withWinWall = { ...wall, children: [win.id] }
    const withWinNodes = {
      [level.id]: level,
      [wall.id]: withWinWall,
      [win.id]: win,
    } as Record<AnyNodeId, AnyNode>
    expect(
      buildPlainWallGeometry(buildWallPlainInput(withWinWall, withWinNodes)).geometryHash,
    ).not.toBe(base.geometryHash)

    // Adding an adjacent mitered wall changes geometryHash.
    const neighbor = WallNode.parse({
      parentId: level.id,
      start: [5, 0],
      end: [5, 4],
      height: 2.8,
      thickness: 0.2,
    })
    const miteredNodes = {
      [level.id]: { ...level, children: [wall.id, neighbor.id] },
      [wall.id]: wall,
      [neighbor.id]: neighbor,
    } as Record<AnyNodeId, AnyNode>
    expect(buildPlainWallGeometry(buildWallPlainInput(wall, miteredNodes)).geometryHash).not.toBe(
      base.geometryHash,
    )
  })

  test('curtain wall glass stays transparent in clay mode and wall material cache cleans up', () => {
    const curtain = WallNode.parse({
      start: [0, 0],
      end: [4, 0],
      wallType: 'curtain',
    })
    const normal = getCurtainAwareWallMaterials(curtain, 'rendered', true, 'clay')
    expect(normal.visible[1]?.transparent).toBe(true)
    expect(normal.visible[1]?.depthWrite).toBe(false)

    const clay = getCurtainAwareWallMaterials(curtain, 'rendered', false, 'clay')
    expect(clay.visible[1]?.transparent).toBe(true)
    expect(clay.visible[1]?.depthWrite).toBe(false)
    expect(clay.visible[0]?.transparent).toBe(false)

    // Clearing the global material cache invalidates wallMaterialCache cleanly.
    clearMaterialCache()
    const afterClear = getCurtainAwareWallMaterials(curtain, 'rendered', true, 'clay')
    expect(afterClear).not.toBe(normal)
    expect(afterClear.visible[1]?.transparent).toBe(true)
  })
})
