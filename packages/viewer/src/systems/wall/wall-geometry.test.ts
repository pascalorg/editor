import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  buildWallFinishLayout,
  calculateLevelMiters,
  computeWallSlabSupport,
  getLevelElevations,
  getWallPlaneTop,
  LevelNode,
  SlabNode,
  WallNode,
  ZoneNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import { generateExtrudedWall } from './wall-geometry'

const rectangle = (x0: number, z0: number, x1: number, z1: number): Array<[number, number]> => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

/** The Notre-Dame joint: a floored tower at z < 0 beside an open nave, under one façade at x = 0. */
function stack(slabs: Array<Parameters<typeof SlabNode.parse>[0]>, upperStart = 0) {
  const lower = LevelNode.parse({ id: 'level_1', parentId: 'building_1', level: 1, height: 9 })
  const upper = LevelNode.parse({ id: 'level_2', parentId: 'building_1', level: 2, height: 13.5 })
  const walls = [lower, upper].map((level) =>
    WallNode.parse({
      id: `wall_${level.level}`,
      parentId: level.id,
      start: [0, level.level === 2 ? upperStart : 0],
      end: [0, 15],
      thickness: 1.2,
    }),
  )
  const plates = slabs.map((slab, i) =>
    SlabNode.parse({ id: `slab_${i}`, parentId: upper.id, ...slab }),
  )
  const nave = ZoneNode.parse({
    id: 'zone_nave',
    name: 'Nave',
    parentId: upper.id,
    spaceRole: 'room',
    hasFloor: false,
    polygon: rectangle(0, 0, 14, 15),
  })
  lower.children = [walls[0]!.id]
  upper.children = [walls[1]!.id, nave.id, ...plates.map((plate) => plate.id)]
  const building = BuildingNode.parse({ id: 'building_1', children: [lower.id, upper.id] })
  const nodes = Object.fromEntries(
    [building, lower, upper, nave, ...walls, ...plates].map((node) => [node.id, node]),
  ) as Record<AnyNodeId, AnyNode>
  const meshes = walls.map((wall) => {
    const levelId = wall.parentId as AnyNodeId
    const support = computeWallSlabSupport(
      wall,
      levelId === upper.id ? plates : [],
      [wall],
      undefined,
      undefined,
      0,
      nodes,
    )
    const mesh = new THREE.Mesh(
      generateExtrudedWall(
        wall,
        [],
        calculateLevelMiters([wall]),
        support.elevation,
        support.baseElevation,
        support.baseSegments,
        getWallPlaneTop(wall, levelId, nodes),
        undefined,
        support.faceDatum,
        buildWallFinishLayout(wall, []),
        nodes,
      ),
      new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }),
    )
    const base = getLevelElevations(nodes).get(levelId)!.baseY + support.elevation
    mesh.position.set(0, base, wall.start[1])
    mesh.rotation.y = -Math.PI / 2
    mesh.updateMatrixWorld()
    return mesh
  })
  const y = getLevelElevations(nodes).get(upper.id)!.baseY
  return { meshes, plane: y, bounds: meshes.map((mesh) => new THREE.Box3().setFromObject(mesh)) }
}

/** Heights around the joint where a level ray crosses the façade at station `z` and meets no wall. */
function openHeights({ meshes, plane }: ReturnType<typeof stack>, z: number): number[] {
  const open: number[] = []
  for (let mm = -350; mm <= 100; mm += 7) {
    const ray = new THREE.Raycaster(
      new THREE.Vector3(5, plane + mm / 1000 + 0.0005, z),
      new THREE.Vector3(-1, 0, 0),
    )
    if (ray.intersectObjects(meshes).length === 0) open.push(mm)
  }
  return open
}

describe('storey joint between stacked walls', () => {
  const tower = {
    boundary: 'auto' as const,
    plateRole: 'base' as const,
    polygon: rectangle(-0.6, -14, 14, 0),
    elevation: 0.05,
    thickness: 0.05,
  }

  test('has no gap over an open void beside a 5 cm floor plate', () => {
    const joint = stack([tower])
    expect(joint.bounds[0]!.max.y).toBeCloseTo(9, 5)
    expect(joint.bounds[1]!.min.y).toBeCloseTo(9, 5)
    for (const z of [0.5, 4, 7.5, 11, 14.5]) expect(openHeights(joint, z)).toEqual([])
  })

  test('has no gap beside a slab above that covers one end of the wall', () => {
    const roof = { polygon: rectangle(-14, -1, 14, 5), elevation: 0, thickness: 0.3 }
    const joint = stack([tower, roof])
    for (const z of [5.5, 8, 14.5]) expect(openHeights(joint, z)).toEqual([])
    // The slab keeps its own bearing: the wall below still stops at its underside.
    expect(openHeights(joint, 2).length).toBeGreaterThan(30)
    expect(openHeights(joint, 2).every((mm) => mm >= -301 && mm < 0)).toBe(true)
  })

  test('has no gap beside a slab above that only touches the wall face', () => {
    const terrace = {
      boundary: 'auto' as const,
      polygon: rectangle(0.6, 0, 14, 15),
      elevation: 0,
      thickness: 0.3,
    }
    const joint = stack([tower, terrace])
    for (const z of [0.5, 7.5, 14.5]) expect(openHeights(joint, z)).toEqual([])
  })

  test('raises only the stretch an upper wall stands on, not the rest of the open run', () => {
    const roof = { polygon: rectangle(-14, -1, 14, 5), elevation: 0, thickness: 0.3 }
    const joint = stack([roof], 12)
    for (const z of [12.2, 13.5, 14.8]) expect(openHeights(joint, z)).toEqual([])
    // Past the slab and short of the upper wall, the top stays where the slab above put it.
    for (const z of [5.5, 9, 11.8]) {
      const open = openHeights(joint, z)
      expect(open[0]).toBeLessThan(-290)
      expect(open.at(-1)).toBeGreaterThan(90)
    }
  })

  test('leaves the wall low where no wall stands on it', () => {
    const roof = { polygon: rectangle(-14, -1, 14, 5), elevation: 0, thickness: 0.3 }
    expect(stack([roof], 20).bounds[0]!.max.y).toBeCloseTo(8.7, 5)
  })
})
