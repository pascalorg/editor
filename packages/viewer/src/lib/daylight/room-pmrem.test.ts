// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  Color,
  DirectionalLight,
  InstancedMesh,
  Mesh,
  MeshPhysicalMaterial,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector3,
} from 'three'
import { Fn, float, uniform, vec3, vec4 } from 'three/tsl'
import { type MeshStandardNodeMaterial, NodeMaterial, WebGPURenderer } from 'three/webgpu'
import { scenePassLayers } from '../layers'
import { setExpAbFlagsForTests } from './exp-ab-flags'
import { cameraProbePending, RoomBakeBudget } from './room-bake-budget'
import { daylightRoomContext } from './room-context'
import { RoomProbeCapture, roomProbeBindings, roomProbeBox } from './room-pmrem'
import { daylightRooms } from './rooms'

const room = {
  bounds: new Box3(new Vector3(-2, 0, 0), new Vector3(4, 3, 5)),
  portals: [],
  centroid: new Vector3(1, 0, 3),
  ceilingY: 3,
  enclosed: true,
  levelIndex: 0,
  zone: {
    polygon: [
      [-2, 0],
      [4, 0],
      [4, 5],
      [-2, 5],
    ],
  },
} as Parameters<typeof roomProbeBox>[0]

test('projection bounds and the interior-point probe follow the presented storey', () => {
  const probe = roomProbeBox(room, 7)!
  expect(probe.box.min.toArray()).toEqual([-2, 7, 0])
  expect(probe.box.max.toArray()).toEqual([4, 10, 5])
  expect(probe.origin.toArray()).toEqual([1, 8.5, 3])
  expect(roomProbeBox({ ...room, enclosed: false }, 0)).toBeNull()
})

