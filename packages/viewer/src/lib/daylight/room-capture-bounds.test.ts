// @ts-expect-error Bun test types are excluded from the viewer build.
import { expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  DynamicDrawUsage,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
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
  expect(outside()).toBe(false)
  mesh.userData.nodeBatch = true
  expect(outside()).toBe(true)
  geometry.boundingBox!.min.x = -51
  expect(outside()).toBe(false)
  geometry.dispose()
  mesh.material.dispose()
})

test('instance culling uses aggregate world bounds and skips dynamic or displaced batches', () => {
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
  expect(outside()).toBe(false)
  mesh.material.displacementMap.dispose()
  mesh.material.displacementMap = null
  mesh.instanceMatrix.setUsage(DynamicDrawUsage)
  expect(outside()).toBe(false)
  mesh.dispose()
  mesh.geometry.dispose()
  mesh.material.dispose()
})

test('node-batch instanced bounds respect maintained box after position edits without overwriting hidden holes', () => {
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshStandardMaterial(), 2)
  const geometry = mesh.geometry
  geometry.computeBoundingBox() // stale near origin
  const pos = geometry.attributes.position!
  pos.needsUpdate = true // attr.version > 0

  mesh.setMatrixAt(0, new Matrix4().makeTranslation(100, 0, 0))
  // Hidden hole at slot 1 holds zero scale at x=500.
  mesh.setMatrixAt(1, new Matrix4().set(0, 0, 0, 500, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1))
  mesh.instanceMatrix.needsUpdate = true

  mesh.userData.nodeBatch = true
  mesh.userData.batchPositionAttr = pos
  mesh.userData.batchPositionData = pos
  mesh.userData.batchPositionArray = pos.array
  mesh.userData.batchPositionVersion = pos.version
  mesh.userData.batchPositionCount = pos.count
  mesh.userData.batchPositionItemSize = pos.itemSize
  mesh.userData.batchPositionNormalized = pos.normalized
  mesh.userData.batchPositionOffset = 0
  mesh.userData.batchPositionStride = pos.itemSize
  const maintainedBox = new Box3(new Vector3(99.5, -0.5, -0.5), new Vector3(100.5, 0.5, 0.5))
  mesh.boundingBox = maintainedBox.clone()
  mesh.updateMatrixWorld()

  const nearOrigin = new Box3(new Vector3(-2, -2, -2), new Vector3(2, 2, 2))
  const aroundEdited = new Box3(new Vector3(98, -2, -2), new Vector3(102, 2, 2))
  const aroundHiddenHole = new Box3(new Vector3(498, -2, -2), new Vector3(502, 2, 2))

  expect(outsideRoomCapture(mesh, geometry, mesh.material, nearOrigin, new Box3())).toBe(true)
  expect(outsideRoomCapture(mesh, geometry, mesh.material, aroundEdited, new Box3())).toBe(false)
  expect(outsideRoomCapture(mesh, geometry, mesh.material, aroundHiddenHole, new Box3())).toBe(true)
  expect(mesh.boundingBox.equals(maintainedBox)).toBe(true)

  // If position mutates before NodeBatchStore refreshes batchPositionVersion, room capture refuses to cull.
  pos.needsUpdate = true
  expect(outsideRoomCapture(mesh, geometry, mesh.material, nearOrigin, new Box3())).toBe(false)

  // Replacing position with a fresh version-0 attribute also forces outsideRoomCapture to return false without mutating bounds.
  const freshPos = pos.clone()
  expect(freshPos.version).toBe(0)
  geometry.setAttribute('position', freshPos)
  expect(outsideRoomCapture(mesh, geometry, mesh.material, nearOrigin, new Box3())).toBe(false)
  expect(mesh.boundingBox.equals(maintainedBox)).toBe(true)

  mesh.dispose()
  geometry.dispose()
  mesh.material.dispose()
})

test('node-batch instanced bounds invalidate immediately when interleaved position.data swaps in place', () => {
  const geometry = new BoxGeometry()
  const raw = geometry.attributes.position!.array as Float32Array
  const makeBuffer = (offset: number) =>
    new InterleavedBuffer(
      Float32Array.from(raw, (v, i) => v + (i % 3 === 0 ? offset : 0)),
      3,
    )
  const pos = new InterleavedBufferAttribute(makeBuffer(0), 3, 0)
  geometry.setAttribute('position', pos)

  const mesh = new InstancedMesh(geometry, new MeshStandardMaterial(), 2)
  mesh.userData.nodeBatch = true
  mesh.userData.batchPositionAttr = pos
  mesh.userData.batchPositionData = pos.data
  mesh.userData.batchPositionArray = pos.data.array
  mesh.userData.batchPositionVersion = pos.data.version
  mesh.userData.batchPositionCount = pos.count
  mesh.userData.batchPositionItemSize = pos.itemSize
  mesh.userData.batchPositionNormalized = pos.normalized
  mesh.userData.batchPositionOffset = pos.offset
  mesh.userData.batchPositionStride = pos.data.stride
  const maintainedBox = new Box3(new Vector3(-0.5, -0.5, -0.5), new Vector3(0.5, 0.5, 0.5))
  mesh.boundingBox = maintainedBox.clone()
  mesh.updateMatrixWorld()

  const movedRoom = new Box3(new Vector3(99, -1, -1), new Vector3(101, 1, 1))
  expect(outsideRoomCapture(mesh, geometry, mesh.material, movedRoom, new Box3())).toBe(true)

  // Toggling normalized without updating batchPositionNormalized forces outsideRoomCapture to return false.
  pos.normalized = true
  expect(outsideRoomCapture(mesh, geometry, mesh.material, movedRoom, new Box3())).toBe(false)
  expect(mesh.boundingBox.equals(maintainedBox)).toBe(true)
  pos.normalized = false
  expect(outsideRoomCapture(mesh, geometry, mesh.material, movedRoom, new Box3())).toBe(true)

  // Replace position.data in place with a fresh version-0 InterleavedBuffer at x+100.
  pos.data = makeBuffer(100)
  expect(pos.data.version).toBe(0)
  expect(outsideRoomCapture(mesh, geometry, mesh.material, movedRoom, new Box3())).toBe(false)
  expect(mesh.boundingBox.equals(maintainedBox)).toBe(true)

  mesh.dispose()
  geometry.dispose()
  mesh.material.dispose()
})
