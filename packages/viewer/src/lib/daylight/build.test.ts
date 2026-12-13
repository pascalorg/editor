// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import {
  BatchedMesh,
  Box3,
  BoxGeometry,
  BufferGeometry,
  Color,
  Group,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Vector3,
} from 'three'
import { benchmarkHouse } from './build.bench'
import { snapshotRoomInput } from './build-input'
import { RoomLighting, type RoomSceneInput } from './rooms'

function drain(lighting: RoomLighting, input: RoomSceneInput) {
  const job = lighting.prepare(input)
  while (!job.advance()) {}
  job.commit()
}

function textures(lighting: RoomLighting) {
  const uniforms = (lighting as any).u
  return {
    map: Object.fromEntries(
      Object.entries(lighting.map.u).map(([key, node]: [string, any]) => [
        key,
        node.value?.image
          ? Array.from(node.value.image.data)
          : (node.value?.toArray?.() ?? node.value),
      ]),
    ),
    lighting: Object.fromEntries(
      Object.entries(uniforms).map(([key, node]: [string, any]) => [
        key,
        node.value?.image ? Array.from(node.value.image.data) : node.value,
      ]),
    ),
  }
}

const sky = [
  () => new Color(0.5, 0.6, 0.8),
  new Vector3(1, 1, 0).normalize(),
  new Color(1, 0.9, 0.8),
  2,
] as const

test('a wall move commits atomically with texture parity against a full synchronous build', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  drain(lighting, input)
  lighting.updateSky(...sky)
  const before = textures(lighting)
  const oldRooms = lighting.rooms
  input.walls[0]!.object.position.x += 0.25
  const job = lighting.prepare(input)!
  expect(job).not.toBeNull()
  expect(job.advance(0)).toBe(false)
  expect(lighting.rooms).toBe(oldRooms)
  expect(textures(lighting)).toEqual(before)
  while (!job.advance()) {}
  expect(textures(lighting)).toEqual(before)
  job.commit()
  expect(lighting.rebuiltFootprints).toBe(1)
  const full = new RoomLighting()
  full.build(input)
  full.updateSky(...sky)
  expect(textures(lighting)).toEqual(textures(full))
  expect(lighting.openings).toEqual(full.openings)
  expect(lighting.portals).toEqual(full.portals)
  expect(lighting.rooms).toEqual(full.rooms)
  lighting.dispose()
  full.dispose()
})

test('a running job never reads subsequent live geometry, opening, zone or lamp mutations', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting(),
    reference = new RoomLighting()
  const job = lighting.prepare(input)
  reference.build(input)
  job.advance(0)
  for (const { object } of [...input.covers, ...input.walls, ...input.openings]) {
    object.position.set(100, 100, 100)
    const mesh = object as Mesh
    mesh.geometry.getAttribute('position').setXYZ(0, 900, 900, 900)
    mesh.geometry.dispose()
  }
  input.zones[0]!.polygon[0]![0] = 999
  input.lamps[0]!.position.set(900, 900, 900)
  input.lamps[0]!.color.setRGB(7, 9, 12)
  input.levels[0]!.y = 100
  while (!job.advance()) {}
  job.commit()
  expect(textures(lighting)).toEqual(textures(reference))
  expect(lighting.openings).toEqual(reference.openings)
  lighting.dispose()
  reference.dispose()
})

test('commit samples the sky once with closed doors; a later cancel keeps live textures', () => {
  const lighting = new RoomLighting()
  let samples = 0
  const sample = () => {
    samples++
    return sky[0]()
  }
  lighting.updateSky(sample, sky[1], sky[2], sky[3])
  lighting.updateDoors(() => 0)
  const job = lighting.prepare(benchmarkHouse())
  while (!job.advance()) {}
  samples = 0
  job.commit()
  const first = samples
  expect(first).toBeGreaterThan(0)
  expect(lighting.portals.some((p) => p.doorId && p.gain < 0.1)).toBe(true)
  job.commit()
  expect(samples).toBe(first)
  let disposed = 0
  for (const node of [...Object.values(lighting.map.u), ...Object.values((lighting as any).u)])
    (node as any).value?.addEventListener?.('dispose', () => disposed++)
  job.cancel()
  expect(disposed).toBe(0)
  lighting.dispose()
})