test('drag and revision interrupt a partial cube; publish complete rooms individually and release removed layers', () => {
  // Exercise the real cube/PMREM camera sequencing, replacing GPU draws at the renderer boundary.
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  scene.background = new Color('red')
  const beautyLighting = renderer.lighting
  const faceLighting = new Set<typeof beautyLighting>()
  const shadowMap = Object.assign(renderer.shadowMap, { autoUpdate: true, needsUpdate: true })
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.needsUpdate = true
  scene.add(sun)
  const geometry = new BoxGeometry()
  geometry.computeBoundingSphere()
  const near = new Mesh(geometry)
  const halo = new Mesh(geometry)
  halo.material.userData.isLampGlow = true
  const mirror = new Mesh(geometry)
  mirror.material.userData.isPlanarMirror = true
  const far = new Mesh(geometry)
  far.position.x = 100
  far.updateMatrixWorld()
  const batch = new InstancedMesh(geometry, near.material, 1)
  batch.matrixWorld.copy(far.matrixWorld)
  const forwarded: unknown[] = []
  renderer.renderObject = (obj) => {
    forwarded.push(obj)
  }
  const draws: number[] = []
  renderer.render = (object, camera) => {
    if (object !== scene) return
    expect(camera.layers.mask).toBe(scenePassLayers().mask)
    expect(renderer.lighting).not.toBe(beautyLighting)
    faceLighting.add(renderer.lighting)
    expect(shadowMap).toMatchObject({ autoUpdate: false, needsUpdate: false })
    expect(sun.shadow.autoUpdate).toBe(false)
    expect(sun.shadow.needsUpdate).toBe(false)
    forwarded.length = 0
    const renderObject = renderer.getRenderObjectFunction()!
    for (const obj of [near, halo, mirror, far, batch])
      renderObject(
        obj,
        scene,
        camera,
        geometry,
        obj.material,
        null as never,
        null as never,
        null as never,
      )
    expect(forwarded).toEqual([near])
    draws.push(renderer.getActiveCubeFace())
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const bindings = roomProbeBindings(renderer)
  const rooms = [room, { ...room, enclosed: false }, room]
  const frame = (busy = false, revision = 'one', list = rooms) =>
    probes.update(scene, list, [0], [true], revision, busy, 0.1)
  const row = (index: number) => bindings.metadata.value.image.data[index * 12 + 3]
  for (let i = 0; i < 10; i++) frame(true)
  expect(draws).toEqual([])
  for (let i = 0; i < 6; i++) frame()
  expect(draws).toEqual([0, 1, 2])
  frame(true)
  for (let i = 0; i < 9; i++) frame()
  expect(draws.slice(3)).toEqual([0, 1, 2, 3, 4, 5])
  expect(row(0)).toBe(0)
  frame()
  expect([row(0), row(1), row(2)]).toEqual([1, 0, 0])
  for (let i = 0; i < 7; i++) frame()
  expect(row(2)).toBe(2)
  expect(renderer.getRenderTarget()).toBeNull()
  expect(scene.background.getHexString()).toBe('ff0000')
  expect(faceLighting.size).toBe(1)
  expect(renderer.lighting).toBe(beautyLighting)
  expect(shadowMap).toMatchObject({ autoUpdate: true, needsUpdate: true })
  expect(sun.shadow.autoUpdate).toBe(true)
  expect(sun.shadow.needsUpdate).toBe(true)
  const header = bindings.metadata.value
  probes.setPresented(false)
  expect(bindings.roomCount.value).toBe(0)
  probes.setPresented(true)
  expect(bindings.roomCount.value).toBe(3)
  expect(bindings.metadata.value).toBe(header)
  expect([row(0), row(2)]).toEqual([1, 2])
  expect(probes.hasPendingWork(rooms, [true])).toBe(false)
  frame(false, 'two')
  expect(bindings.roomCount.value).toBe(0)
  const empty: typeof rooms = []
  let releases = 0
  bindings.atlas.addEventListener('dispose', () => releases++)
  for (let i = 0; i < 7; i++) frame(false, 'three', empty)
  expect(releases).toBe(1)
  expect(bindings.atlas.width).toBe(1)
  probes.dispose()
})

test('prioritized order captures camera room first and selective invalidation recaptures only affected rooms', () => {
  const canvas = { width: 16, height: 16, style: {} } as HTMLCanvasElement
  const renderer = new WebGPURenderer({ canvas })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const renderedOrigins: number[] = []
  renderer.render = (object, camera) => {
    if (object !== scene) return
    if (renderer.getActiveCubeFace() === 0) renderedOrigins.push(camera.parent?.position.x ?? -1)
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const bindings = roomProbeBindings(renderer)
  const makeRoom = (x: number) =>
    ({
      ...room,
      centroid: new Vector3(x, 0, 3),
      zone: {
        polygon: [
          [x - 2, 0],
          [x + 2, 0],
          [x + 2, 5],
          [x - 2, 5],
        ],
      },
    }) as Parameters<typeof roomProbeBox>[0]

  const rooms = [makeRoom(0), makeRoom(10), makeRoom(20)]
  const order = [2, 0, 1]
  const row = (index: number) => bindings.metadata.value.image.data[index * 12 + 3]

  // 3 quiet frames + 6 faces (face 0 on frame 4) + 1 filter/publish = 10 frames for room 2.
  for (let i = 0; i < 10; i++) probes.update(scene, rooms, [0], [true], 'r1', false, 0.1, order)
  expect(renderedOrigins).toEqual([20])
  expect(bindings.roomCount.value).toBe(3)
  expect([row(0), row(1), row(2)]).toEqual([0, 0, 1])

  // Finish remaining rooms (room 0 -> layer 1, room 1 -> layer 2: 7 frames each = 14 frames).
  for (let i = 0; i < 14; i++) probes.update(scene, rooms, [0], [true], 'r1', false, 0.1, order)
  expect(renderedOrigins).toEqual([20, 0, 10])
  expect([row(0), row(1), row(2)]).toEqual([2, 3, 1])

  // Invalidate only room 0: room 1 and room 2 remain published and only room 0 is recaptured.
  probes.invalidateRooms([0])
  for (let i = 0; i < 7; i++) probes.update(scene, rooms, [0], [true], 'r1', false, 0.1, order)
  expect(renderedOrigins).toEqual([20, 0, 10, 0])
  expect([row(0), row(1), row(2)]).toEqual([2, 3, 1])
  probes.dispose()
})

test('outside receivers execute one analytical fallback shared by base and clearcoat', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const indoor = uniform(1).setName('probeIndoor').greaterThan(0.5)
  const fallback = uniform(0.125).setName('probeFallback')
  const mat = new NodeMaterial()
  mat.fragmentNode = Fn(() => {
    const base = vec3(0).toVar(),
      coat = vec3(0).toVar()
    roomProbeBindings(renderer).addRadiance(
      float(0),
      indoor,
      vec3(fallback),
      base,
      coat,
      vec3(0, 0, 1),
      float(0.5),
    )
    return vec4(base.add(coat), 1)
  })()
  const mesh = new Mesh(new BoxGeometry(), mat)
  const builder = (renderer.backend as any).createNodeBuilder(mesh, renderer)
  builder.camera = new PerspectiveCamera()
  builder.scene = new Scene()
  builder.build()
  const lines = (builder.fragmentShader as string).split('\n')
  const guard = lines.findIndex((line) => line.includes('if (') && line.includes('.probeIndoor'))
  expect(guard).toBeGreaterThan(0)
  const indent = lines[guard]!.match(/^\s*/)![0]
  const end = lines.findIndex((line, i) => i > guard && line.trimEnd() === `${indent}}`)
  const uses = lines.flatMap((line, i) => (line.includes('.probeFallback') ? [i] : []))
  expect(end).toBeGreaterThan(guard)
  expect(uses).toHaveLength(1)
  expect(uses[0]).toBeGreaterThan(end)
})

test('a higher-priority room takes the scratch cube at face zero and keeps its layer on revisit', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const faces: number[][] = []
  renderer.render = (object, camera) => {
    if (object === scene) faces.push([camera.parent!.position.x, renderer.getActiveCubeFace()])
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const rooms = [room, { ...room, centroid: new Vector3(12, 0, 3) }]
  const step = (order: number[]) =>
    probes.update(scene, rooms, [0], [true], 'stable', false, 0.1, order)
  for (let i = 0; i < 6; i++) step([0, 1])
  expect(faces.at(-1)).toEqual([1, 2])
  for (let i = 0; i < 7; i++) step([1, 0])
  expect(faces.slice(3)).toEqual(Array.from({ length: 6 }, (_, face) => [12, face]))
  probes.invalidateRooms([1])
  step([1, 0])
  expect(faces.at(-1)).toEqual([12, 0])
  for (let i = 0; i < 13; i++) step([1, 0])
  const count = faces.length
  expect(step([0, 1])).toBe(false)
  expect(faces.length).toBe(count)
  probes.dispose()
})

test('PMREM far planes reach the open-plan envelope on each cube face', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const target = { ...room, zone: { ...room.zone, group: 'gallery' } }
  const neighbor = { ...target, bounds: new Box3(new Vector3(4, 0, 0), new Vector3(22, 5, 5)) }
  const planes: number[] = []
  renderer.render = (object, camera) => {
    if (object === scene) planes.push((camera as PerspectiveCamera).far)
  }
  const rooms = [target, neighbor]
  for (let frame = 0; frame < 9; frame++)
    probes.update(scene, rooms, [0], [true], 'one', false, 0.1)
  // Target origin x=1. The east wall at 22 receives 0.5m padding and 1m far-plane clearance.
  expect(planes).toHaveLength(6)
  expect(Math.max(...planes)).toBeCloseTo(22.5)
  probes.dispose()
})

