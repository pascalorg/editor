import { Box3, BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js'
import type { RoomSceneInput } from './rooms'

/** Public synthetic apartment block; the default is five floors, 66 rooms, 284 wall meshes, 132 openings. */
export function daylightScaleFixture(rooms = 66): RoomSceneInput {
  const floors = Math.ceil(rooms / 14)
  const material = new MeshBasicMaterial()
  const box = (x: number, y: number, z: number, w: number, h: number, d: number) =>
    new BoxGeometry(w, h, d, 2, 2, 2).translate(x, y, z)
  const mesh = (parts: BoxGeometry[]) => {
    const geometry = mergeGeometries(parts)
    for (const part of parts) part.dispose()
    return new Mesh(geometry, material)
  }
  const input: RoomSceneInput = {
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(28, floors * 3, 8)),
    levels: Array.from({ length: floors }, (_, i) => ({ y: i * 3, building: 0 })),
    zones: [],
    walls: [],
    covers: [],
    openings: [],
    lamps: [],
    virtualLampsOn: true,
  }
  for (let i = 0; i < rooms; i++) {
    const levelIndex = Math.floor(i / 14),
      x = ((i % 14) % 7) * 4,
      z = Math.floor((i % 14) / 7) * 4,
      y = levelIndex * 3
    input.zones.push({
      id: `room-${i}`,
      levelIndex,
      polygon: [
        [x, z],
        [x + 4, z],
        [x + 4, z + 4],
        [x, z + 4],
      ],
    })
    input.walls.push(
      {
        levelIndex,
        object: mesh([
          box(x + 0.75, y + 1.4, z, 1.5, 2.8, 0.15),
          box(x + 3.25, y + 1.4, z, 1.5, 2.8, 0.15),
          box(x + 2, y + 2.45, z, 1, 0.7, 0.15),
        ]),
      },
      { levelIndex, object: mesh([box(x + 2, y + 1.4, z + 4, 4, 2.8, 0.15)]) },
      {
        levelIndex,
        object: mesh([
          box(x, y + 1.4, z + 0.7, 0.15, 2.8, 1.4),
          box(x, y + 1.4, z + 3.3, 0.15, 2.8, 1.4),
          box(x, y + 0.45, z + 2, 0.15, 0.9, 1.2),
          box(x, y + 2.45, z + 2, 0.15, 0.7, 1.2),
        ]),
      },
      { levelIndex, object: mesh([box(x + 4, y + 1.4, z + 2, 0.15, 2.8, 4)]) },
    )
    const window = mesh([box(x, y + 1.5, z + 2, 0.03, 1.2, 1.2)])
    window.userData.slotId = 'glass'
    input.openings.push(
      { id: `window-${i}`, kind: 'window', object: window },
      { id: `door-${i}`, kind: 'door', object: mesh([box(x + 2, y + 1.05, z, 1, 2.1, 0.1)]) },
    )
    input.covers.push({ kind: 'ceiling', object: mesh([box(x + 2, y + 2.9, z + 2, 4, 0.2, 4)]) })
  }
  for (let i = 0; i < floors * 4; i++)
    input.walls.push({
      levelIndex: i % floors,
      object: mesh([box(-2, (i % floors) * 3 + 1.4, Math.floor(i / floors) * 2, 0.2, 2.8, 1)]),
    })
  for (let i = 0; i < 19; i++)
    input.covers.push({
      kind: 'slab',
      object: mesh([box((i % 7) * 4 + 2, floors * 3, Math.floor(i / 7) * 4 + 2, 4, 0.2, 4)]),
    })
  return input
}
