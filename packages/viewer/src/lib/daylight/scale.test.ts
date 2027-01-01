// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { BoxGeometry, type DataTexture, Mesh } from 'three'
import { MeshBVH } from 'three-mesh-bvh'
import { RoomBoundsGrid } from './document-walls'
import { restoreOpeningGlassMaterials, syncOpeningGlassMaterials } from './opening-glass'
import { RoomMap } from './room-map'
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
    // The seven-texel room header: PBR, the sky each storey of a tall room gets, and where it ends.
    'ef3f2a6cc94f0517fcaa97a9edf34e926507d342e31512a4db8ea874e686d611',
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

test('a large hall queries opening obstructions only on tiles with edges', () => {
  const input = daylightScaleFixture(1)
  input.zones[0]!.polygon = [
    [0, 0],
    [64, 0],
    [64, 64],
    [0, 64],
  ]
  input.bounds.max.set(64, 3, 64)
  const near = spyOn(RoomBoundsGrid.prototype, 'near')
  const lighting = new RoomLighting()
  try {
    lighting.build(input)
    // Walls and doors each have their own grid.
    const grids = near.mock.contexts
    expect(grids.length).toBeGreaterThan(0)
    for (const grid of new Set(grids))
      expect(grids.filter((queried) => queried === grid).length).toBeLessThan(200)
  } finally {
    near.mockRestore()
    lighting.dispose()
    disposeInput(input)
  }
})

test.each([2.9, 45])(
  'losing the cover over one corner of a hall reaches its room, %s m up',
  (height) => {
    const input = daylightScaleFixture(1)
    disposeInput({ ...input, walls: [], openings: [] })
    input.zones[0]!.polygon = [
      [0, 0],
      [60, 0],
      [60, 60],
      [0, 60],
    ]
    input.bounds.max.set(60, 50, 60)
    // Covers are counted on a 3 × 3 grid, and five of nine make a roof. None is over the centre.
    const cover = (x: number, z: number, y: number) => ({
      kind: 'ceiling' as const,
      object: new Mesh(new BoxGeometry(1, 0.2, 1).translate(x, y, z)),
    })
    input.covers = [
      cover(10, 30, 2.9),
      cover(30, 10, 2.9),
      cover(50, 30, 2.9),
      cover(30, 50, 2.9),
      cover(50, 50, height),
    ]
    const lighting = new RoomLighting()
    try {
      edit(lighting, input)
      expect(lighting.rooms[0]!.enclosure).toEqual({ reason: 'covered', samples: 9, covered: 5 })
      edit(lighting, input)
      expect(lighting.reusedRooms).toBe(1)
      disposeInput({ ...input, walls: [], openings: [], covers: input.covers.splice(-1) })
      edit(lighting, input)
      expect(lighting.reusedRooms).toBe(0)
      expect(lighting.rooms[0]!.enclosure).toEqual({
        reason: 'partial-cover',
        samples: 9,
        covered: 4,
      })
      parity(lighting, input)
    } finally {
      lighting.dispose()
      disposeInput(input)
    }
  },
)

test('an architectural curtain-wall pane survives the ray snapshot without a glass slot name', () => {
  const input = daylightScaleFixture(1)
  const pane = input.openings[0]!.object as Mesh
  pane.userData.slotId = 'curtain_panel'
  const material = Array.isArray(pane.material) ? pane.material[0]! : pane.material
  pane.material = material.clone()
  pane.material.transparent = true
  pane.material.userData.isGlass = true
  const lighting = new RoomLighting()
  try {
    syncOpeningGlassMaterials(input.openings)
    lighting.build(input)
    expect(lighting.rooms[0]!.enclosed).toBe(true)
    expect(lighting.rooms[0]!.portals.some((p) => p.kind === 0)).toBe(true)
    expect(lighting.rooms[0]!.skyVisibility).toBeGreaterThan(0)
    expect(pane.userData.slotId).toBe('curtain_panel')
  } finally {
    restoreOpeningGlassMaterials()
    lighting.dispose()
    disposeInput(input)
  }
})

test('dense wall acceleration is private to the snapshot and agrees with ordinary doorway rays', () => {
  const input = daylightScaleFixture(1)
  const wall = input.walls[1]!.object as Mesh
  const old = wall.geometry
  const dense = new BoxGeometry(4, 2.8, 0.15, 10, 10, 10).translate(2, 1.4, 4)
  dense.clearGroups()
  const lighting = new RoomLighting()
  const rays = spyOn(MeshBVH.prototype, 'raycastObject3D')
  try {
    lighting.build(input)
    const before = lighting.openings
    wall.geometry = dense
    lighting.build(input)
    expect(rays).toHaveBeenCalled()
    expect(lighting.openings).toEqual(before)
    expect(dense.boundsTree).toBeUndefined()
  } finally {
    rays.mockRestore()
    lighting.dispose()
    old.dispose()
    disposeInput(input)
  }
})

test('rows are reused while a wall keeps its triangles, and never across a sub-float32 edit', () => {
  const build = (triangles: number[], previous?: RoomMap) => {
    const map = new RoomMap()
    const steps = map.buildSteps(
      [{ building: 0, y: 0 }],
      [
        {
          level: 0,
          polygon: [
            [0, 0],
            [4, 0],
            [4, 4],
            [0, 4],
          ],
        },
      ],
      undefined,
      [{ level: 0, triangles }],
      previous,
    )
    while (!steps.next().done) {}
    return map
  }
  const wall = [1, 0, 4, 0, 4, 1]
  const a = build(wall),
    b = build(wall, a),
    c = build([1 + Number.EPSILON, 0, 4, 0, 4, 1], b)
  try {
    expect(b.builtRows).toBe(0)
    expect(c.builtRows).toBeGreaterThan(0)
    expect(c.reusedRows).toBeGreaterThan(0)
  } finally {
    a.dispose()
    b.dispose()
    c.dispose()
  }
})