test('each admitted PMREM update renders at most one perspective face', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const faces: number[] = []
  renderer.render = (object, camera) => {
    if (object !== scene) return
    expect((camera as PerspectiveCamera).isPerspectiveCamera).toBe(true)
    expect('isArrayCamera' in camera).toBe(false)
    faces.push(renderer.getActiveCubeFace())
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const rooms = [room]
  for (let frame = 0; frame < 24; frame++) {
    const before = faces.length
    const allowed = frame % 2 === 0
    probes.update(scene, rooms, [0], [true], 'stable', false, 0.1, [0], allowed)
    expect(faces.length - before).toBeLessThanOrEqual(allowed ? 1 : 0)
  }
  expect(faces).toEqual([0, 1, 2, 3, 4, 5])
  probes.dispose()
})

test('camera cube slices retain depth, use stable capture shaders, and publish six filtered mips', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene(),
    rooms = [room]
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const map = new Texture()
  const mesh = new Mesh(
    new BoxGeometry(),
    new MeshPhysicalMaterial({
      color: 0x3377aa,
      metalness: 0.6,
      map,
      emissiveMap: map,
      roughness: 0.35,
      sheen: 1,
      clearcoat: 1,
    }),
  )
  const second = mesh.material.clone()
  second.clearcoat = 0
  second.sheen = 0
  let now = 1
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const captured: MeshStandardNodeMaterial[] = []
  const mipUpdates: boolean[] = []
  const filters = new Set()
  const clears: boolean[] = [],
    mips: number[] = []
  renderer.renderObject = (...args) => {
    captured.push(args[4] as MeshStandardNodeMaterial)
    now += 6
  }
  renderer.render = (obj, cam) => {
    if (obj !== scene) {
      filters.add((obj as Mesh).material)
      mips.push(renderer.getActiveMipmapLevel())
      return
    }
    clears.push(renderer.autoClear)
    for (const material of [mesh.material, second]) {
      renderer.getRenderObjectFunction()!(
        mesh,
        scene,
        cam,
        mesh.geometry,
        material,
        null,
        null!,
        null!,
      )
    }
    mipUpdates.push(renderer.getRenderTarget()!.texture.mipmapsAutoUpdate)
  }
  try {
    for (let frame = 0; frame < 16; frame++) {
      probes.update(scene, rooms, [0], [true], 'stable', false, 0.1, [0])
      expect(cameraProbePending(renderer, rooms, 0)).toBe(frame >= 3 && frame < 5)
    }
    expect(clears).toEqual(Array.from({ length: 12 }, (_, i) => i % 2 === 0))
    expect(mips).toEqual([0, 1, 2, 3, 4, 5])
    expect(filters.size).toBe(1)
    expect(mipUpdates).toEqual([...Array(11).fill(false), true])
    expect(captured).toHaveLength(12)
    const [a, b] = captured
    expect(a!.isMeshStandardNodeMaterial).toBe(true)
    expect(a!.map).toBe(map)
    expect(a!.customProgramCacheKey()).toBe(b!.customProgramCacheKey())
    expect(a!.metalness).toBe(0.6)
    expect(a!.roughness).toBe(0.35)
    expect(captured.every((m, i) => m === captured[i % 2])).toBe(true)
    const releases = [0, 0, 0]
    a!.addEventListener('dispose', () => releases[0]++)
    b!.addEventListener('dispose', () => releases[1]++)
    map.addEventListener('dispose', () => releases[2]++)
    mesh.material.dispose()
    expect(releases).toEqual([1, 0, 0])
    probes.dispose()
    expect(releases).toEqual([1, 1, 0])
  } finally {
    clock.mockRestore()
  }
})

