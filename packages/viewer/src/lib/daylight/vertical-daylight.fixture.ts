import { Box3, BoxGeometry, Group, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import type { RoomSceneInput, RoomZone } from './rooms'

const material = new MeshBasicMaterial()
type Point = [number, number, number]

/** A box from its lowest to its highest corner. */
export function block(min: Point, max: Point) {
  const size = max.map((v, i) => v - min[i]!) as Point
  const mesh = new Mesh(new BoxGeometry(...size), material)
  mesh.position.set(...(min.map((v, i) => v + size[i]! / 2) as Point))
  mesh.updateMatrixWorld(true)
  return mesh
}

export const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
  [x0, z0],
  [x1, z0],
  [x1, z1],
  [x0, z1],
]

const input = (levels: number[], zones: RoomZone[], top: Point): RoomSceneInput => ({
  bounds: new Box3(new Vector3(), new Vector3(...top)),
  levels: levels.map((y) => ({ y, building: 0 })),
  zones,
  covers: [],
  walls: [],
  openings: [],
  lamps: [],
  virtualLampsOn: false,
})

/** A wall in the plane z = `z`, solid but for one glazed window. */
function windowWall(
  scene: RoomSceneInput,
  levelIndex: number,
  z: number,
  [x0, y0, x1, y1]: [number, number, number, number],
  [u0, v0, u1, v1]: [number, number, number, number],
) {
  for (const [a, b, c, d] of [
    [x0, y0, x1, v0],
    [x0, v1, x1, y1],
    [x0, v0, u0, v1],
    [u1, v0, x1, v1],
  ] as const)
    if (c - a > 1e-6 && d - b > 1e-6)
      scene.walls.push({ object: block([a, b, z - 0.15], [c, d, z + 0.15]), levelIndex })
  const glass = block([u0, v0, z - 0.01], [u1, v1, z + 0.01])
  glass.userData.slotId = 'glass'
  const object = new Group()
  object.add(glass)
  object.updateMatrixWorld(true)
  scene.openings.push({ object, kind: 'window', id: `window-${scene.openings.length}` })
}

/**
 * A nave 30 × 12 m and 33 m high, drawn as one zone per storey with no floor between them. Piers
 * part it from an aisle on each side, 6 m wide; the aisles have windows, the nave has only those of
 * its clerestory, 22 m up.
 */
export function cathedral({ aisleWindows = true, storeyZones = true, group = false } = {}) {
  const shared = group ? { group: 'ground' } : {}
  const scene = input(
    [0, 11, 22],
    [
      { id: 'nave', levelIndex: 0, polygon: rect(0, 6, 30, 18), ...shared },
      { id: 'north', levelIndex: 0, polygon: rect(0, 0, 30, 6), ...shared },
      { id: 'south', levelIndex: 0, polygon: rect(0, 18, 30, 24), ...shared },
      { id: 'north gallery', levelIndex: 1, polygon: rect(0, 0, 30, 6) },
      { id: 'south gallery', levelIndex: 1, polygon: rect(0, 18, 30, 24) },
    ],
    [30, 33, 24],
  )
  if (storeyZones)
    scene.zones.push(
      { id: 'nave 1', levelIndex: 1, polygon: rect(0, 6, 30, 18) },
      { id: 'nave 2', levelIndex: 2, polygon: rect(0, 6, 30, 18) },
    )
  scene.covers.push(
    { object: block([0, 33, 5.7], [30, 33.4, 18.3]), kind: 'roof' },
    ...[0, 18].flatMap((z) => [
      { object: block([0, 10.7, z], [30, 11, z + 6]), kind: 'slab' as const, levelIndex: 1 },
      { object: block([0, 21.7, z], [30, 22, z + 6]), kind: 'roof' as const },
    ]),
  )
  for (const [levelIndex, y0, y1, z0, z1] of [
    [0, 0, 11, 0, 24],
    [1, 11, 22, 0, 24],
    [2, 22, 33, 6, 18],
  ] as const)
    for (const x of [0, 30])
      scene.walls.push({ object: block([x - 0.15, y0, z0], [x + 0.15, y1, z1]), levelIndex })
  for (let x = 0; x < 30; x += 6)
    for (const [aisle, clerestory] of [
      [0, 6],
      [24, 18],
    ] as const) {
      if (aisleWindows) windowWall(scene, 0, aisle, [x, 0, x + 6, 11], [x + 2, 2, x + 4, 8])
      else
        scene.walls.push({
          object: block([x, 0, aisle - 0.15], [x + 6, 11, aisle + 0.15]),
          levelIndex: 0,
        })
      scene.walls.push({
        object: block([x, 11, aisle - 0.15], [x + 6, 22, aisle + 0.15]),
        levelIndex: 1,
      })
      windowWall(scene, 2, clerestory, [x, 22, x + 6, 33], [x + 1, 23.5, x + 5, 31.5])
      if (x > 0)
        for (const [levelIndex, y] of [
          [0, 0],
          [1, 11],
        ] as const)
          scene.walls.push({
            object: block([x - 0.4, y, clerestory - 0.4], [x + 0.4, y + 11, clerestory + 0.4]),
            levelIndex,
          })
    }
  return scene
}

/**
 * Two storeys of 3 m, 10 × 8 m in plan. The upper one has the windows, the floor between them a
 * hole `hole` m wide over its full depth. A pantry beside the lower storey has none of either.
 */
export function atrium(hole: number) {
  const scene = input(
    [0, 3],
    [
      { id: 'hall', levelIndex: 0, polygon: rect(0, 0, 10, 8) },
      { id: 'pantry', levelIndex: 0, polygon: rect(10, 0, 14, 8) },
      { id: 'gallery', levelIndex: 1, polygon: rect(0, 0, 10, 8) },
    ],
    [14, 6, 8],
  )
  scene.covers.push(
    { object: block([-0.2, 6, -0.2], [10.2, 6.3, 8.2]), kind: 'roof' },
    { object: block([10, 2.8, -0.2], [14.2, 3, 8.2]), kind: 'slab', levelIndex: 1 },
  )
  if (hole < 10)
    scene.covers.push({
      object: block([-0.2, 2.8, -0.2], [10 - hole, 3, 8.2]),
      kind: 'slab',
      levelIndex: 1,
    })
  const wall = (levelIndex: number, min: Point, max: Point) =>
    scene.walls.push({ object: block(min, max), levelIndex })
  wall(0, [-0.15, 0, 0], [0.15, 3, 8])
  wall(0, [9.85, 0, 0], [10.15, 3, 8])
  wall(0, [13.85, 0, 0], [14.15, 3, 8])
  wall(0, [0, 0, -0.15], [14, 3, 0.15])
  wall(0, [0, 0, 7.85], [14, 3, 8.15])
  wall(1, [-0.15, 3, 0], [0.15, 6, 8])
  wall(1, [9.85, 3, 0], [10.15, 6, 8])
  windowWall(scene, 1, 0, [0, 3, 10, 6], [1, 3.8, 9, 5.6])
  windowWall(scene, 1, 8, [0, 3, 10, 6], [1, 3.8, 9, 5.6])
  return scene
}
