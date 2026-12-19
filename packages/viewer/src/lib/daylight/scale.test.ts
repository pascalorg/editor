// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  Box3,
  type DataTexture,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Vector3,
} from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { RoomLighting, type RoomSceneInput } from './rooms'
import { daylightScaleFixture } from './scale-fixture'

function textures(lighting: RoomLighting) {
  return [lighting.map.u, (lighting as any).u].flatMap((u) =>
    Object.values(u).map((node: any) => {
      const value = node.value
      return value?.image
        ? [value.image.width, value.image.height, value.image.data]
        : (value?.toArray?.() ?? value)
    }),
  )
}

function edit(lighting: RoomLighting, input: RoomSceneInput) {
  const job = lighting.prepare(input)
  while (!job.advance(8)) {}
  job.commit()
}

function parity(lighting: RoomLighting, input: RoomSceneInput) {
  const full = new RoomLighting()
  full.build(input)
  expect(textures(lighting)).toEqual(textures(full))
  expect(lighting.openings).toEqual(full.openings)
  expect(lighting.portals).toEqual(full.portals)
  full.dispose()
}

function disposeInput(input: RoomSceneInput) {
  for (const { object } of [...input.walls, ...input.covers, ...input.openings])
    object.traverse((object) => {
      if (object instanceof Mesh) {
        object.geometry.dispose()
        for (const material of Array.isArray(object.material) ? object.material : [object.material])
          material.dispose()
      }
    })
}

test('66-room full build retains the pre-optimization textures exactly', () => {
  const input = daylightScaleFixture(),
    lighting = new RoomLighting()
  expect([
    input.zones.length,
    input.walls.length,
    input.openings.length,
    input.covers.length,
  ]).toEqual([66, 284, 132, 85])
  lighting.build(input)
  // Captured from f3f0f6fc's unmodified room builder, using this public synthetic fixture.
  const expected = [
    '72f8431abfbdba84b73a15a0c9a8ad31fefcc208a8b731338e4c1c983356656d',
    '288c18c2525d1d95dcd0cac29ee4ec24258010186e0ce8d080dd390f39e711d0',
    'ea737e0bac34d8dac8b1f9b81d47c56c53310b6bb5a86d782a3b6f528cdc71dd',
    // The six-texel PBR room header, captured with the 0e162457 builder on the same fixture.
    '6c4148e4bc0305209cbaa3e89e3cb2ff978297f5eda402b996b62ab48645b0c1',
  ]
  const actual = [
    lighting.map.u.index.value,
    lighting.map.u.levels.value,
    lighting.map.u.atlas.value,
    (lighting as any).u.data.value,
  ].map((texture: DataTexture) =>
    createHash('sha256').update(new Uint8Array(texture.image.data.buffer)).digest('hex'),
  )
  expect(actual).toEqual(expected)
  expect([lighting.openings.length, lighting.portals.length]).toEqual([66, 107])
  lighting.dispose()
  disposeInput(input)
})

test('local edits retain unaffected rows, enclosure data and doorway rays with full-build parity', () => {
  const input = daylightScaleFixture(28),
    lighting = new RoomLighting()
  edit(lighting, input)
  const rays = spyOn(Mesh.prototype, 'raycast')
  try {
    edit(lighting, input)
    expect(rays).not.toHaveBeenCalled()
    expect(lighting.reusedRooms).toBe(28)
    expect(lighting.map.builtRows).toBe(0)
    expect(lighting.testedOpeningTiles).toBe(0)
    expect(lighting.reusedOpeningTiles).toBeGreaterThan(200)
    // A resized window also changes its host's aperture, as the geometry system does.
    input.openings[0]!.object.scale.z = 1.15
    input.walls[2]!.object.scale.z = 1.02
    edit(lighting, input)
    expect(lighting.reusedRooms).toBe(28)
    expect(lighting.map.builtRows).toBeLessThan(10)
    // Two floors: the edited room's tiles are tested, the rest of the block is reused.
    expect(lighting.reusedOpeningTiles).toBeGreaterThan(lighting.testedOpeningTiles * 2)
    parity(lighting, input)
    input.walls[0]!.object.position.x += 0.15
    edit(lighting, input)
    expect(lighting.map.reusedRows).toBeGreaterThan(lighting.map.builtRows * 3)
    parity(lighting, input)
    // In-place buffer changes are caught even without an attribute version bump.
    const wall = input.walls[0]!.object as Mesh
    const positions = wall.geometry.getAttribute('position')
    positions.setX(0, positions.getX(0) + 0.2)
    edit(lighting, input)
    parity(lighting, input)
    input.covers[0]!.object.position.y += 2
    edit(lighting, input)
    expect(lighting.reusedRooms).toBeGreaterThan(20)
    expect(lighting.reusedRooms).toBeLessThan(28)
    parity(lighting, input)
    // Zone rotation changes the building's raster frame.
    input.zones[0]!.polygon[0]![0] += 0.2
    edit(lighting, input)
    parity(lighting, input)
    input.levels[1]!.y += 0.2
    edit(lighting, input)
    parity(lighting, input)
  } finally {
    rays.mockRestore()
    lighting.dispose()
    disposeInput(input)
  }
})

test('a cancelled edit never becomes a source of reusable rows or room data', () => {
  const input = daylightScaleFixture(),
    lighting = new RoomLighting()
  edit(lighting, input)
  input.walls[0]!.object.position.x = 1
  const cancelled = lighting.prepare(input)
  while (!cancelled.advance(8)) {}
  cancelled.cancel()
  input.walls[0]!.object.position.x = 0
  edit(lighting, input)
  expect(lighting.map.builtRows).toBe(0)
  expect(lighting.testedOpeningTiles).toBe(0)
  parity(lighting, input)
  lighting.dispose()
  disposeInput(input)
})

test('25 storeys keep their nearest ceiling and the top roof using only snapshot BVHs', () => {
  const levels = Array.from({ length: 25 }, (_, i) => ({ y: 3 * i, building: 0 }))
  const geometry = new PlaneGeometry(5, 5, 20, 20).rotateX(-Math.PI / 2)
  const material = new MeshBasicMaterial({ side: DoubleSide })
  const input: RoomSceneInput = {
    levels,
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(4, 75, 4)),
    zones: levels.map((_, levelIndex) => ({
      id: `room_${levelIndex}`,
      levelIndex,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
    })),
    covers: levels.map(({ y }, levelIndex) => {
      const object = new Mesh(geometry, material)
      object.position.set(2, y + 2.8, 2)
      return { object, levelIndex, kind: levelIndex === 24 ? 'roof' : 'ceiling' }
    }),
    walls: [],
    openings: [],
    lamps: [],
    virtualLampsOn: false,
  }
  const rays = spyOn(MeshBVH.prototype, 'raycastObject3D')
  const lighting = new RoomLighting()
  try {
    lighting.build(input)
    expect(lighting.rooms).toHaveLength(25)
    for (const [i, room] of lighting.rooms.entries()) {
      expect(room.enclosed).toBe(true)
      expect(room.ceilingY).toBeCloseTo(3 * i + 2.8)
      expect(room.coverY).toBeCloseTo(74.8)
      expect(room.coverIsRoof).toBe(true)
    }
    expect(rays.mock.calls.length).toBe(49)
    expect(geometry.boundsTree).toBeUndefined()
  } finally {
    rays.mockRestore()
    lighting.dispose()
    geometry.dispose()
    material.dispose()
  }
})