test('a background reflection waits until the current camera GI tile releases its priority', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene(),
    rooms = [room, { ...room }]
  const faces: number[] = []
  renderer.render = (obj) => {
    if (obj === scene) faces.push(renderer.getActiveCubeFace())
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const active = spyOn(daylightRooms.gi, 'prioritizes').mockReturnValue(true)
  try {
    const advance = () => probes.update(scene, rooms, [0], [true], 'stable', false, 0.1, [1, 0])
    for (let i = 0; i < 20; i++) advance()
    expect(faces).toEqual([0, 1, 2, 3, 4, 5])
    expect(active).toHaveBeenLastCalledWith(renderer, rooms[1])
    expect(probes.hasPendingWork(rooms, [true])).toBe(true)
    active.mockReturnValue(false)
    for (let i = 0; i < 7; i++) advance()
    expect(faces.slice(6)).toEqual([0, 1, 2, 3, 4, 5])
    expect(probes.hasPendingWork(rooms, [true])).toBe(false)
  } finally {
    active.mockRestore()
    probes.dispose()
  }
})

test('camera reflection reserves the first admitted frame after a busy queue', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  const rooms = [room]
  const capture = new RoomProbeCapture(renderer, daylightRoomContext())
  try {
    for (let i = 0; i < 8; i++)
      expect(
        capture.update(new Scene(), rooms, [0], [true], 'stable', false, 0.1, [0], false),
      ).toBe(false)
    expect(cameraProbePending(renderer, rooms, 0)).toBe(true)
    capture.update(new Scene(), rooms, [0], [true], 'stable', true, 0.1, [0], false)
    expect(cameraProbePending(renderer, rooms, 0)).toBe(false)
  } finally {
    capture.dispose()
  }
})