test('interleaved attributes and populated batches snapshot without crashing', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  const source = new BoxGeometry(4, 0.2, 4)
  const position = source.getAttribute('position')
  const data = new Float32Array(position.count * 4)
  for (let i = 0; i < position.count; i++)
    data.set([99, position.getX(i), position.getY(i), position.getZ(i)], i * 4)
  const buffer = new InterleavedBuffer(data, 4)
  source.setAttribute('position', new InterleavedBufferAttribute(buffer, 3, 1))
  const cover = new Mesh(source, new MeshBasicMaterial())
  cover.position.set(2, 2.8, 2)
  input.covers[0] = { kind: 'ceiling', object: cover }
  const batch = new BatchedMesh(4, 200, 300, new MeshBasicMaterial())
  const id = batch.addInstance(batch.addGeometry(new BoxGeometry(1, 2, 0.1)))
  batch.setMatrixAt(id, new Matrix4().makeTranslation(1, 1, 0))
  input.walls.push({ object: batch, levelIndex: 0 })
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  expect(() => drain(lighting, input)).not.toThrow()
  expect(warn).not.toHaveBeenCalled()
  warn.mockRestore()
  expect(lighting.rooms[0]!.enclosed).toBe(true)
  lighting.dispose()
})

test('HDR lamp colors retain precision and atlas overflow warns only once across commits', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  input.zones = input.zones.slice(0, 1)
  input.lamps = input.lamps.slice(0, 1)
  lighting.map.textureLimit = 16
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    input.lamps[0]!.color.setRGB(1.001, 2, 3)
    drain(lighting, input)
    expect(warn).toHaveBeenCalledTimes(1)
    input.lamps[0]!.color.setRGB(1.002, 2, 3)
    drain(lighting, input)
    expect(lighting.rooms[0]!.lamps[0]!.color.r).toBe(1.002)
    expect(warn).toHaveBeenCalledTimes(1)
  } finally {
    warn.mockRestore()
    lighting.dispose()
  }
})

test('opening snapshots retain glass instances and layers, omit hidden geometry and detach buffers', () => {
  const input = benchmarkHouse()
  const material = new MeshBasicMaterial()
  const batch = new BatchedMesh(2, 48, 72, material)
  const id = batch.addGeometry(new BoxGeometry(2, 1, 0.05))
  batch.setMatrixAt(batch.addInstance(id), new Matrix4().makeTranslation(3, 2, 1))
  batch.userData.slotId = 'glass'
  batch.layers.set(5)
  const instanced = new InstancedMesh(new BoxGeometry(1, 2, 0.05), material, 1)
  instanced.setMatrixAt(0, new Matrix4().makeTranslation(-2, 2, 1))
  instanced.userData.slotId = 'glass'
  instanced.layers.set(5)
  const root = new Group()
  const hidden = new Mesh(new BoxGeometry(100, 100, 100), material)
  hidden.visible = false
  const frame = new InstancedMesh(new BoxGeometry(1, 1, 1), material, 1)
  frame.setMatrixAt(0, new Matrix4().makeTranslation(15, 0, 0))
  root.add(batch, instanced, hidden, frame)
  input.openings = [{ object: root, id: 'door_snapshot', kind: 'door' }]
  const snapshot = snapshotRoomInput(input)
  try {
    const glass: Mesh[] = []
    snapshot.input.openings[0]!.object.traverse((object) => {
      if (object instanceof Mesh && object.userData.slotId === 'glass') glass.push(object)
    })
    expect(glass).toHaveLength(2)
    expect(glass.map((mesh) => mesh.layers.mask)).toEqual([32, 32])
    expect(
      glass.map((mesh) => new Box3().setFromObject(mesh).getCenter(new Vector3()).toArray()),
    ).toEqual([
      [3, 2, 1],
      [-2, 2, 1],
    ])
    expect(new Box3().setFromObject(snapshot.input.openings[0]!.object).max.x).toBe(15.5)
    expect(glass[0]!.geometry.getAttribute('position').array).not.toBe(
      batch.geometry.getAttribute('position').array,
    )
  } finally {
    snapshot.dispose()
    batch.dispose()
    instanced.dispose()
  }
})

