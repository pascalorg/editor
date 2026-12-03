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
  Raycaster,
  Vector3,
} from 'three'
import { benchmarkHouse } from './build.bench'
import { snapshotRoomInput } from './build-input'
import { RoomMap, TILE } from './room-map'
import { RoomLighting, type RoomSceneInput } from './rooms'

function drain(lighting: RoomLighting, input: RoomSceneInput) {
  const job = lighting.prepare(input)
  if (!job) return []
  const slices: number[] = []
  let done = false
  while (!done) {
    const start = performance.now()
    done = job.advance()
    slices.push(performance.now() - start)
  }
  job.commit()
  return slices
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
  while (!job.advance()) {
    /* each iteration is a separate frame in the hook */
  }
  expect(textures(lighting)).toEqual(before)
  job.commit()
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

test('cancelled replacement leaves all committed data and shader identities intact', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  drain(lighting, input)
  const before = textures(lighting),
    uniforms = lighting.map.u
  input.zones[0]!.polygon[0]![0] += 0.5
  const job = lighting.prepare(input)!
  job.advance(0)
  job.cancel()
  expect(lighting.map.u).toBe(uniforms)
  expect(textures(lighting)).toEqual(before)
  lighting.dispose()
})

test('house-sized work yields below 16 ms, including preparation and commit', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  // Warm the JS paths once; this measures sustained edit work, not process startup/JIT.
  drain(lighting, input)
  for (let edit = 0; edit < 3; edit++) {
    input.walls[0]!.object.position.x += 0.1
    const start = performance.now(),
      job = lighting.prepare(input)!
    const prepareMs = performance.now() - start
    let done = false
    const slices: number[] = []
    while (!done) {
      const start = performance.now()
      done = job.advance()
      slices.push(performance.now() - start)
    }
    const commitStart = performance.now()
    job.commit()
    expect(Math.max(prepareMs, performance.now() - commitStart, ...slices)).toBeLessThan(16)
    expect(slices.length).toBeGreaterThan(1)
  }
  lighting.dispose()
})

test('a running job never reads subsequent live geometry, opening, zone or lamp mutations', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting(),
    reference = new RoomLighting()
  // The synchronous reference sees exactly the state present at prepare.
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

test('commit with closed doors updates sky once; cancel after commit never disposes live textures', () => {
  const lighting = new RoomLighting(),
    input = benchmarkHouse()
  let samples = 0
  lighting.updateSky(
    () => {
      samples++
      return new Color(0.4, 0.5, 0.6)
    },
    sky[1],
    sky[2],
    sky[3],
  )
  lighting.updateDoors(() => 0)
  const job = lighting.prepare(input)
  while (!job.advance()) {}
  samples = 0
  const updateSky = spyOn(lighting, 'updateSky')
  job.commit()
  const first = samples
  expect(lighting.portals.some((p) => p.doorId && p.gain < 0.1)).toBe(true)
  lighting.updateDoors(() => 0)
  expect(updateSky).toHaveBeenCalledTimes(1)
  updateSky.mockRestore()
  expect(first).toBeGreaterThan(0)
  job.commit()
  expect(samples).toBe(first)
  let disposed = 0
  for (const node of [
    ...Object.values(lighting.map.u),
    ...Object.values((lighting as any).u),
  ] as any[]) {
    node.value?.addEventListener?.('dispose', () => disposed++)
  }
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
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    expect(() => drain(lighting, input)).not.toThrow()
    expect(warn).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
  } finally {
    warn.mockRestore()
    log.mockRestore()
  }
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
  const hardware = new Mesh(new BoxGeometry(10, 10, 10, 20, 20, 20), material)
  const frame = new InstancedMesh(new BoxGeometry(1, 1, 1), material, 1)
  frame.setMatrixAt(0, new Matrix4().makeTranslation(15, 0, 0))
  root.add(batch, instanced, hidden, hardware, frame)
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
    let vertices = 0
    snapshot.input.openings[0]!.object.traverse((object) => {
      if (object instanceof Mesh) vertices += object.geometry.getAttribute('position')?.count ?? 0
    })
    expect(vertices).toBeLessThan(100)
  } finally {
    snapshot.dispose()
    batch.dispose()
    instanced.dispose()
  }
})

test('large mesh grid construction yields inside a mesh before room sampling', () => {
  const input = benchmarkHouse()
  input.covers = [
    {
      object: new Mesh(new BoxGeometry(10, 0.1, 10, 50, 1, 50), new MeshBasicMaterial()),
      kind: 'roof',
    },
  ]
  const lighting = new RoomLighting()
  const job = lighting.prepare(input)
  for (let i = 0; i < 20; i++) expect(job.advance(0)).toBe(false)
  // The first cover cannot yet be indexed: its vertex work spans many scheduler steps.
  expect(job.next.rooms).toHaveLength(0)
  job.cancel()
  lighting.dispose()
})