test('bounded LRU pmremCap caps allocated atlas layers, unpublishes victims, and protects active/camera rooms', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  renderer.render = () => {}
  const scene = new Scene()
  const fourRooms = [0, 1, 2, 3].map((i) => ({
    ...room,
    bounds: new Box3(new Vector3(i * 10 - 2, 0, 0), new Vector3(i * 10 + 4, 3, 5)),
    centroid: new Vector3(i * 10 + 1, 0, 3),
  })) as Parameters<typeof roomProbeBox>[0][]

  setExpAbFlagsForTests({ perf: true, pmremCap: 2 })
  const capture = new RoomProbeCapture(renderer, daylightRoomContext())
  const bindings = roomProbeBindings(renderer)
  try {
    // Capture initial top-2 rooms in order [0, 1, 2, 3]
    for (let i = 0; i < 30; i++) {
      capture.update(scene, fourRooms, [0], [true], 'stable', false, 0.1, [0, 1, 2, 3], true)
    }
    const statsBefore = capture.getStats()
    expect(statsBefore.cap).toBe(2)
    expect(statsBefore.totalCandidates).toBe(4)
    expect(statsBefore.allocatedLayers).toBe(2)
    expect(statsBefore.evictions).toBe(0)
    expect(statsBefore.residentRooms.sort()).toEqual([0, 1])

    const metaData = () => (bindings.metadata.value as { image: { data: Float32Array } }).image.data
    expect(metaData()[0 * 12 + 3]).toBeGreaterThan(0)
    expect(metaData()[1 * 12 + 3]).toBeGreaterThan(0)
    expect(metaData()[2 * 12 + 3]).toBe(0)
    expect(metaData()[3 * 12 + 3]).toBe(0)

    // Move camera into room 3 with priority [3, 2, 0, 1]: both LRU rooms 0 & 1 get evicted & unpublished cleanly.
    for (let i = 0; i < 30; i++) {
      capture.update(scene, fourRooms, [0], [true], 'stable', false, 0.1, [3, 2, 0, 1], true)
    }
    const statsAfter = capture.getStats()
    expect(statsAfter.allocatedLayers).toBe(2)
    expect(statsAfter.evictions).toBe(2)
    expect(statsAfter.residentRooms.sort()).toEqual([2, 3])
    expect(metaData()[0 * 12 + 3]).toBe(0)
    expect(metaData()[1 * 12 + 3]).toBe(0)
    expect(metaData()[2 * 12 + 3]).toBeGreaterThan(0)
    expect(metaData()[3 * 12 + 3]).toBeGreaterThan(0)

    // Switch order mid-capture so room 0 enters while room 2 is actively capturing: active/camera rooms stay protected.
    capture.invalidateRooms([2])
    capture.update(scene, fourRooms, [0], [true], 'stable', false, 0.1, [2, 3, 0, 1], true)
    capture.update(scene, fourRooms, [0], [true], 'stable', false, 0.1, [0, 3, 1, 2], true)
    const mid = capture.getStats()
    expect(mid.residentRooms).toContain(0)
    expect(mid.residentRooms).toContain(2)
  } finally {
    capture.dispose()
    setExpAbFlagsForTests(null)
  }
})

test('bounded LRU pmremCap preserves incoming priority rooms without thrashing, reports physicalLayers >= 2, and tracks publishedRooms cleanly', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  let failRender = false
  renderer.render = () => {
    if (failRender) throw new Error('simulated cube face failure')
  }
  const scene = new Scene()
  const threeRooms = [0, 1, 2].map((i) => ({
    ...room,
    bounds: new Box3(new Vector3(i * 10 - 2, 0, 0), new Vector3(i * 10 + 4, 3, 5)),
    centroid: new Vector3(i * 10 + 1, 0, 3),
  })) as Parameters<typeof roomProbeBox>[0][]

  setExpAbFlagsForTests({ perf: true, pmremCap: 2 })
  const capture = new RoomProbeCapture(renderer, daylightRoomContext())
  const bindings = roomProbeBindings(renderer)
  let capTwoBytes = 0
  try {
    // Settle initial resident LRU order [0, 1]
    for (let i = 0; i < 30; i++) {
      capture.update(scene, threeRooms, [0], [true], 'stable', false, 0.1, [0, 1, 2], true)
    }
    expect(capture.getStats().evictions).toBe(0)
    expect(capture.getStats().publishedRooms.sort()).toEqual([0, 1])

    // Request [2, 0] when resident LRU is [0, 1]: must evict 1 ONCE and preserve already-published 0!
    capture.update(scene, threeRooms, [0], [true], 'stable', false, 0.1, [2, 0], true)
    const afterPromote = capture.getStats()
    capTwoBytes = afterPromote.estimatedAtlasBytes
    expect(afterPromote.evictions).toBe(1)
    expect(afterPromote.residentRooms.sort()).toEqual([0, 2])
    expect(afterPromote.publishedRooms).toEqual([0])
    const metaData = () => (bindings.metadata.value as { image: { data: Float32Array } }).image.data
    expect(metaData()[0 * 12 + 3]).toBeGreaterThan(0)
    expect(metaData()[1 * 12 + 3]).toBe(0)

    // Simulated capture failure keeps failed room out of publishedRooms
    failRender = true
    for (let i = 0; i < 10; i++) {
      capture.update(scene, threeRooms, [0], [true], 'stable', false, 0.1, [2, 0], true)
    }
    expect(capture.getStats().pendingRooms).toEqual([])
    expect(capture.getStats().publishedRooms).toEqual([0])
  } finally {
    capture.dispose()
    setExpAbFlagsForTests(null)
  }

  // pmremCap=1 still allocates 2 physical layers in TextureArray and accurately reports them
  failRender = false
  setExpAbFlagsForTests({ perf: true, pmremCap: 1 })
  const capOne = new RoomProbeCapture(renderer, daylightRoomContext())
  try {
    for (let i = 0; i < 12; i++) {
      capOne.update(scene, threeRooms, [0], [true], 'stable', false, 0.1, [0, 1, 2], true)
    }
    const statsOne = capOne.getStats()
    expect(statsOne.allocatedLayers).toBe(1)
    expect(statsOne.physicalLayers).toBe(2)
    expect(statsOne.estimatedAtlasBytes).toBe(capTwoBytes)
  } finally {
    capOne.dispose()
    setExpAbFlagsForTests(null)
  }
})

