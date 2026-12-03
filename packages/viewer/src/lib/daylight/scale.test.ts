// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { type DataTexture, Mesh } from 'three'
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
  const start = performance.now()
  const job = lighting.prepare(input)
  while (!job.advance(8)) {
    /* separate frames in the hook */
  }
  job.commit()
  return performance.now() - start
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
    'f5bc6deb1755283c6892d930af24af9871bfaea2971871703ef57e13a8a16653',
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
  const input = daylightScaleFixture(),
    lighting = new RoomLighting()
  edit(lighting, input)
  const rays = spyOn(Mesh.prototype, 'raycast')
  try {
    edit(lighting, input)
    expect(rays).not.toHaveBeenCalled()
    expect(lighting.reusedRooms).toBe(66)
    expect(lighting.map.builtRows).toBe(0)
    expect(lighting.testedOpeningTiles).toBe(0)
    expect(lighting.reusedOpeningTiles).toBeGreaterThan(500)
    // A resized window also changes its host's aperture, as the geometry system does.
    input.openings[0]!.object.scale.z = 1.15
    input.walls[2]!.object.scale.z = 1.02
    edit(lighting, input)
    expect(lighting.reusedRooms).toBe(66)
    expect(lighting.map.builtRows).toBeLessThan(10)
    expect(lighting.reusedOpeningTiles).toBeGreaterThan(lighting.testedOpeningTiles * 3)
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
    expect(lighting.reusedRooms).toBeGreaterThan(50)
    expect(lighting.reusedRooms).toBeLessThan(66)
    parity(lighting, input)
    input.covers[66]!.kind = 'ceiling'
    edit(lighting, input)
    parity(lighting, input)
    input.zones[0]!.open = true
    edit(lighting, input)
    expect(lighting.reusedOpeningTiles).toBeGreaterThan(lighting.testedOpeningTiles * 3)
    parity(lighting, input)
    // Zone rotation changes the building's raster frame; reordering changes room texture IDs.
    input.zones[0]!.polygon[0]![0] += 0.2
    edit(lighting, input)
    parity(lighting, input)
    input.zones.reverse()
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
  while (!cancelled.advance(8)) {
    /* finish without committing */
  }
  cancelled.cancel()
  input.walls[0]!.object.position.x = 0
  edit(lighting, input)
  expect(lighting.map.builtRows).toBe(0)
  expect(lighting.testedOpeningTiles).toBe(0)
  parity(lighting, input)
  lighting.dispose()
  disposeInput(input)
})

test('scale builds and edits stay below the CPU budgets with margin', () => {
  const input = daylightScaleFixture(),
    lighting = new RoomLighting()
  const full: number[] = [],
    edits: number[] = []
  for (let run = 0; run < 4; run++) {
    const fresh = new RoomLighting(),
      start = performance.now()
    fresh.build(input)
    const elapsed = performance.now() - start
    if (run) full.push(elapsed)
    fresh.dispose()
    edit(lighting, input)
    input.walls[0]!.object.position.x += 0.05
    const changed = edit(lighting, input)
    if (run) edits.push(changed)
  }
  expect(full.sort((a, b) => a - b)[1]).toBeLessThan(250)
  expect(edits.sort((a, b) => a - b)[1]).toBeLessThan(40)
  lighting.dispose()
  disposeInput(input)
})

test('short boundary rays reject walls on other storeys before triangle intersection', () => {
  const input = daylightScaleFixture(),
    lighting = new RoomLighting()
  const rays = spyOn(Mesh.prototype, 'raycast')
  try {
    lighting.build(input)
    const calls = rays.mock.calls.length
    // A spatial grid that only filters XZ performs tens of thousands more intersections.
    expect(calls).toBeLessThan(5000)
  } finally {
    rays.mockRestore()
    lighting.dispose()
    disposeInput(input)
  }
})