test('clearing the live door reader keeps a subsequent baked build fully open', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  lighting.updateDoors(() => 0)
  drain(lighting, input)
  expect(lighting.portals.some((portal) => portal.doorId && portal.gain < 1)).toBe(true)
  lighting.setDoorOpenness(null)
  drain(lighting, input)
  expect(
    lighting.portals.filter((portal) => portal.doorId).every((portal) => portal.gain === 1),
  ).toBe(true)
  lighting.dispose()
})

test('each batch part bounds only its own vertices and raycasts without rescanning the batch', () => {
  const batch = new BatchedMesh(2, 48, 72, new MeshBasicMaterial())
  for (const x of [-100, 100]) {
    const geometry = new BoxGeometry(2, 2, 2).translate(x, 0, 0)
    batch.addInstance(batch.addGeometry(geometry))
  }
  const input = benchmarkHouse()
  input.walls = [{ object: batch, levelIndex: 0 }]
  const snapshot = snapshotRoomInput(input)
  const parts = snapshot.input.walls[0]!.object.children as Mesh[]
  const sphere = spyOn(BufferGeometry.prototype, 'computeBoundingSphere')
  try {
    expect(parts.map((part) => new Box3().setFromObject(part).getCenter(new Vector3()).x)).toEqual([
      -100, 100,
    ])
    expect(parts.map((part) => part.geometry.boundingSphere?.radius)).toEqual([
      Math.sqrt(3),
      Math.sqrt(3),
    ])
    const ray = new Raycaster(new Vector3(-100, 0, 10), new Vector3(0, 0, -1))
    expect(ray.intersectObjects(parts).length).toBeGreaterThan(0)
    expect(sphere).not.toHaveBeenCalled()
  } finally {
    sphere.mockRestore()
    snapshot.dispose()
  }
})

test('door bounds can be interrupted between openings', () => {
  const input = benchmarkHouse()
  const lighting = new RoomLighting()
  const job = lighting.prepare(input)
  let boxes = 0
  const original = Box3.prototype.setFromObject
  const bounds = spyOn(Box3.prototype, 'setFromObject').mockImplementation(function (
    this: Box3,
    ...args: Parameters<typeof original>
  ) {
    boxes++
    return original.apply(this, args)
  })
  try {
    let total = 0
    while (true) {
      boxes = 0
      const done = job.advance(0)
      expect(boxes).toBeLessThanOrEqual(1)
      total += boxes
      if (done) break
    }
    expect(total).toBeGreaterThanOrEqual(48)
    job.commit()
  } finally {
    bounds.mockRestore()
    job.cancel()
    lighting.dispose()
  }
})