test('mid-filter recapture failure unpublishes partial writes and busy revision reset accounts retained atlas bytes', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const threeRooms = [0, 1, 2].map((i) => ({
    ...room,
    bounds: new Box3(new Vector3(i * 10 - 2, 0, 0), new Vector3(i * 10 + 4, 3, 5)),
    centroid: new Vector3(i * 10 + 1, 0, 3),
  })) as Parameters<typeof roomProbeBox>[0][]

  let failMipLevel: number | null = null
  const renderedFilterMips: number[] = []
  renderer.render = (obj) => {
    if (obj !== scene) {
      const mip = renderer.getActiveMipmapLevel()
      renderedFilterMips.push(mip)
      if (failMipLevel !== null && mip === failMipLevel) {
        throw new Error(`simulated filter mip ${mip} failure`)
      }
    }
  }

  setExpAbFlagsForTests({ perf: true, pmremCap: 2 })
  const capture = new RoomProbeCapture(renderer, daylightRoomContext())
  const bindings = roomProbeBindings(renderer)
  try {
    // Capture & publish initial resident rooms [0, 1]
    for (let i = 0; i < 30; i++) {
      capture.update(scene, threeRooms, [0], [true], 'stable', false, 0.1, [0, 1, 2], true)
    }
    const metaData = () => (bindings.metadata.value as { image: { data: Float32Array } }).image.data
    const baselineStats = capture.getStats()
    expect(baselineStats.publishedRooms.sort()).toEqual([0, 1])
    expect(metaData()[0 * 12 + 3]).toBeGreaterThan(0)
    expect(baselineStats.physicalLayers).toBe(2)
    expect(baselineStats.width).toBe(512)
    expect(baselineStats.height).toBe(256)
    expect(baselineStats.estimatedAtlasBytes).toBeGreaterThan(0)

    // Invalidate already-published room 0 and fail on mip 3 during filter (after mips 0..2 ran)
    renderedFilterMips.length = 0
    failMipLevel = 3
    capture.invalidateRooms([0])
    for (let i = 0; i < 7; i++) {
      capture.update(scene, threeRooms, [0], [true], 'stable', false, 0.1, [0, 1, 2], true)
    }
    expect(renderedFilterMips).toEqual([0, 1, 2, 3])
    expect(metaData()[0 * 12 + 3]).toBe(0)
    expect(capture.getStats().publishedRooms).toEqual([1])
    expect(capture.getStats().pendingRooms).toEqual([])

    // Busy revision reset clears allocatedLayers while faithfully reporting retained GPU atlas bytes
    capture.update(scene, threeRooms, [0], [true], 'rev-busy', true, 0.1, [0, 1, 2], true)
    const busyStats = capture.getStats()
    expect(busyStats.allocatedLayers).toBe(0)
    expect(busyStats.physicalLayers).toBe(bindings.atlas.depth)
    expect(busyStats.width).toBe(512)
    expect(busyStats.height).toBe(256)
    expect(busyStats.estimatedAtlasBytes).toBe(baselineStats.estimatedAtlasBytes)

    capture.dispose()
    const disposedStats = capture.getStats()
    expect(disposedStats.physicalLayers).toBe(0)
    expect(disposedStats.width).toBe(0)
    expect(disposedStats.height).toBe(0)
    expect(disposedStats.estimatedAtlasBytes).toBe(0)
  } finally {
    capture.dispose()
    setExpAbFlagsForTests(null)
  }
})

