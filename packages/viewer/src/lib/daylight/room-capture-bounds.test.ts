// @ts-expect-error Bun test types are excluded from the viewer build.
import { expect, test } from 'bun:test'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  DynamicDrawUsage,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Texture,
  Vector3,
} from 'three'
import { type CaptureRoom, outsideRoomCapture, roomCaptureBounds } from './room-capture-bounds'

function room(
  x: number,
  y: number,
  z: number,
  width: number,
  height: number,
  depth: number,
  levelIndex = 0,
): CaptureRoom {
  return {
    enclosed: true,
    levelIndex,
    portals: [],
    bounds: new Box3(new Vector3(x, y, z), new Vector3(x + width, y + height, z + depth)),
    zone: {
      polygon: [
        [x, z],
        [x + width, z],
        [x + width, z + depth],
        [x, z + depth],
      ],
    },
  }
}
const door = {
  center: new Vector3(4, 1, 2),
  normal: new Vector3(-1, 0, 0),
  width: 1,
  height: 2,
  kind: 1,
  neighbor: 1,
  gain: 1,
}
test('base envelope includes Malibu slabs above and below, and excludes unconnected storeys', () => {
  const box = roomCaptureBounds([room(0, 0, 0, 4, 3, 4), room(0, 3, 0, 4, 3, 4, 1)], 0)
  expect(box.min.toArray()).toEqual([-1, -0.6, -1])
  expect(box.max.toArray()).toEqual([5, 3.75, 5])
})
test('narrow portals and reversed walkable links clip only horizontal sightline depth', () => {
  const r = room(0, 0, 0, 4, 3, 4),
    hall = room(4, -1, 0, 18, 8, 4)
  r.portals.push(door)
  const box = roomCaptureBounds([r, hall], 0)
  expect(box.min.y).toBe(-1.35)
  expect(box.max.toArray()).toEqual([10, 7.6, 5])
  r.portals = []
  const reversed = { a: 1, b: 0, ...door }
  expect(roomCaptureBounds([r, hall], 0, { openings: [reversed] })).toEqual(box)
  r.portals.push({ ...door, gain: 0.01 })
  expect(roomCaptureBounds([r, hall], 0).max.x).toBe(5)
})
test('open-plan groups and two metre arches retain the complete neighboring hall', () => {
  const r = room(0, 0, 0, 4, 3, 4),
    hall = room(4, 0, 0, 18, 5, 4)
  r.portals.push({ ...door, width: 2 })
  const wide = roomCaptureBounds([r, hall], 0)
  expect(wide.max.toArray()).toEqual([22.5, 5.6, 5])
  r.portals = []
  r.zone.group = hall.zone.group = 'open-plan'
  expect(roomCaptureBounds([r, hall], 0)).toEqual(wide)
})
test('exterior glazing uses a five metre apron with two metres on either side and headroom', () => {
  const r = room(0, 0, 0, 4, 3, 4)
  r.portals.push({ ...door, kind: 0, width: 4, height: 3, center: new Vector3(4, 3, 2) })
  const box = roomCaptureBounds([r], 0)
  expect(box.min.toArray()).toEqual([-1, -1, -2])
  expect(box.max.toArray()).toEqual([9, 6, 6])
})
test('stairs link overlapping polygons on adjacent storeys in either direction and use each presented offset', () => {
  const r = room(0, 0, 0, 4, 3, 4),
    upper = room(1, 3, 1, 8, 4, 4, 1),
    remote = room(6, 3, 1, 45, 4, 4, 1)
  const rooms = [r, upper, remote]
  const topology = {
    levels: [
      { y: 0, building: 0 },
      { y: 3, building: 0 },
    ],
    verticalOpenings: [
      {
        levelIndex: 1,
        direction: -1 as const,
        polygon: [
          [2, 2],
          [3, 2],
          [3, 3],
          [2, 3],
        ] as [number, number][],
      },
    ],
  }
  const up = roomCaptureBounds(rooms, 0, topology, [0, 5])
  expect(up.max.toArray()).toEqual([9.5, 12.6, 5.5])
  expect(roomCaptureBounds(rooms, 1, topology, [0, 5]).min.y).toBe(-0.35)
  expect(roomCaptureBounds(rooms, 2, topology, [0, 5]).min.y).toBe(7.4)
  upper.zone.holes = [
    [
      [1.5, 1.5],
      [3.5, 1.5],
      [3.5, 3.5],
      [1.5, 3.5],
    ],
  ]
  expect(roomCaptureBounds(rooms, 0, topology).max.y).toBe(3.75)
})