test('atlas, directory and texture uploads remain interruptible within their work chunks', () => {
  const map = new RoomMap()
  const levels = Array.from({ length: 3 }, (_, i) => ({ y: i * 3, building: i }))
  const rooms = levels.map((_, i) => ({
    level: i,
    polygon: [
      [i * 1000, 0],
      [i * 1000 + 50, 0],
      [i * 1000 + 50, 50],
      [i * 1000, 50],
    ] as [number, number][],
  }))
  let atlasWrites = 0,
    boxes = 0,
    cells = 0,
    indexWrites = 0,
    clusters = 0
  let atlas: Uint8Array
  Object.defineProperty(map, 'atlas', {
    configurable: true,
    get: () => atlas,
    set: (value: Uint8Array) => {
      atlas = new Proxy(value, {
        get: (target, key) => {
          const value = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
        set: (target, key, value) => {
          if (typeof key === 'string' && /^\d+$/.test(key)) atlasWrites++
          return Reflect.set(target, key, value)
        },
      })
    },
  })
  const push = Array.prototype.push
  const pushed = spyOn(Array.prototype, 'push').mockImplementation(function (
    this: any[],
    ...values: any[]
  ) {
    if (values[0] && typeof values[0] === 'object' && 'building' in values[0] && 'x0' in values[0])
      boxes++
    if ((map as any).dirLists.includes(this)) cells++
    return push.apply(this, values)
  })
  const NativeFloat32 = Float32Array
  // Charge actual index-buffer writes, including scalar entries, without wall-clock timing noise.
  globalThis.Float32Array = new Proxy(NativeFloat32, {
    construct(target, args) {
      const array = Reflect.construct(target, args)
      if (!(map as any).dirW) return array
      return new Proxy(array, {
        get(target, key) {
          const value = Reflect.get(target, key, target)
          if (key === 'set')
            return (values: ArrayLike<number>, offset: number) => {
              if (target.length !== (map as any).levelData.length && values.length === 8) clusters++
              return target.set(values, offset)
            }
          return typeof value === 'function' ? value.bind(target) : value
        },
        set(target, key, value) {
          if (typeof key === 'string' && /^\d+$/.test(key)) indexWrites++
          return Reflect.set(target, key, value)
        },
      })
    },
  })
  const steps = map.buildSteps(levels, rooms)
  let totalAtlas = 0,
    totalBoxes = 0,
    totalCells = 0,
    totalIndex = 0,
    totalClusters = 0
  let previousTextures = [map.u.index.value, map.u.levels.value, map.u.atlas.value]
  try {
    while (true) {
      atlasWrites = boxes = cells = indexWrites = clusters = 0
      const result = steps.next()
      expect(atlasWrites).toBeLessThanOrEqual(TILE * TILE * 2)
      expect(boxes).toBeLessThanOrEqual(1)
      expect(cells).toBeLessThanOrEqual(1)
      expect(indexWrites).toBeLessThanOrEqual(256)
      expect(clusters).toBeLessThanOrEqual(1)
      if (clusters && totalClusters) expect(indexWrites).toBeLessThanOrEqual(1)
      totalClusters += clusters
      const nextTextures = [map.u.index.value, map.u.levels.value, map.u.atlas.value]
      expect(
        nextTextures.filter((texture, i) => texture !== previousTextures[i]).length,
      ).toBeLessThanOrEqual(1)
      if (nextTextures[0] !== previousTextures[0]) expect(indexWrites).toBe(0)
      previousTextures = nextTextures
      totalAtlas += atlasWrites
      totalBoxes += boxes
      totalCells += cells
      totalIndex += indexWrites
      if (result.done) break
    }
    expect(totalAtlas).toBeGreaterThan(TILE * TILE * 2)
    expect(totalBoxes).toBe(3)
    expect(totalCells).toBeGreaterThan(1)
    expect(totalIndex).toBeGreaterThan(256)
    expect(map.roomAt(25, 1, 25)).toBe(0)
  } finally {
    steps.return(undefined)
    globalThis.Float32Array = NativeFloat32
    pushed.mockRestore()
    map.dispose()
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
    zones: [
      {
        id: 'room',
        levelIndex: 0,
        polygon: [
          [0, 0],
          [8, 0],
          [8, 4],
          [0, 4],
        ],
      },
    ],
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
    input.zones.push({
      id: 'west',
      levelIndex: 1,
      open: true,
      polygon: [
        [-1.6, 0],
        [0, 0],
        [0, 1.6],
        [-1.6, 1.6],
      ],
    })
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

test('sliced preparation budgets snapshot and rest-pose work and restores before every yield', () => {
  const input = benchmarkHouse(),
    lighting = new RoomLighting()
  let now = 0,
    posed = false,
    poses = 0,
    copies = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const position = input.walls[0]!.object as Mesh
  const attributePrototype = Object.getPrototypeOf(position.geometry.getAttribute('position'))
  const cloneAttribute = attributePrototype.clone
  const copy = spyOn(attributePrototype, 'clone').mockImplementation(function (
    this: unknown,
    ...args: unknown[]
  ) {
    now += 1
    copies++
    return cloneAttribute.apply(this, args)
  })
  try {
    const job = lighting.prepare(input, {
      sliced: true,
      restOpening: () => {
        posed = true
        poses++
        now += 1
        return () => {
          posed = false
        }
      },
    })
    expect(copies).toBe(0)
    expect(poses).toBe(0)
    let turns = 0
    while (true) {
      const start = now
      const done = job.advance(3)
      expect(now - start).toBeLessThanOrEqual(4) // one mesh may copy position and index together
      expect(posed).toBe(false)
      turns++
      if (done) break
    }
    expect(turns).toBeGreaterThan(100)
    expect(poses).toBe(input.openings.length)
    job.commit()
    const full = new RoomLighting()
    full.build(input)
    expect(textures(lighting)).toEqual(textures(full))
    full.dispose()
    // Cancellation halfway through copying releases the allocated snapshot geometry.
    const dispose = spyOn(BufferGeometry.prototype, 'dispose')
    const cancelled = lighting.prepare(input, { sliced: true })
    for (let i = 0; i < input.zones.length + 2; i++) cancelled.advance(0)
    cancelled.cancel()
    expect(dispose).toHaveBeenCalled()
    dispose.mockRestore()
  } finally {
    copy.mockRestore()
    clock.mockRestore()
    lighting.dispose()
  }
})