test('a camera move reuses an empty layer before evicting an existing reflection', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  renderer.render = () => {}
  const scene = new Scene()
  const rooms = [room, { ...room }, { ...room }]
  setExpAbFlagsForTests({ perf: true, pmremCap: 2 })
  const capture = new RoomProbeCapture(renderer, daylightRoomContext())
  try {
    for (let i = 0; i < 20 && !capture.getStats().publishedRooms.length; i++)
      capture.update(scene, rooms, [0], [true], 'stable', false, 0.1, [0, 1, 2])
    expect(capture.getStats().publishedRooms).toEqual([0])
    capture.update(scene, rooms, [0], [true], 'stable', false, 0.1, [2])
    expect(capture.getStats().publishedRooms).toEqual([0])
    expect(capture.getStats().pendingRooms).toEqual([2])
  } finally {
    capture.dispose()
    setExpAbFlagsForTests(null)
  }
})

test('entering a disjoint priority window keeps seven published layers while the camera cube bakes', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(sun)
  let attemptedRefresh = false
  renderer.render = (object) => {
    if (object !== scene) return
    // r187 can request depth when a shader first encounters a light.
    sun.shadow.needsUpdate = true
    attemptedRefresh ||= sun.shadow.needsUpdate
  }
  setExpAbFlagsForTests({ perf: true, pmremCap: 8 })
  const rooms = Array.from({ length: 16 }, () => room)
  const capture = new RoomProbeCapture(renderer, daylightRoomContext())
  const tick = (order: number[]) =>
    capture.update(scene, rooms, [0], [true], 'stable', false, 0.1, order)
  try {
    const order = rooms.map((_, i) => i)
    for (let i = 0; i < 80; i++) tick(order)
    expect(capture.getStats().publishedRooms).toHaveLength(8)
    order.reverse()
    capture.update(scene, rooms, [0], [true], 'stable', false, 0.1, order, false)
    expect(capture.hasPendingWork(rooms, [true])).toBe(true)
    expect(capture.getStats().evictions).toBe(0)
    for (let i = 0; i < 6; i++) tick(order)
    expect(capture.getStats().evictions).toBe(1)
    expect(capture.getStats().publishedRooms).toHaveLength(7)
    tick(order)
    expect(capture.getStats().publishedRooms).toContain(15)
    expect(capture.hasPendingWork(rooms, [true])).toBe(true)
    for (let i = 0; i < 80 && capture.hasPendingWork(rooms, [true]); i++) tick(order)
    expect(capture.getStats().publishedRooms.sort((a, b) => b - a)).toEqual(order.slice(0, 8))
    expect(capture.getStats().evictions).toBe(8)
    expect(capture.hasPendingWork(rooms, [true])).toBe(false)
    expect(attemptedRefresh).toBe(false)
    expect(sun.shadow.needsUpdate).toBe(false)
  } finally {
    capture.dispose()
    setExpAbFlagsForTests(null)
  }
})

test('a deferred cube releases priority and stops requesting frames until re-entry', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const camera = new PerspectiveCamera(60, 1, 0.05, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  let faces = 0
  renderer.render = (object) => {
    if (object === scene) faces++
  }
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const rooms = [room]
  const tick = () => probes.update(scene, rooms, [0], [true], 'stable', false, 0.1, [0])
  camera.position.set(1, 1, 450)
  for (let i = 0; i < 30; i++) tick()
  expect(probes.hasPendingWork(rooms, [true])).toBe(false)
  expect(faces).toBe(0)
  camera.position.z = 30
  for (let i = 0; i < 4; i++) tick()
  expect(faces).toBe(1)
  expect(cameraProbePending(renderer, rooms, 0)).toBe(true)
  camera.rotation.y = Math.PI
  for (let i = 0; i < 12; i++) tick()
  expect(faces).toBe(1)
  expect(cameraProbePending(renderer, rooms, 0)).toBe(false)
  expect(probes.hasPendingWork(rooms, [true])).toBe(false)
  camera.position.z = 1
  for (let i = 0; i < 12; i++) tick()
  expect(probes.getStats().publishedRooms).toEqual([0])
  probes.dispose()
})

