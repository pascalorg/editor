// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { LightProbeGrid } from 'three/addons/lighting/LightProbeGrid.js'
import {
  type ArrayCamera,
  BoxGeometry,
  DirectionalLight,
  DoubleSide,
  Group,
  Mesh,
  MeshPhysicalMaterial,
  type MeshStandardNodeMaterial,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu'
import { RoomBakeBudget } from './room-bake-budget'
import { RoomGIGrid, roomGridBounds } from './room-gi-grid'

afterEach(() => mock.restore())

function fixture() {
  const submitted = mock(() => Promise.resolve())
  const copy = mock()
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasInitialized = () => true
  Object.assign(renderer, {
    initRenderTarget: mock(),
    compute: mock(),
    copyTextureToTexture: copy,
  })
  Object.assign(renderer.backend, {
    device: { limits: { maxTextureDimension3D: 256 }, queue: { onSubmittedWorkDone: submitted } },
  })
  const scene = new Scene()
  const room = {
    zone: {
      polygon: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ] as [number, number][],
    },
    levelIndex: 0,
    portals: [] as Parameters<RoomGIGrid['tick']>[2][number]['portals'],
    enclosed: true,
    skyVisibility: 1,
    centroid: new Vector3(2, 0, 2),
    bounds: roomGridBounds(
      [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      0,
      3,
    ),
  }
  const rooms = [room]
  const grid = new RoomGIGrid()
  const bake = spyOn(LightProbeGrid.prototype, 'bake').mockImplementation(() => {})
  const tick = () =>
    grid.tick(renderer, scene, rooms, () => rooms.length - 1, 0.1, renderer.contextNode)
  return { tick, grid, rooms, room, renderer, bake, copy, submitted, scene }
}

test('skips blind and exterior rooms, captures two ordered passes, and publishes one tile atomically', async () => {
  const { grid, tick, rooms, room, bake, copy } = fixture()
  rooms.unshift({ ...room, skyVisibility: 0 }, { ...room, enclosed: false })
  for (let i = 0; i < 4; i++) tick()
  expect(bake).not.toHaveBeenCalled()
  for (let step = 0; step < 96; step++) {
    expect(grid.published.value).toBe(0)
    tick()
    expect(bake).toHaveBeenCalledTimes(step + 1)
    expect(bake.mock.calls[step][2]).toMatchObject({
      start: step % 48,
      count: 1,
      pass: Math.floor(step / 48),
    })
    tick() // GPU queue has yet to retire this capture
    expect(bake).toHaveBeenCalledTimes(step + 1)
    await Promise.resolve()
  }
  expect(grid.published.value).toBe(3)
  expect(grid.publishedRoomCount).toBe(1)
  expect(copy).toHaveBeenCalledTimes(1)
  expect(copy.mock.calls[0][3].toArray()).toEqual([0, 3, 0])
  expect(grid.blend.value).toBeLessThan(1)
  expect(grid.hasPendingWork(3)).toBe(true)
  for (let frame = 0; frame < 4; frame++) tick()
  expect(grid.blend.value).toBe(1)
  expect(grid.hasPendingWork(3)).toBe(false)
  grid.reset()
  expect(grid.published.value).toBe(0)
})

test('an edit discards an incomplete pass and waits for quiet before restarting at zero', async () => {
  const { grid, tick, bake, copy } = fixture()
  for (let i = 0; i < 9; i++) {
    tick()
    await Promise.resolve()
  }
  expect(bake.mock.calls.at(-1)[2].start).toBe(4)
  grid.reset()
  for (let i = 0; i < 4; i++) tick()
  expect(bake).toHaveBeenCalledTimes(5)
  tick()
  expect(bake.mock.calls.at(-1)[2]).toMatchObject({ start: 0, pass: 0 })
  expect(copy).not.toHaveBeenCalled()
})

test('capture failure restores the scene and leaves analytical lighting active', () => {
  const { grid, tick, bake, scene } = fixture()
  spyOn(console, 'warn').mockImplementation(() => {})
  bake.mockImplementation(() => {
    throw Error('capture')
  })
  for (let i = 0; i < 30; i++) tick()
  expect(bake).toHaveBeenCalledTimes(1)
  expect(scene.background).toBeNull()
  expect(grid.published.value).toBe(0)
  expect(grid.capturing.value).toBe(0)
})

test('prioritized order bakes camera room first, skips water reflectors and halos, and invalidates only affected rooms', async () => {
  const { grid, rooms, room, renderer, bake, copy, scene } = fixture()
  rooms.push({ ...room }, { ...room })
  const rendered: unknown[] = []
  renderer.renderObject = (...args) => {
    rendered.push(args[4])
  }

  bake.mockImplementation(() => {
    // Exercise the installed renderObject filter while bake is active.
    renderer.getRenderObjectFunction()?.(null, null, null, null, {
      userData: { isWaterReflector: true },
    })
    renderer.getRenderObjectFunction()?.(null, null, null, null, {
      userData: { isLampGlow: true },
    })
    renderer.getRenderObjectFunction()?.(null, null, null, null, {
      userData: { isPlanarMirror: true },
    })
    renderer.getRenderObjectFunction()?.(null, null, null, null, { userData: {} })
  })

  const publishedRooms: number[] = []
  const order = [2, 0, 1]
  for (let i = 0; i < 4; i++) {
    grid.tick(renderer, scene, rooms, () => 2, 0.1, renderer.contextNode, {
      order,
      onPublish: (ri) => publishedRooms.push(ri),
    })
  }
  for (let step = 0; step < 96; step++) {
    grid.tick(renderer, scene, rooms, () => 2, 0.1, renderer.contextNode, {
      order,
      onPublish: (ri) => publishedRooms.push(ri),
    })
    await Promise.resolve()
  }

  // Room 2 was baked first and published to its own tile slot (0, 3, 0).
  expect(publishedRooms).toEqual([2])
  expect(grid.lastPublished.value).toBe(2)
  expect(copy.mock.calls[0][3].toArray()).toEqual([0, 3, 0])
  // Only the ordinary mesh passes through.
  expect(rendered).toHaveLength(96)
  expect(renderer.getRenderObjectFunction()).toBeNull()

  // Complete room 0 as well.
  for (let step = 0; step < 96; step++) {
    grid.tick(renderer, scene, rooms, () => 0, 0.1, renderer.contextNode, {
      order,
      onPublish: (ri) => publishedRooms.push(ri),
    })
    await Promise.resolve()
  }
  expect(publishedRooms).toEqual([2, 0])

  // Invalidating only room 2 leaves room 0 baked and re-bakes room 2 next.
  grid.invalidateRooms([2])
  for (let i = 0; i < 5; i++) {
    grid.tick(renderer, scene, rooms, () => 2, 0.1, renderer.contextNode, {
      order,
      onPublish: (ri) => publishedRooms.push(ri),
    })
    await Promise.resolve()
  }
  for (let step = 0; step < 95; step++) {
    grid.tick(renderer, scene, rooms, () => 2, 0.1, renderer.contextNode, {
      order,
      onPublish: (ri) => publishedRooms.push(ri),
    })
    await Promise.resolve()
  }
  expect(publishedRooms).toEqual([2, 0, 2])
})

test('sequential capture revisits an invalidated earlier room after completing its current tile', async () => {
  const { grid, tick, rooms, room, copy } = fixture()
  rooms.push(room)
  for (let frame = 0; frame < 112; frame++) {
    tick()
    await Promise.resolve()
  }
  expect(copy).toHaveBeenCalledTimes(1)
  grid.invalidateRooms([0])
  for (let frame = 0; frame < 210; frame++) {
    tick()
    await Promise.resolve()
  }
  expect(copy.mock.calls.map((call) => call[3].x)).toEqual([0, 4, 0])
  grid.reset()
})

test('switching rooms during the bounce pass restarts private scratch and revisits submit nothing', async () => {
  const { grid, rooms, room, renderer, scene, bake, copy } = fixture()
  rooms.push(room)
  const advance = async (count: number, order: number[]) => {
    for (let i = 0; i < count; i++) {
      grid.tick(renderer, scene, rooms, () => order[0]!, 0.1, renderer.contextNode, { order })
      await Promise.resolve()
    }
  }
  await advance(60, [0, 1])
  expect(bake.mock.calls.at(-1)[2].pass).toBe(1)
  await advance(1, [1, 0])
  expect(bake.mock.calls.at(-1)[2]).toMatchObject({ pass: 0, start: 0 })
  expect(copy).not.toHaveBeenCalled()
  await advance(95, [1, 0])
  expect(copy.mock.calls[0][3].x).toBe(4)
  await advance(96, [0, 1])
  expect(copy.mock.calls[1][3].x).toBe(0)
  const calls = bake.mock.calls.length
  await advance(12, [1, 0])
  expect(bake).toHaveBeenCalledTimes(calls)
})

test('GI captures nearby doorway surfaces and skips exterior and upstairs static meshes', () => {
  const { grid, renderer, scene, rooms, bake, tick } = fixture()
  rooms[0]!.portals.push({
    center: new Vector3(4, 1, 2),
    normal: new Vector3(-1, 0, 0),
    width: 1,
    height: 2,
    gain: 1,
    neighbor: -1,
    kind: 2,
  })
  let filter: ReturnType<typeof renderer.getRenderObjectFunction> = null
  renderer.getRenderObjectFunction = () => filter
  renderer.setRenderObjectFunction = (fn) => {
    filter = fn
  }
  const draw = mock()
  renderer.renderObject = draw
  const mesh = new Mesh(new BoxGeometry(1, 1, 1))
  mesh.geometry.computeBoundingSphere()
  bake.mockImplementation(() => {
    for (const [x, y] of [
      [6, 1],
      [20, 1],
      [2, 5],
    ]) {
      mesh.position.set(x, y, 2)
      mesh.updateMatrixWorld()
      filter!(mesh, scene, null!, mesh.geometry, mesh.material, null, null!, null!)
    }
  })
  for (let i = 0; i < 8; i++) tick()
  expect(draw).toHaveBeenCalledTimes(1)
  expect(filter).toBeNull()
  grid.reset()
})

test('the installed bake cannot request shadow draws and restores beauty state after a failed draw', () => {
  const { grid, scene, renderer, bake, tick } = fixture()
  bake.mockRestore()
  const sun = new DirectionalLight(),
    hidden = new DirectionalLight()
  const group = new Group()
  group.visible = false
  group.add(hidden)
  scene.add(sun, group)
  sun.castShadow = hidden.castShadow = true
  hidden.shadow.autoUpdate = false
  sun.shadow.needsUpdate = true
  const beauty = renderer.lighting
  const descriptors = [sun, hidden].map((light) =>
    Object.getOwnPropertyDescriptor(light.shadow, 'needsUpdate'),
  )
  renderer.setScissorTest(true)
  const material = new Mesh().material
  scene.overrideMaterial = material
  let observed
  renderer.render = (object) => {
    if (object !== scene) return
    observed = {
      shadows: [sun, hidden].map((l) => [l.castShadow, l.shadow.autoUpdate, l.shadow.needsUpdate]),
      isolated: renderer.lighting !== beauty,
      override: scene.overrideMaterial,
      scissor: renderer.getScissorTest(),
    }
    throw Error('intentional draw failure')
  }
  Object.defineProperty(renderer, 'initialized', { value: true })
  spyOn(console, 'warn').mockImplementation(() => {})
  for (let i = 0; i < 8; i++) tick()
  expect(observed).toEqual({
    shadows: [
      [true, false, false],
      [true, false, false],
    ],
    isolated: true,
    override: null,
    scissor: false,
  })
  expect(renderer.lighting).toBe(beauty)
  expect(renderer.getScissorTest()).toBe(true)
  expect(scene.overrideMaterial).toBe(material)
  expect(sun.shadow.autoUpdate).toBe(true)
  expect(hidden.shadow.autoUpdate).toBe(false)
  expect(
    [sun, hidden].map((light) => Object.getOwnPropertyDescriptor(light.shadow, 'needsUpdate')),
  ).toEqual(descriptors)
  expect(grid.capturing.value).toBe(0)
})

test('reset ignores both outcomes of a previous session fence', async () => {
  for (const reject of [true, false]) {
    const { grid, tick, submitted, bake } = fixture()
    const old = Promise.withResolvers<void>(),
      current = Promise.withResolvers<void>()
    submitted.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    for (let i = 0; i < 8; i++) tick()
    const stale = grid.completion
    grid.reset()
    for (let i = 0; i < 8; i++) tick()
    const active = grid.completion
    expect(active).not.toBe(stale)
    if (reject) old.reject(Error('old queue'))
    else old.resolve()
    await stale
    expect(grid.completion).toBe(active)
    current.resolve()
    await active
    expect(tick()).toBe(true)
    expect(bake).toHaveBeenCalledTimes(3)
    grid.reset()
    mock.restore()
  }
})

test('denied GPU budget drains blind and unenclosed rooms', () => {
  const { grid, renderer, scene, rooms, room, bake } = fixture()
  rooms.splice(0, 1, { ...room, skyVisibility: 0 }, { ...room, enclosed: false })
  grid.tick(renderer, scene, rooms, () => 0, 0, renderer.contextNode, {
    canSubmit: false,
    order: [1, 0],
  })
  expect(grid.hasPendingWork(2)).toBe(false)
  expect(bake).not.toHaveBeenCalled()
})

test('GI far plane includes the farthest corner of an open-plan hall for every probe', () => {
  const { rooms, room, tick, bake } = fixture()
  Object.assign(room.zone, { group: 'gallery' })
  const bounds = room.bounds.clone()
  bounds.max.set(32, 7, 5)
  rooms.push({ ...room, bounds })
  for (let frame = 0; frame < 8; frame++) tick()
  const expected = new Vector3(32.5 - -1, 7.6 - -0.6, 5.5 - -1).length() + 1
  expect(bake.mock.calls[0][2].far).toBeCloseTo(expected)
})

test('slow perspective faces yield individually and only a complete SH input reaches projection', async () => {
  const { renderer, grid, scene, tick, bake, copy } = fixture()
  bake.mockRestore()
  Object.defineProperty(renderer, 'initialized', { value: true })
  let now = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  const faces: { forward: number[]; up: number[]; x: number; clear: boolean }[] = []
  const quads: unknown[] = []
  renderer.render = (object, camera) => {
    if (object !== scene) {
      quads.push((object as Mesh).material)
      return
    }
    const target = renderer.getRenderTarget()!
    expect('isArrayCamera' in camera).toBe(false)
    expect((camera as PerspectiveCamera).isPerspectiveCamera).toBe(true)
    expect([target.width, target.height, target.viewport.width]).toEqual([48, 8, 8])
    const forward = camera
      .getWorldDirection(new Vector3())
      .toArray()
      .map((n) => Math.round(n) || 0)
    faces.push({
      forward,
      up: camera.up.toArray(),
      x: target.viewport.x,
      clear: renderer.autoClear,
    })
    now += 4
  }
  for (let i = 0; i < 4; i++) tick()
  for (let i = 0; i < 6; i++) {
    expect(tick()).toBe(true)
    expect(faces).toHaveLength(i + 1)
    if (i < 5) {
      expect(quads).toHaveLength(0)
      expect(copy).not.toHaveBeenCalled()
    }
    await grid.completion
  }
  // These are the six bases sampled by projectSHNode (including both pole rotations).
  expect(faces.map((f) => f.forward)).toEqual([
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ])
  expect(faces.map((f) => f.up)).toEqual([
    [0, 1, 0],
    [0, 1, 0],
    [0, 0, -1],
    [0, 0, 1],
    [0, 1, 0],
    [0, 1, 0],
  ])
  expect(faces.map((f) => f.x)).toEqual([0, 8, 16, 24, 32, 40])
  expect(faces.map((f) => f.clear)).toEqual([true, false, false, false, false, false])
  expect(copy.mock.calls).toHaveLength(1)
  expect(quads).toHaveLength(1) // native SH projection, followed by one packed 3D write
  expect(renderer.compute).toHaveBeenCalledTimes(1)
  const referenceQuads: unknown[] = []
  renderer.render = (object) => {
    if (object !== scene) referenceQuads.push((object as Mesh).material)
  }
  const reference = new LightProbeGrid(4, 3, 4, 4, 3, 4)
  reference.bake(renderer, scene, { start: 0, count: 1, cubemapSize: 8 })
  expect(referenceQuads).toHaveLength(15)
  expect(quads[0]).toBe(referenceQuads[0])
  reference.dispose()
  grid.reset()
})

test('eight-probe ranges retain all sample positions and finish both passes before publishing', async () => {
  const { renderer, rooms, scene, bake } = fixture()
  bake.mockRestore()
  Object.defineProperty(renderer, 'initialized', { value: true })
  let now = 1
  spyOn(performance, 'now').mockImplementation(() => now)
  const grid = new RoomGIGrid(8)
  const map = new Texture()
  const source = new MeshPhysicalMaterial({
    color: 0xeecc55,
    map,
    emissive: 0x123456,
    emissiveMap: map,
    emissiveIntensity: 2,
    alphaMap: map,
    alphaTest: 0.3,
    opacity: 0.65,
    transparent: true,
    side: DoubleSide,
    normalMap: map,
    clearcoat: 1,
    metalness: 0,
  })
  const mesh = new Mesh(new BoxGeometry(), source)
  const materials = new Set<MeshStandardNodeMaterial>()
  renderer.renderObject = (...args) => {
    materials.add(args[4] as MeshStandardNodeMaterial)
  }
  const positions = new Set<string>()
  let sceneDraws = 0
  renderer.render = (object, camera) => {
    if (object !== scene) return
    const views = camera as ArrayCamera
    expect(views.cameras).toHaveLength(8)
    const face = sceneDraws++ % 6
    for (const [slot, sub] of views.cameras.entries()) {
      expect(sub.viewport!.toArray()).toEqual([8 * face, 8 * slot, 8, 8])
      positions.add(sub.position.toArray().join(','))
    }
    renderer.getRenderObjectFunction()!(
      mesh,
      scene,
      camera,
      mesh.geometry,
      source,
      null,
      null!,
      null!,
    )
    now += 6
  }
  for (let frame = 0; frame < 76; frame++) {
    grid.tick(renderer, scene, rooms, () => 0, 0.1, renderer.contextNode, { order: [0] })
    expect(grid.prioritizes(renderer, rooms[0])).toBe(frame >= 4 && frame < 75)
    if (frame < 75) expect(grid.lastPublished.value).toBe(-1)
    await grid.completion
  }
  expect(grid.lastPublished.value).toBe(0)
  expect(sceneDraws).toBe(72)
  expect(positions.size).toBe(48)
  expect(materials.size).toBe(1)
  const proxy = [...materials][0]!
  expect(proxy.isMeshStandardNodeMaterial).toBe(true)
  expect(proxy).toMatchObject({
    map,
    emissiveMap: map,
    emissiveIntensity: 2,
    alphaMap: map,
    alphaTest: 0.3,
    transparent: true,
    opacity: 0.65,
    side: DoubleSide,
    normalMap: null,
  })
  expect(proxy.color.equals(source.color)).toBe(true)
  expect(proxy.emissive.equals(source.emissive)).toBe(true)
  expect(mesh.material).toBe(source)
  let disposed = 0
  proxy.addEventListener('dispose', () => disposed++)
  grid.reset()
  expect(disposed).toBe(1)
})

test('mixed priority order settles when its sole eligible room finishes blending', async () => {
  const { grid, renderer, scene, rooms, room, bake } = fixture()
  rooms.push(...Array.from({ length: 12 }, () => ({ ...room, skyVisibility: 0 })))
  const order = rooms.map((_, i) => i)
  const tick = (dt: number) =>
    grid.tick(renderer, scene, rooms, () => 0, dt, renderer.contextNode, { order })
  for (let frame = 0; frame < 100; frame++) {
    tick(0.1)
    await grid.completion
  }
  expect(bake).toHaveBeenCalledTimes(96)
  expect(grid.published.value).toBe(1)
  expect(grid.hasPendingWork(13)).toBe(true)
  tick(0.9991 / 3)
  expect(grid.hasPendingWork(13)).toBe(false)
  rooms[11]!.skyVisibility = 1
  grid.invalidateRooms([11])
  expect(grid.hasPendingWork(13)).toBe(true)
  grid.reset()
})

test('the full r187 atlas captures the camera room in twelve bounded ranges and resumes a cold draw', async () => {
  const { renderer, rooms, scene, bake, room } = fixture()
  bake.mockRestore()
  Object.defineProperty(renderer, 'initialized', { value: true })
  const grid = new RoomGIGrid(8, 'atlas')
  rooms.push(...Array.from({ length: 145 }, () => ({ ...room })))
  const mesh = new Mesh(new BoxGeometry(), new MeshPhysicalMaterial())
  const positions = new Set<string>()
  const clears: boolean[] = []
  let now = 0,
    draws = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  renderer.renderObject = () => {
    if (++draws === 1) now += 6
  }
  renderer.render = (object, camera) => {
    if (object !== scene) return
    const views = camera as ArrayCamera
    expect(views.perCameraFrustumCulled).toBe(true)
    expect(views.cameras).toHaveLength(48)
    clears.push(renderer.autoClear)
    for (const [i, view] of views.cameras.entries()) {
      positions.add(view.position.toArray().join(','))
      expect(view.viewport!.toArray()).toEqual([8 * (i % 6), 8 * Math.floor(i / 6), 8, 8])
    }
    for (let i = 0; i < 2; i++)
      renderer.getRenderObjectFunction()!(
        mesh,
        scene,
        camera,
        mesh.geometry,
        mesh.material,
        null,
        null!,
        null!,
      )
  }
  for (let i = 0; i < 17; i++) {
    expect(grid.publishedRoomCount).toBe(0)
    grid.tick(renderer, scene, rooms, () => 145, 0.1, renderer.contextNode, { order: [145, 0] })
    await grid.completion
  }
  expect(grid.lastPublished.value).toBe(145)
  expect(grid.publishedRoomCount).toBe(1)
  expect(clears).toEqual([true, false, ...Array(11).fill(true)])
  expect(positions.size).toBe(48)
  expect(draws).toBe(24)
  grid.reset()
  mesh.geometry.dispose()
  mesh.material.dispose()
})

test('remote and behind-camera GI work sleeps, then restarts in place without skipping the room', async () => {
  const { scene, tick, grid, bake } = fixture()
  const camera = new PerspectiveCamera(60, 1, 0.05, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  camera.position.set(2, 1, 450)
  for (let i = 0; i < 30; i++) tick()
  expect(grid.hasPendingWork(1)).toBe(false)
  expect(bake).not.toHaveBeenCalled()
  camera.position.z = 30
  for (let i = 0; i < 10; i++) tick()
  expect(bake).toHaveBeenCalledTimes(1)
  await grid.completion
  camera.rotation.y = Math.PI
  expect(tick()).toBe(false)
  expect(grid.hasPendingWork(1)).toBe(false)
  camera.position.z = 2
  expect(tick()).toBe(true)
  expect(bake).toHaveBeenCalledTimes(2)
  grid.reset()
})

test('398-room camera tile batches all 96 probes on capable devices, then returns to background columns', async () => {
  const { renderer, rooms, scene, bake, room } = fixture()
  bake.mockRestore()
  Object.defineProperty(renderer, 'initialized', { value: true })
  const limits = (renderer.backend as any).device.limits
  limits.maxUniformBufferBindingSize = 65536
  const camera = new PerspectiveCamera(60, 1, 0.05, 1000)
  Object.assign(scene, { __r3f: { root: { getState: () => ({ camera }) } } })
  rooms.push(...Array.from({ length: 397 }, () => ({ ...room })))
  const grid = new RoomGIGrid(8, 'column')
  const budget = new RoomBakeBudget()
  const mesh = new Mesh(new BoxGeometry(), new MeshPhysicalMaterial())
  mesh.frustumCulled = false
  const batches: number[] = []
  let now = 0,
    draws = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  renderer.renderObject = () => {
    if (++draws % 216 === 0) renderer.info.memory.programs += 2
    now += 0.008
  }
  renderer.render = (obj, view) => {
    if (obj !== scene) return
    batches.push((view as ArrayCamera).cameras.length)
    const draw = renderer.getRenderObjectFunction()!
    for (let i = 0; i < 432; i++)
      draw(mesh, scene, view, mesh.geometry, mesh.material, null, null!, null!)
  }
  const published: number[] = []
  const step = async (first = 211) => {
    const start = now
    budget.beginFrame(now)
    const sent = grid.tick(renderer, scene, rooms, () => first, 0.12, renderer.contextNode, {
      budget,
      canSubmit: budget.canSubmit(now),
      order: [first, 25, 30],
      onPublish: (i) => published.push(i),
    })
    if (sent) budget.charge(now - start, grid.completion!)
    await grid.completion
    now = start + 120
  }
  try {
    camera.position.set(1, 1, 160)
    for (let i = 0; i < 8; i++) await step()
    expect(batches).toEqual([])
    expect(renderer.compute).not.toHaveBeenCalled()
    // The camera PMREM fence establishes a healthy queue before GI.
    budget.charge(0, Promise.resolve())
    await Promise.resolve()
    camera.position.set(1, 1, 2)
    for (let i = 0; i < 16; i++) {
      await step()
      expect(batches).toHaveLength(Math.max(0, i - 3))
      expect(published).toEqual(i === 15 ? [211] : [])
    }
    expect(published).toEqual([211])
    expect(batches).toEqual(Array(12).fill(48))
    expect(renderer.compute).toHaveBeenCalledTimes(12)
    expect(draws).toBe(432 * 12)
    expect(grid.prioritizes(renderer, rooms[211])).toBe(false)
    await step()
    expect(batches.at(-1)).toBe(8)
    // A teleport into that same background room keeps finished ranges but
    // starts the next range with all views once the motion pause has ended.
    grid.pause()
    for (let frame = 0; frame < 5; frame++) await step(25)
    expect(grid.prioritizes(renderer, rooms[25])).toBe(true)
    expect(batches.at(-1)).toBe(48)
    limits.maxUniformBufferBindingSize = 2048
    await step(397)
    expect(batches.at(-1)).toBe(8)
    expect(grid.prioritizes(renderer, rooms[397])).toBe(true)
  } finally {
    grid.reset()
    mesh.geometry.dispose()
    mesh.material.dispose()
  }
})

test('a late fence switches to single columns, finishes the range and resumes the atlas', async () => {
  const { renderer, rooms, scene, bake } = fixture()
  bake.mockRestore()
  Object.defineProperty(renderer, 'initialized', { value: true })
  ;(renderer.backend as any).device.limits.maxUniformBufferBindingSize = 65536
  const grid = new RoomGIGrid(8)
  const budget = new RoomBakeBudget()
  let now = 0
  spyOn(performance, 'now').mockImplementation(() => now)
  const views: number[] = []
  renderer.render = (object, camera) => {
    if (object === scene) views.push((camera as ArrayCamera).cameras.length)
  }
  const tick = async (ms: number) => {
    const start = now
    budget.beginFrame(now)
    const sent = grid.tick(renderer, scene, rooms, () => 0, 0.1, renderer.contextNode, {
      budget,
      order: [0],
      canSubmit: budget.canSubmit(now),
    })
    if (sent) {
      budget.charge(0, grid.completion!)
      now += ms
      await grid.completion
    }
    now = start + 40
  }
  try {
    budget.charge(0, Promise.resolve())
    now += 35
    await Promise.resolve()
    for (let i = 0; i < 5; i++) await tick(36)
    expect(views).toEqual([48])
    await tick(40)
    expect(views).toEqual([48, 8])
    expect(renderer.compute).toHaveBeenCalledTimes(1)
    await tick(10)
    expect(views).toEqual([48, 8, 8])
    await tick(10)
    expect(views).toEqual([48, ...Array(6).fill(8)])
    expect(renderer.compute).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 10; i++) await tick(10)
    expect(views).toEqual([48, ...Array(6).fill(8), ...Array(10).fill(48)])
    expect(renderer.compute).toHaveBeenCalledTimes(12)
    expect(grid.publishedRoomCount).toBe(1)
  } finally {
    grid.reset()
  }
})
