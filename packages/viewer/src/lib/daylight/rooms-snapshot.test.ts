import { expect, test } from 'bun:test'
import { Box3, BoxGeometry, DoubleSide, Mesh, MeshBasicMaterial, Vector3 } from 'three'
import { RoomLighting } from './rooms'

test('sliced room builds release the assembly pose before cover rays and keep the original roof', () => {
  const lighting = new RoomLighting()
  const roof = new Mesh(
    new BoxGeometry(6, 0.2, 6, 12, 1, 12),
    new MeshBasicMaterial({ side: DoubleSide }),
  )
  roof.position.y = 3
  const job = lighting.prepare(
    {
      bounds: new Box3(new Vector3(-2, 0, -2), new Vector3(2, 3, 2)),
      levels: [{ building: 0, y: 0 }],
      zones: [
        {
          id: 'one',
          levelIndex: 0,
          polygon: [
            [-2, -2],
            [2, -2],
            [2, 2],
            [-2, 2],
          ],
        },
      ],
      covers: [{ object: roof, kind: 'roof' }],
      walls: [],
      openings: [],
      lamps: [],
      virtualLampsOn: false,
    },
    { sliced: true },
  )
  expect(job.needsLevelPose).toBe(true)
  while (job.needsLevelPose) expect(job.advance(0)).toBe(false)
  roof.position.y = 17
  expect(lighting.rooms).toHaveLength(0)
  while (!job.advance(1)) expect(job.needsLevelPose).toBe(false)
  job.commit()
  expect(lighting.rooms[0]?.ceilingY).toBeCloseTo(2.9)
  expect(lighting.rooms[0]?.coverY).toBeCloseTo(3.1)
  lighting.dispose()
  roof.geometry.dispose()
  roof.material.dispose()
})

test('empty outer bounds do not conceal a lower ceiling or a higher roof', () => {
  const lighting = new RoomLighting()
  const slab = new BoxGeometry(8, 0.2, 8)
  const open = slab.clone()
  // Keep the side faces and the full height extent. Vertical rays miss both caps.
  open.clearGroups()
  open.addGroup(0, 12, 0)
  const material = new MeshBasicMaterial({ side: DoubleSide })
  const floor = (y: number, empty = false) => {
    const mesh = new Mesh(empty ? open : slab, empty ? [material] : material)
    mesh.position.y = y
    return mesh
  }
  lighting.build({
    bounds: new Box3(new Vector3(-2, 0, -2), new Vector3(2, 15, 2)),
    levels: [{ building: 0, y: 0 }],
    zones: [
      {
        id: 'one',
        levelIndex: 0,
        polygon: [
          [-2, -2],
          [2, -2],
          [2, 2],
          [-2, 2],
        ],
      },
    ],
    covers: [
      { object: floor(12), kind: 'roof' },
      { object: floor(2, true), kind: 'ceiling' },
      { object: floor(15, true), kind: 'roof' },
      { object: floor(6), kind: 'slab' },
      { object: floor(3), kind: 'ceiling' },
    ],
    openings: [],
    walls: [],
    lamps: [],
    virtualLampsOn: false,
  })
  expect(lighting.rooms[0]?.ceilingY).toBeCloseTo(2.9)
  expect(lighting.rooms[0]?.coverY).toBeCloseTo(12.1)
  expect(lighting.rooms[0]?.coverIsRoof).toBe(true)
  lighting.dispose()
  material.dispose()
  slab.dispose()
  open.dispose()
})