test('unchanged empty structural meshes can be compared across incremental snapshots', () => {
  const lighting = new RoomLighting()
  const input: RoomSceneInput = {
    bounds: new Box3(),
    levels: [],
    zones: [],
    covers: [],
    openings: [],
    lamps: [],
    walls: [{ object: new Mesh(new BufferGeometry(), new MeshBasicMaterial()), levelIndex: 0 }],
    virtualLampsOn: false,
  }
  drain(lighting, input)
  drain(lighting, input)
  expect(lighting.rooms).toEqual([])
  lighting.dispose()
})

test('westward zones on another level cannot shift cached opening samples', () => {
  const rect = (x0: number, z0: number, x1: number, z1: number): [number, number][] => [
    [x0, z0],
    [x1, z0],
    [x1, z1],
    [x0, z1],
  ]
  const material = new MeshBasicMaterial()
  const mesh = (x: number, y: number, z: number, w: number, h: number, d: number) => {
    const object = new Mesh(new BoxGeometry(w, h, d), material)
    object.position.set(x, y, z)
    return object
  }
  const front = new Group()
  front.add(mesh(0.75, 1.5, 0, 1.5, 3, 0.1), mesh(6.1, 1.5, 0, 3.8, 3, 0.1))
  const input: RoomSceneInput = {
    bounds: new Box3(new Vector3(0, 0, 0), new Vector3(8, 6, 4)),
    levels: [
      { y: 0, building: 0 },
      { y: 3, building: 0 },
    ],
    zones: [{ id: 'room', levelIndex: 0, polygon: rect(0, 0, 8, 4) }],
    walls: [
      front,
      mesh(4, 1.5, 4, 8, 3, 0.1),
      mesh(0, 1.5, 2, 0.1, 3, 4),
      mesh(8, 1.5, 2, 0.1, 3, 4),
    ].map((object) => ({ object, levelIndex: 0 })),
    covers: [{ object: mesh(4, 3, 2, 8, 0.1, 4), kind: 'ceiling' }],
    openings: [],
    lamps: [],
  }
  const lighting = new RoomLighting(),
    full = new RoomLighting()
  try {
    drain(lighting, input)
    const before = structuredClone(lighting.openings)
    expect(before.length).toBeGreaterThan(0)
    input.zones.push({ id: 'west', levelIndex: 1, open: true, polygon: rect(-1.6, 0, 0, 1.6) })
    drain(lighting, input)
    full.build(input)
    expect(lighting.map.reusedRows).toBeGreaterThan(0)
    expect(lighting.openings).toEqual(before)
    expect(lighting.openings).toEqual(full.openings)
    expect(textures(lighting)).toEqual(textures(full))
  } finally {
    lighting.dispose()
    full.dispose()
  }
})

test('sliced preparation never yields with an opening in its rest pose', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  let posed = false,
    poses = 0
  const job = lighting.prepare(input, {
    sliced: true,
    restOpening: () => {
      posed = true
      poses++
      return () => {
        posed = false
      }
    },
  })
  while (!job.advance(0)) expect(posed).toBe(false)
  expect(poses).toBe(input.openings.length)
  job.commit()
  const full = new RoomLighting()
  full.build(input)
  expect(textures(lighting)).toEqual(textures(full))
  full.dispose()
  lighting.dispose()
})