test('a baked slab preserves its stairwell even when the GLB has no floor-opening metadata', async () => {
  const { bakedRoomScene } = await import('./room-scene')
  const { Group, Shape, Path, ExtrudeGeometry, Mesh } = await import('three')
  const root = new Group(),
    lower = new Group(),
    upper = new Group()
  lower.userData.kind = upper.userData.kind = 'level'
  upper.position.y = 3
  root.add(lower, upper)
  const zone = new Group()
  zone.userData = {
    kind: 'zone',
    polygon: [
      [0, 0],
      [6, 0],
      [6, 6],
      [0, 6],
    ],
  }
  lower.add(zone)
  const slab = new Shape()
  slab.moveTo(0, 0)
  slab.lineTo(6, 0)
  slab.lineTo(6, -6)
  slab.lineTo(0, -6)
  slab.closePath()
  const hole = new Path()
  hole.moveTo(2, -2)
  hole.lineTo(2, -4)
  hole.lineTo(4, -4)
  hole.lineTo(4, -2)
  hole.closePath()
  slab.holes.push(hole)
  const plate = new Mesh(new ExtrudeGeometry(slab, { depth: 0.45, bevelEnabled: false }))
  plate.rotation.x = -Math.PI / 2
  plate.userData.kind = 'slab'
  upper.add(plate)
  const input = bakedRoomScene(root, false)!
  expect(input.verticalOpenings).toHaveLength(1)
  expect(input.verticalOpenings![0]).toMatchObject({ levelIndex: 1, direction: -1 })
  const rooms = [room(0, 0, 0, 6, 3, 6), room(0, 3, 0, 6, 3, 6, 1)]
  expect(
    roomCaptureBounds(rooms, 0, { levels: input.levels, verticalOpenings: input.verticalOpenings })
      .max.y,
  ).toBe(6.6)
})

test('room culling uses the maintained node-batch bounds after buffer edits', () => {
  const mesh = new Mesh(new BoxGeometry())
  const geometry = mesh.geometry
  geometry.computeBoundingBox()
  geometry.computeBoundingSphere()
  geometry.attributes.position!.needsUpdate = true
  mesh.position.x = 50
  mesh.updateMatrixWorld()
  const bounds = new Box3(new Vector3(-2, -2, -2), new Vector3(2, 2, 2))
  const outside = () => outsideRoomCapture(mesh, geometry, mesh.material, bounds, new Box3())
  expect(outside()).toBe(true)
  mesh.matrixWorld.makeTranslation(4, 0, 0)
  expect(outside()).toBe(false) // edited vertices have a two metre allowance
  mesh.userData.nodeBatch = true
  expect(outside()).toBe(true) // maintained aggregate keeps the static margin
  mesh.matrixWorld.makeTranslation(50, 0, 0)
  expect(outside()).toBe(true)
  geometry.boundingBox!.min.x = -51
  expect(outside()).toBe(false)
  geometry.dispose()
  mesh.material.dispose()
})