test('398 rooms discover candidates behind a fence, then finish the camera cube before a reshuffled tail', () => {
  const renderer = new WebGPURenderer({
    canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  const scene = new Scene()
  const camera = new PerspectiveCamera(55, 1, 0.1, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  const rooms = Array.from({ length: 398 }, (_, i) => ({
    ...room,
    centroid: new Vector3(1, i * 3, 3),
    ceilingY: i * 3 + 3,
    bounds: room.bounds.clone().translate(new Vector3(0, i * 3, 0)),
  }))
  const budget = new RoomBakeBudget()
  setExpAbFlagsForTests({ perf: true, pmremCap: 8 })
  const probes = new RoomProbeCapture(renderer, daylightRoomContext())
  const mesh = new Mesh(new BoxGeometry(), new MeshPhysicalMaterial())
  mesh.frustumCulled = false
  let now = 0,
    draws = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  const faces: number[][] = []
  renderer.renderObject = () => {
    now += 0.015
    if (++draws % 144 === 0) renderer.info.memory.programs += 2
  }
  renderer.render = (object, view) => {
    if (object !== scene) return
    faces.push([view.parent!.position.y, renderer.getActiveCubeFace()])
    const draw = renderer.getRenderObjectFunction()!
    for (let i = 0; i < 432; i++)
      draw(mesh, scene, view, mesh.geometry, mesh.material, null, null!, null!)
  }
  const step = (first: number, busy = false, allowed = true) => {
    const order = [first, ...Array.from({ length: 397 }, (_, i) => (i + first + 1) % 398)]
    if (faces.length % 4) order.splice(1, 397, ...order.slice(1).reverse())
    const start = now
    budget.beginFrame(start)
    const result = probes.update(
      scene,
      rooms,
      [0],
      [true],
      'stable',
      busy,
      0.12,
      order,
      allowed && budget.canSubmit(now, busy),
      undefined,
      { budget, cameraMotionOnly: busy },
    )
    if (result) budget.charge(now - start)
    now = start + 120
    return result
  }
  try {
    camera.position.set(1, 1, 126)
    for (let i = 0; i < 12; i++) expect(step(0)).toBe(false)
    expect(probes.getStats().totalCandidates).toBe(0)
    camera.position.set(1, 1, 3)
    for (let i = 0; i < 6; i++) expect(step(0, false, false)).toBe(false)
    expect(probes.getStats()).toMatchObject({ totalCandidates: 398, allocatedLayers: 0 })
    // A 6.48 ms face consumes over half of the 10 ms slice.
    for (let i = 0; i < 6; i++) {
      if (i === 1) {
        camera.position.x += 0.6
        expect(step(0, true)).toBe(false)
        expect(step(0)).toBe(false)
        expect(step(0)).toBe(false)
      }
      expect(step(0)).toBe(true)
      expect(cameraProbePending(renderer, rooms, 0)).toBe(true)
      expect(faces).toHaveLength(i + 1)
    }
    expect(probes.getStats().publishedRooms).toEqual([])
    step(0)
    expect(probes.getStats().publishedRooms).toEqual([0])
    expect(cameraProbePending(renderer, rooms, 0)).toBe(false)
    expect(faces).toEqual(Array.from({ length: 6 }, (_, i) => [1.5, i]))
    expect(draws).toBe(6 * 432)
    for (let i = 0; i < 10; i++) {
      camera.position.y += 60
      expect(step((i + 1) * 20, true)).toBe(false)
    }
    for (let i = 0; i < 9; i++) step(200)
    expect(faces.slice(6)).toEqual(Array.from({ length: 6 }, (_, i) => [601.5, i]))
    expect(probes.getStats().publishedRooms).toContain(200)
  } finally {
    clock.mockRestore()
    probes.dispose()
    mesh.geometry.dispose()
    mesh.material.dispose()
    setExpAbFlagsForTests(null)
  }
})

test('only healthy camera queues share short faces and GI gets the slot after filtering', async () => {
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    for (const latency of [44, 45]) {
      const renderer = new WebGPURenderer({
        canvas: { width: 8, height: 8, style: {} } as HTMLCanvasElement,
      })
      renderer.hasInitialized = () => true
      const scene = new Scene()
      const rooms = [room]
      const capture = new RoomProbeCapture(renderer, daylightRoomContext())
      const budget = new RoomBakeBudget()
      const faces: number[] = []
      renderer.render = (obj) => {
        if (obj === scene) faces.push(renderer.getActiveCubeFace())
      }
      const update = () =>
        capture.update(scene, rooms, [0], [true], 'stable', false, 0.125, [0], true, undefined, {
          budget,
        })
      try {
        budget.charge(1, Promise.resolve())
        now += latency
        await Promise.resolve()
        for (let i = 0; i < 3; i++) expect(update()).toBe(i === 2)
        expect(faces).toEqual(latency === 44 ? [0, 1, 2, 3, 4, 5] : [0])
        for (let i = faces.length; i < 6; i++) {
          expect(update()).toBe(true)
          expect(faces).toHaveLength(i + 1)
        }
        expect(cameraProbePending(renderer, rooms, 0)).toBe(true)
        expect(update()).toBe(true)
        expect(capture.getStats().publishedRooms).toEqual([0])
        expect(cameraProbePending(renderer, rooms, 0)).toBe(false)
      } finally {
        capture.dispose()
      }
    }
  } finally {
    clock.mockRestore()
  }
})
