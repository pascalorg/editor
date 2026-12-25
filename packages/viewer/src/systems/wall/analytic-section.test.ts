// @ts-expect-error — bun:test is provided by the Bun runtime.
import { expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  DoorNode,
  getOpeningWallCut,
  LevelNode,
  roomWallInputs,
  WallNode,
  wallSupportForNodes,
} from '@pascal-app/core'
import { Mesh, MeshBasicMaterial, Raycaster, Vector3 } from 'three'
import { documentWallBlocks } from '../../lib/daylight/document-walls'
import { generateExtrudedWall } from './wall-geometry'

test('analytic wall and door span match childless extrusion and cut geometry at the jambs and lintel', () => {
  const level = LevelNode.parse({ id: 'level_base', height: 3, children: ['wall_main'] })
  const door = DoorNode.parse({
    id: 'door_main',
    wallId: 'wall_main',
    parentId: 'wall_main',
    position: [1.7, 1.05, 0],
    height: 2.1,
    width: 0.9,
  })
  for (const hasDoor of [false, true]) {
    const wall = WallNode.parse({
      id: 'wall_main',
      parentId: level.id,
      start: [0, 0],
      end: [5, 0],
      thickness: 0.2,
      height: 3,
      children: hasDoor ? [door.id] : [],
    })
    const nodes = { [level.id]: level, [wall.id]: wall, ...(hasDoor ? { [door.id]: door } : {}) }
    const analytic = roomWallInputs(nodes, level.id).map((w) => ({ ...w, levelIndex: 0 }))
    expect(analytic).toHaveLength(1)
    expect(analytic[0]!.openings).toHaveLength(hasDoor ? 1 : 0)
    const miters = calculateLevelMiters([wall])
    const support = wallSupportForNodes(wall, nodes)
    const cut = getOpeningWallCut(wall, door, nodes, support, miters)
    const geometry = generateExtrudedWall(
      wall,
      hasDoor ? [door] : [],
      miters,
      0,
      0,
      undefined,
      3,
      undefined,
      undefined,
      undefined,
      nodes,
      'repaired',
      3,
      { openings: { [door.id]: cut }, corners: {}, cutters: {} },
    )
    const mesh = new Mesh(geometry, new MeshBasicMaterial())
    for (const x of [-0.01, 0.01, 1.24, 1.26, 1.7, 2.14, 2.16, 4.99, 5.01])
      for (const y of [0.01, 1.5, 2.09, 2.11, 2.99, 3.01]) {
        const ray = new Raycaster(new Vector3(x, y, 2), new Vector3(0, 0, -1), 0, 4)
        const blocked = ray.intersectObject(mesh, false).length > 0
        expect(documentWallBlocks(ray, analytic, [])).toBe(blocked)
        if (x === 1.7 && y === 1.5) expect(blocked).toBe(!hasDoor)
      }
    geometry.dispose()
    mesh.material.dispose()
  }
})