test('instance culling uses aggregate world bounds and keeps dynamic batches and pads displacement', () => {
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2)
  const bounds = new Box3(new Vector3(-2, -2, -2), new Vector3(2, 2, 2))
  const outside = () => outsideRoomCapture(mesh, mesh.geometry, mesh.material, bounds, new Box3())
  mesh.position.x = 50
  mesh.updateMatrixWorld()
  expect(outside()).toBe(true)
  expect(mesh.boundingSphere).not.toBeNull()
  mesh.setMatrixAt(1, new Matrix4().makeTranslation(-50, 0, 0))
  mesh.instanceMatrix.needsUpdate = true
  expect(outside()).toBe(false)
  mesh.count = 1
  expect(outside()).toBe(true)
  mesh.material.displacementMap = new Texture()
  expect(outside()).toBe(true)
  mesh.matrixWorld.makeTranslation(4.5, 0, 0)
  expect(outside()).toBe(false)
  mesh.material.displacementMap.dispose()
  mesh.material.displacementMap = null
  mesh.matrixWorld.makeTranslation(50, 0, 0)
  mesh.instanceMatrix.setUsage(DynamicDrawUsage)
  expect(outside()).toBe(false)
  mesh.dispose()
  mesh.geometry.dispose()
  mesh.material.dispose()
})

test('only compiler-maintained batch bounds can exclude distant linked floors', () => {
  const box = roomCaptureBounds([room(0, 0, 0, 4, 3, 4)], 0)
  const material = new MeshStandardMaterial()
  const geometry = new BoxGeometry()
  const batch = new BatchedMesh(1, 24, 36, material)
  const id = batch.addInstance(batch.addGeometry(geometry))
  batch.setMatrixAt(id, new Matrix4().makeTranslation(1, 90, 2))
  batch.computeBoundingBox()
  const outside = () => outsideRoomCapture(batch, batch.geometry, material, box, new Box3())
  expect(outside()).toBe(false)
  for (const key of ['linkedTemplate', 'compilerPage']) {
    batch.userData = { [key]: true }
    batch.matrixWorld.identity()
    expect(outside()).toBe(true)
    batch.matrixWorld.makeTranslation(0, -89, 0)
    expect(outside()).toBe(false)
  }
  batch.dispose()
  material.dispose()
  geometry.dispose()
})

test('a broad static ground tile cannot reach an upper room through its loose sphere', () => {
  const geometry = new BoxGeometry(500, 0.2, 500)
  geometry.computeBoundingSphere()
  const mesh = new Mesh(geometry)
  const bounds = roomCaptureBounds([room(0, 84, 0, 10, 6, 10)], 0)
  expect(geometry.boundingSphere!.intersectsBox(bounds)).toBe(true)
  expect(outsideRoomCapture(mesh, geometry, mesh.material, bounds, new Box3())).toBe(true)
  mesh.matrixWorld.makeTranslation(0, 84, 0)
  expect(outsideRoomCapture(mesh, geometry, mesh.material, bounds, new Box3())).toBe(false)
  geometry.dispose()
  mesh.material.dispose()
})

test('finite shader and edited bounds retain the window apron with world-space margins', () => {
  const r = room(0, 0, 0, 4, 3, 4)
  r.portals.push({ ...door, kind: 0 })
  const bounds = roomCaptureBounds([r], 0)
  const geometry = new BoxGeometry()
  geometry.computeBoundingBox()
  const mesh = new Mesh(geometry)
  const outside = (gap: number) => {
    mesh.matrixWorld.makeScale(2, 1, 1).setPosition(bounds.max.x + 1 + gap, 1, 2)
    return outsideRoomCapture(mesh, geometry, mesh.material, bounds, new Box3())
  }
  expect(outside(0.25)).toBe(false)
  expect(outside(0.251)).toBe(true)
  for (const key of ['positionNode', 'vertexNode', 'displacementMap']) {
    Object.assign(mesh.material, { [key]: {} })
    expect(outside(2)).toBe(false)
    expect(outside(2.001)).toBe(true)
    Object.assign(mesh.material, { [key]: null })
  }
  geometry.attributes.position!.needsUpdate = true
  mesh.frustumCulled = false
  expect(outside(2)).toBe(false)
  expect(outside(2.001)).toBe(true)
  geometry.boundingBox = null
  expect(outside(20)).toBe(false)
  geometry.computeBoundingSphere()
  expect(outside(20)).toBe(true)
  geometry.boundingSphere!.radius = Infinity
  expect(outside(20)).toBe(false)
  geometry.computeBoundingBox()
  geometry.boundingBox!.min.y = Number.NaN
  expect(outside(20)).toBe(false)
  geometry.dispose()
  mesh.material.dispose()
})
