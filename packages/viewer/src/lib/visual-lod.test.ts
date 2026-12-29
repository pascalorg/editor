import { expect, test } from 'bun:test'
import { ItemNode } from '@pascal-app/core'
import { Box3, Matrix4, OrthographicCamera, PerspectiveCamera, Vector3 } from 'three'
import {
  acquireLod0Lock,
  bootstrapLevel,
  boundsInView,
  getViewerVisualBudget,
  isCoarseBoxFallback,
  itemVisualBounds,
  levelForPixels,
  lod0Locked,
  projectedLevel,
  registerVisualOwner,
  resolveVisualTierSource,
  tierPoseChanged,
  tryAdmitVisualChange,
  visualArtifact,
} from './visual-lod'

test('resident waypoints accumulate 2.5 metres or a 10 degree turn while holes track fine motion', () => {
  const start = new Matrix4()
  const pose = new Matrix4()
  for (let step = 1; step < 25; step++) {
    pose.makeTranslation(0, 0, step / 10)
    expect(tierPoseChanged(start, pose)).toBe(true)
    expect(tierPoseChanged(start, pose, true)).toBe(false)
  }
  expect(tierPoseChanged(start, pose.makeTranslation(0, 0, 2.5), true)).toBe(true)
  expect(tierPoseChanged(start, pose.makeRotationY((9.9 * Math.PI) / 180), true)).toBe(false)
  expect(tierPoseChanged(start, pose.makeRotationY((10 * Math.PI) / 180), true)).toBe(true)
  expect(tierPoseChanged(start, pose.makeRotationZ(-0.7), true)).toBe(true)
})

test('hysteresis is stable at both threshold pairs', () => {
  expect([79, 80, 111, 112, 113].map((px) => levelForPixels(px, 1))).toEqual([1, 1, 1, 1, 0])
  expect([79, 80, 81].map((px) => levelForPixels(px, 0))).toEqual([1, 0, 0])
  expect([15, 16, 24, 25].map((px) => levelForPixels(px, 2))).toEqual([2, 2, 2, 1])
  expect(levelForPixels(16, 1)).toBe(1)
  expect(levelForPixels(15, 1)).toBe(2)
})
test('frustum precedes projection in CSS pixels', () => {
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  const local = new Box3(new Vector3(-0.5, -0.5, -3), new Vector3(0.5, 0.5, -2))
  expect(projectedLevel(local, new Matrix4(), camera, 200, 0)).toEqual(0)
  expect(projectedLevel(local, new Matrix4(), camera, 100, 0)).toEqual(1)
  expect(projectedLevel(local, new Matrix4().makeTranslation(3, 0, 0), camera, 200, 0)).toEqual(2)
})
const palmCost = (triangles: number) => ({
  drawnTriangles: triangles,
  storedTriangles: triangles,
  drawGroups: 1,
  storedBytes: 1024,
  geometryBytes: 512,
})
const palmLods = {
  version: 1 as const,
  generatorVersion: 1,
  lod0: palmCost(5648),
  lod1: { kind: 'reuse' as const, level: 0 as const },
  lod2: { kind: 'mesh' as const, artifact: 'd'.repeat(64), slotIds: ['cane'], cost: palmCost(48) },
}
const palmBox = new Box3(new Vector3(-0.5, 0, -0.5), new Vector3(0.5, 2.1, 0.5))

test('only a severely reduced single-group mesh with no intermediate silhouette gets the box hold', () => {
  const mesh = palmLods.lod2
  expect(isCoarseBoxFallback(palmLods)).toBe(true)
  expect(isCoarseBoxFallback({ ...palmLods, lod1: mesh })).toBe(false)
  expect(isCoarseBoxFallback({ ...palmLods, lod2: { kind: 'cull' } })).toBe(false)
  expect(isCoarseBoxFallback({ ...palmLods, lod0: palmCost(720) })).toBe(false)
  for (const [triangles, groups, guarded] of [
    [64, 1, true],
    [65, 1, false],
    [48, 2, false],
  ] as const) {
    const lod2 = { ...mesh, cost: { ...palmCost(triangles), drawGroups: groups } }
    expect(isCoarseBoxFallback({ ...palmLods, lod2 })).toBe(guarded)
  }
  expect(visualArtifact(palmLods, 'base', 1)).toBe('base')
  expect(visualArtifact(palmLods, 'base', 2)).toBe(mesh.artifact)
})

test('a palm box needs both distance and sub-12px projection, including during a held view', async () => {
  const camera = new PerspectiveCamera(90, 1, 0.1, 1000)
  camera.position.y = 1
  camera.updateMatrixWorld()
  const at = (z: number, height: number) =>
    projectedLevel(palmBox, new Matrix4().makeTranslation(0, 0, z), camera, height, 2, palmLods)
  expect(at(-40.5, 200)).toBe(0)
  expect(at(40.5, 200)).toBe(0)
  expect(at(-40.6, 200)).toBe(2)
  expect(at(100, 1000)).toBe(2)
  // 2.1 m at a nearest face of 52.5 m, 90° vertical FOV, 600 px = 12 px.
  expect(at(-53, 600)).toBe(0)
  expect(at(-53, 599)).toBe(2)
  const release = await acquireLod0Lock(undefined, { camera, height: 600 })
  try {
    expect(at(-53, 200)).toBe(0)
    expect(lod0Locked()).toBe(false)
  } finally {
    release()
  }
  expect(at(-53, 200)).toBe(2)
})

test('linked palms hold their base through a storey turn and upgrade together on approach', async () => {
  const { LinkedVisual } = await import('./linked-visual-group')
  const { Group } = await import('three')
  const camera = new PerspectiveCamera(75, 1, 0.1, 1000)
  const gl = {}
  const clock = { elapsedTime: 0 }
  const palms = [28, 14, 3].map((distance) => {
    const palm = new LinkedVisual(
      {
        viewer: () => ({ gl, clock, invalidate() {} }),
        bounds: palmBox,
        lods: palmLods,
        hash: (level) => visualArtifact(palmLods, 'base', level),
        load: async (hash) => {
          const root = new Group()
          root.name = hash
          return { root, release() {} }
        },
      },
      () => {},
    )
    palm.position.z = -distance
    palm.updateMatrixWorld()
    return palm
  })
  const step = async (z: number, away = false) => {
    camera.position.set(0, 1.5, z)
    camera.rotation.y = away ? Math.PI : 0
    camera.updateMatrixWorld()
    clock.elapsedTime++
    for (const palm of palms) palm.update(camera, 600, !away)
    await Promise.resolve()
    return palms.map((palm) => palm.children[0]?.name)
  }
  try {
    expect(await step(150)).toEqual(Array(3).fill(palmLods.lod2.artifact))
    for (const [z, away] of [
      [6, false],
      [3, true],
      [3, false],
      [0, false],
    ] as const)
      expect(await step(z, away)).toEqual(['base', 'base', 'base'])
  } finally {
    for (const palm of palms) palm.dispose()
  }
})

test('overlapping captures await publication and release independently', async () => {
  const gate = Promise.withResolvers<void>()
  const off = registerVisualOwner(() => gate.promise)
  let ready = false
  const a = acquireLod0Lock().then((release) => {
    ready = true
    return release
  })
  const b = acquireLod0Lock()
  await Promise.resolve()
  expect(ready).toBe(false)
  gate.resolve()
  const release = await a
  release()
  release()
  expect(lod0Locked()).toBe(true)
  ;(await b)()
  expect(lod0Locked()).toBe(false)
  off()
})

test("a routine picture holds its own view: its camera's detail, no owner stood down", async () => {
  const viewport = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  const picture = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  picture.position.x = 3
  picture.updateMatrixWorld()
  const local = new Box3(new Vector3(-0.5, -0.5, -3), new Vector3(0.5, 0.5, -2))
  const beside = new Matrix4().makeTranslation(3, 0, 0)
  const calls: string[] = []
  const viewSettle = Promise.withResolvers<void>()
  const off = registerVisualOwner(
    async () => void calls.push('lod0'),
    () => void calls.push('wake'),
    () => {
      // The owner reads the picture's need while it settles, and nothing is locked for it.
      calls.push(`view:${projectedLevel(local, beside, viewport, 200, 2)}:${lod0Locked()}`)
      return viewSettle.promise
    },
  )
  try {
    expect(projectedLevel(local, beside, viewport, 200, 2)).toBe(2)
    expect(boundsInView(local, beside, viewport)).toBe(false)
    let release: (() => void) | undefined
    const hold = acquireLod0Lock(undefined, { camera: picture, height: 200 }).then((r) => {
      release = r
    })
    await Promise.resolve()
    expect(release).toBeUndefined()
    viewSettle.resolve()
    await hold
    expect(calls).toEqual(['view:0:false'])
    // Out of the viewport, in the picture: drawn at the picture's detail, and not culled.
    expect(projectedLevel(local, beside, viewport, 200, 2)).toBe(0)
    expect(boundsInView(local, beside, viewport)).toBe(true)
    // The picture's own pixel height decides, not the viewport's.
    release!()
    const coarse = await acquireLod0Lock(undefined, { camera: picture, height: 100 })
    expect(projectedLevel(local, beside, viewport, 200, 2)).toBe(1)
    coarse()
    // What the viewport shows is never coarsened for a picture that looks elsewhere.
    const elsewhere = await acquireLod0Lock(undefined, { camera: picture, height: 200 })
    expect(projectedLevel(local, new Matrix4(), viewport, 200, 0)).toBe(0)
    expect(projectedLevel(local, new Matrix4().makeTranslation(9, 0, 0), viewport, 200, 0)).toBe(2)
    elsewhere()
    elsewhere()
    expect(projectedLevel(local, beside, viewport, 200, 2)).toBe(2)
    expect(boundsInView(local, beside, viewport)).toBe(false)
    expect(calls.filter((call) => call === 'lod0')).toEqual([])
    expect(calls.filter((call) => call === 'wake')).toHaveLength(3)
    expect(lod0Locked()).toBe(false)
  } finally {
    off()
  }
})

test('a held view gives way to an abort, and an export still takes the whole lock beside it', async () => {
  const picture = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  picture.position.x = 3
  picture.updateMatrixWorld()
  const viewport = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  const local = new Box3(new Vector3(-0.5, -0.5, -3), new Vector3(0.5, 0.5, -2))
  const beside = new Matrix4().makeTranslation(3, 0, 0)
  let lod0 = 0
  const never = new Promise<void>(() => {})
  const stuck = registerVisualOwner(
    async () => void lod0++,
    undefined,
    () => never,
  )
  const abort = new AbortController()
  const held = acquireLod0Lock(abort.signal, { camera: picture, height: 200 })
  abort.abort()
  await expect(held).rejects.toThrow()
  expect(projectedLevel(local, beside, viewport, 200, 2)).toBe(2)
  stuck()

  const off = registerVisualOwner(async () => void lod0++)
  try {
    const view = await acquireLod0Lock(undefined, { camera: picture, height: 200 })
    expect(lod0).toBe(0)
    const exportLock = await acquireLod0Lock()
    expect(lod0).toBe(1)
    expect(lod0Locked()).toBe(true)
    view()
    expect(lod0Locked()).toBe(true)
    exportLock()
    expect(lod0Locked()).toBe(false)
  } finally {
    off()
  }
})

test('linked storeys select independently and keep the previous upload during a capture', async () => {
  const { LinkedVisual } = await import('./linked-visual-group')
  const { Group, PerspectiveCamera } = await import('three')
  const hi = Promise.withResolvers<void>()
  const loads: string[] = []
  const source = {
    bounds: new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)),
    hash: (level: 0 | 1 | 2) => String(level),
    load: async (hash: string) => {
      loads.push(hash)
      if (hash === '0') await hi.promise
      const root = new Group()
      root.name = hash
      return { root, release: () => {} }
    },
  }
  const near = new LinkedVisual(source, () => {}),
    far = new LinkedVisual(source, () => {})
  try {
    const camera = new PerspectiveCamera(50, 1, 0.1, 1000)
    near.position.z = -20
    far.position.z = -500
    near.updateMatrixWorld()
    far.updateMatrixWorld()
    near.update(camera, 500)
    far.update(camera, 500)
    await Promise.resolve()
    expect(loads).toEqual(['1', '2'])
    const previous = far.children[0]
    for (let i = 0; i < 10; i++) far.update(camera, 500)
    expect(loads).toHaveLength(2)
    const lock = acquireLod0Lock()
    expect(far.children[0]).toBe(previous)
    hi.resolve()
    const release = await lock
    expect(far.children[0]?.name).toBe('0')
    release()
  } finally {
    near.dispose()
    far.dispose()
  }
})

test('compiled asset primitives preserve InstancedMesh instance matrices and triangle counts', async () => {
  const { BoxGeometry, Group, InstancedMesh, MeshStandardMaterial } = await import('three')
  const { compileAssetPrimitives } = await import('./compiled-asset')
  const geometry = new BoxGeometry(1, 1, 1)
  const material = new MeshStandardMaterial({ color: 0xcccccc })
  const instanced = new InstancedMesh(geometry, material, 3)
  const translations: [number, number, number][] = [
    [0, 0, 0],
    [4, 0, 0],
    [-3, 2, 1],
  ]
  translations.forEach(([x, y, z], index) => {
    instanced.setMatrixAt(index, new Matrix4().makeTranslation(x, y, z))
  })
  instanced.instanceMatrix.needsUpdate = true
  const root = new Group()
  root.add(instanced)
  const primitives = compileAssetPrimitives(
    root,
    { id: 'item_instanced', parentId: 'level_0', type: 'item', visible: true } as never,
    'level_0',
    new Matrix4(),
  )
  try {
    expect(primitives).toHaveLength(3)
    const keys = new Set(primitives.map((p) => p.key))
    expect(keys.size).toBe(3)
    const totalTriangles = primitives.reduce(
      (sum, p) => sum + (p.part.indices?.length ?? p.part.positions.length) / 3,
      0,
    )
    expect(totalTriangles).toBe(36)
    expect(
      primitives.map((p) => [p.matrix.elements[12], p.matrix.elements[13], p.matrix.elements[14]]),
    ).toEqual(translations)
  } finally {
    geometry.dispose()
    material.dispose()
  }
})

test('linked visual retries after a transient fetch failure', async () => {
  const { LinkedVisual } = await import('./linked-visual-group')
  const { Group } = await import('three')
  let attempts = 0
  const source = {
    bounds: new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)),
    hash: (level: 0 | 1 | 2) => String(level),
    load: async (hash: string) => {
      attempts++
      if (attempts === 1) throw new Error('Transient fetch failure')
      const root = new Group()
      root.name = `loaded-${hash}`
      return { root, release: () => {} }
    },
  }
  const visual = new LinkedVisual(source, () => {})
  try {
    await expect(acquireLod0Lock()).rejects.toThrow('Transient fetch failure')
    expect(visual.children).toHaveLength(0)
    const release = await acquireLod0Lock()
    try {
      expect(attempts).toBe(2)
      expect(visual.children[0]?.name).toBe('loaded-0')
    } finally {
      release()
    }
  } finally {
    visual.dispose()
  }
})

test('linked visual with installed LOD0 ignores stale LOD1 load failure on acquireLod0Lock and retries LOD1', async () => {
  const { LinkedVisual } = await import('./linked-visual-group')
  const { Group, PerspectiveCamera } = await import('three')
  let lod1Calls = 0
  const source = {
    bounds: new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)),
    hash: (level: 0 | 1 | 2) => String(level),
    load: async (hash: string) => {
      if (hash === '1') {
        lod1Calls++
        if (lod1Calls === 1) throw new Error('Transient LOD1 failure')
      }
      const root = new Group()
      root.name = `loaded-${hash}`
      return { root, release: () => {} }
    },
  }
  const visual = new LinkedVisual(source, () => {})
  try {
    const initialRelease = await acquireLod0Lock()
    expect(visual.children[0]?.name).toBe('loaded-0')
    initialRelease()

    const farCamera = new PerspectiveCamera(60, 1, 0.1, 500)
    farCamera.position.set(0, 0, 50)
    farCamera.updateProjectionMatrix()
    farCamera.updateMatrixWorld()
    visual.update(farCamera, 1080)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(lod1Calls).toBe(1)

    const captureRelease = await acquireLod0Lock()
    try {
      expect(visual.children[0]?.name).toBe('loaded-0')
    } finally {
      captureRelease()
    }

    visual.update(farCamera, 1080)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(lod1Calls).toBe(2)
    expect(visual.children[0]?.name).toBe('loaded-1')
  } finally {
    visual.dispose()
  }
})

test('a same-camera capture at higher resolution refines the viewport selection', async () => {
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
  const box = new Box3(new Vector3(-0.5, -0.5, -3), new Vector3(0.5, 0.5, -2))
  expect(projectedLevel(box, new Matrix4(), camera, 100, 1)).toBe(1)
  const release = await acquireLod0Lock(undefined, { camera, height: 1000 })
  try {
    expect(projectedLevel(box, new Matrix4(), camera, 100, 1)).toBe(0)
  } finally {
    release()
  }
})

test('moving viewers reserve capacity for missing visuals and never spend another viewer’s budget', () => {
  const a = {},
    b = {}
  for (let frame = 0; frame < 5; frame++) {
    expect(tryAdmitVisualChange(a, frame, true, 1, 'upgrade')).toBe(true)
    expect(tryAdmitVisualChange(a, frame, true, 1, 'downgrade')).toBe(false)
    expect(tryAdmitVisualChange(a, frame, true, 1, 'missing')).toBe(true)
    expect(getViewerVisualBudget(a).remaining()).toBe(0)
    expect(tryAdmitVisualChange(b, frame, true, 2, 'missing')).toBe(true)
  }
})

test('linked storeys share the viewer budget, retry missing items and converge while moving', async () => {
  const { LinkedVisual } = await import('./linked-visual-group')
  const { Group, PerspectiveCamera, Scene } = await import('three')
  const camera = new PerspectiveCamera(50, 1, 0.1, 100)
  camera.position.z = 5
  const scene = new Scene()
  const clock = { elapsedTime: 0 }
  let loads = 0,
    wakes = 0
  const source = {
    viewer: () => ({
      gl: scene,
      camera,
      clock,
      invalidate: () => {
        wakes++
      },
    }),
    bounds: new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)),
    hash: () => 'visible',
    load: async () => {
      loads++
      return { root: new Group(), release() {} }
    },
  }
  const copies = Array.from({ length: 8 }, () => new LinkedVisual(source, () => {}))
  try {
    for (let frame = 0; frame < 4; frame++) {
      clock.elapsedTime++
      camera.position.x += 0.01
      camera.updateMatrixWorld()
      for (const copy of copies) copy.update(camera, 500)
      await Promise.resolve()
      expect(loads).toBe(Math.min(8, 3 + 2 * frame))
    }
    expect(wakes).toBeGreaterThan(0)
    expect(copies.every((copy) => copy.children.length === 1)).toBe(true)
  } finally {
    for (const copy of copies) copy.dispose()
  }
})

test('foreground remains sharp at wide FOV, with distance hysteresis and full-detail capture', async () => {
  const { PerspectiveCamera } = await import('three')
  const { emitter } = await import('@pascal-app/core')
  const camera = new PerspectiveCamera(95, 1, 0.1, 500)
  const bounds = new Box3(new Vector3(-0.1, -0.1, -0.1), new Vector3(0.1, 0.1, 0.1))
  const pose = new Matrix4()
  const at = (z: number, level: 0 | 1 | 2) =>
    projectedLevel(bounds, pose.makeTranslation(0, 0, -z), camera, 400, level)
  expect(at(15, 2)).toBe(0)
  expect(at(-12, 0)).toBe(0)
  expect(at(16.5, 0)).toBe(0)
  expect(at(16.5, 2)).toBe(2)
  expect(at(18, 0)).toBe(2)
  emitter.emit('camera-controls:capture-session', { owner: 'lod-test', active: true })
  try {
    expect(at(180, 2)).toBe(0)
  } finally {
    emitter.emit('camera-controls:capture-session', { owner: 'lod-test', active: false })
  }
  expect(at(180, 0)).toBe(2)
})

test('linked demotions have bounded capacity independent of missing and upgrading draws', async () => {
  const { LinkedVisual } = await import('./linked-visual-group')
  const { Group, PerspectiveCamera } = await import('three')
  const camera = new PerspectiveCamera(60, 1, 0.1, 500)
  const gl = {}
  const clock = { elapsedTime: 0 }
  const source = {
    viewer: () => ({ gl, clock, invalidate() {} }),
    bounds: new Box3(new Vector3(-0.2, -0.2, -0.2), new Vector3(0.2, 0.2, 0.2)),
    hash: (level: 0 | 1 | 2) => String(level),
    load: async (hash: string) => {
      const root = new Group()
      root.name = hash
      return { root, release() {} }
    },
  }
  const copies = Array.from({ length: 16 }, () => new LinkedVisual(source, () => {}))
  try {
    const release = await acquireLod0Lock()
    release()
    camera.position.z = 150
    camera.updateMatrixWorld()
    const { visualBudgetForCamera } = await import('./visual-lod')
    const budget = visualBudgetForCamera(gl, clock.elapsedTime, camera)
    expect(budget.tryAdmit(2, 'upgrade')).toBe(true)
    for (const copy of copies) copy.update(camera, 800)
    await Promise.resolve()
    expect(copies.filter((copy) => copy.children[0]?.name === '2')).toHaveLength(8)
    expect(budget.tryAdmit(1, 'missing')).toBe(true)
    clock.elapsedTime++
    for (const copy of copies) copy.update(camera, 800)
    await Promise.resolve()
    expect(copies.every((copy) => copy.children[0]?.name === '2')).toBe(true)
  } finally {
    for (const copy of copies) copy.dispose()
  }
})

const baseUrl = 'https://example.com/fixture.glb'
const catalog = {
  version: 1,
  bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
  base: { url: baseUrl, hash: 'a'.repeat(64), triangles: 15000 },
  mid: { hash: 'b'.repeat(64), triangles: 4000 },
  far: { url: '/far.glb', triangles: 100 },
}
const catalogNode = (visualLods?: object) =>
  ItemNode.parse({
    id: 'item_catalog',
    scale: [2, 1, 1],
    asset: {
      id: 'chair',
      name: 'Chair',
      category: 'furniture',
      thumbnail: '',
      src: baseUrl,
      offset: [1, 2, 3],
      scale: [-2, 1, 3],
      visualLods,
    },
  })

test('catalog URLs and hashes share corrected bounds and fall back to the nearest finer tier', () => {
  const node = catalogNode(catalog)
  expect(node.source).toBeUndefined()
  expect(visualArtifact(node)).toEqual([baseUrl, `artifact://${catalog.mid.hash}`, catalog.far.url])
  const bounds = itemVisualBounds(node)
  expect(bounds.min.toArray()).toEqual([-2, 2, 0])
  expect(bounds.max.toArray()).toEqual([6, 4, 6])
  expect(visualArtifact(catalogNode({ ...catalog, mid: undefined }))).toEqual([
    baseUrl,
    baseUrl,
    catalog.far.url,
  ])
  const mid = `artifact://${catalog.mid.hash}`
  expect(visualArtifact(catalogNode({ ...catalog, far: undefined }))).toEqual([baseUrl, mid, mid])
  expect(
    visualArtifact(catalogNode({ ...catalog, far: { ...catalog.far, triangles: 4010 } })),
  ).toEqual([baseUrl, mid, mid])
  expect(visualArtifact(catalogNode())).toBeUndefined()
  expect(
    visualArtifact(catalogNode({ ...catalog, mid: catalog.base, far: undefined })),
  ).toBeUndefined()
  node.asset.src = '/new.glb'
  expect(visualArtifact(node)).toBeUndefined()
  node.asset.src = baseUrl
  node.asset.interactive = { controls: [], effects: [] }
  expect(visualArtifact(node)).toBeUndefined()
  for (const mid of [
    { triangles: 1 },
    { triangles: 1, url: 'javascript:bad' },
    { triangles: 1, hash: 'bad' },
  ])
    expect(() => catalogNode({ ...catalog, mid })).toThrow()
})

test('script tiers take precedence, honor reuse and cull and never bypass interaction gates', () => {
  const node = ItemNode.parse({
    ...catalogNode(catalog),
    source: {
      kind: 'script',
      script: 'c'.repeat(64),
      artifact: catalog.base.hash,
      manifest: {
        triangles: 15000,
        bounds: catalog.bounds,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: {
            storedTriangles: 15000,
            drawnTriangles: 15000,
            storedBytes: 8000,
            geometryBytes: 6000,
            drawGroups: 1,
          },
          lod1: { kind: 'reuse', level: 0 },
          lod2: { kind: 'cull' },
        },
      },
    },
  })
  const base = `artifact://${catalog.base.hash}`
  expect(visualArtifact(node)).toEqual([base, base, null])
  const manifest = node.source!.manifest
  manifest.lods!.lod2 = { kind: 'reuse', level: 1 }
  expect(visualArtifact(node)).toEqual([base, base, base])
  manifest.collider = true
  expect(visualArtifact(node)).toBeUndefined()
  manifest.collider = false
  manifest.animations = [{ name: 'open', duration: 1 }]
  expect(visualArtifact(node)).toBeUndefined()
  manifest.animations = []
  manifest.lods = undefined
  expect(visualArtifact(node)).toBeUndefined()
})

test('a cold linked catalog copy falls back to base and releases a stale load after disposal', async () => {
  const { LinkedVisual } = await import('./linked-visual-group')
  const { Group, PerspectiveCamera } = await import('three')
  const node = catalogNode(catalog)
  const urls = visualArtifact(node)!
  const calls: string[] = [],
    releases: string[] = []
  const pending = Promise.withResolvers<void>()
  const visual = new LinkedVisual(
    {
      bounds: itemVisualBounds(node),
      hash: (level) => urls[level],
      load: async (src) => {
        calls.push(src)
        if (calls.length === 1) return null
        if (calls.length === 3) await pending.promise
        const root = new Group()
        root.name = src
        return {
          root,
          release: () => {
            releases.push(src)
          },
        }
      },
    },
    () => {},
  )
  const camera = new PerspectiveCamera(60, 1, 0.1, 1000)
  try {
    visual.update(camera, 500, false)
    await Bun.sleep(0)
    expect(calls).toEqual([catalog.far.url, baseUrl])
    expect(visual.children[0]?.name).toBe(baseUrl)
    visual.update(camera, 500, false)
  } finally {
    visual.dispose()
    pending.resolve()
  }
  await Bun.sleep(0)
  expect(releases).toEqual([baseUrl, catalog.far.url])
  expect(visual.children).toHaveLength(0)
})

test('only a large, stationary linked backlog can coalesce missing caster installations', async () => {
  const { PerspectiveCamera } = await import('three')
  const { visualBudgetForCamera } = await import('./visual-lod')
  const gl = {}
  const camera = new PerspectiveCamera()
  const run = (frame: number, count: number) => {
    const budget = visualBudgetForCamera(gl, frame, camera)
    let accepted = 0
    budget.withLinkedCopies(() => {
      for (let i = 0; i < count; i++) if (budget.tryAdmit(1, 'missing')) accepted++
    })
    expect(budget.tryAdmit(1, 'missing')).toBe(false)
    return accepted
  }
  expect(run(1, 8)).toBe(3)
  expect(run(2, 100)).toBe(3)
  expect(run(3, 100)).toBe(51)
  expect(run(3, 100)).toBe(0)
  camera.position.x++
  camera.updateMatrixWorld()
  expect(run(4, 100)).toBe(2)
  const budget = visualBudgetForCamera(gl, 5, camera)
  expect(() =>
    budget.withLinkedCopies(() => {
      throw new Error('cancel')
    }),
  ).toThrow('cancel')
  expect(budget.tryAdmit(3, 'missing')).toBe(true)
  expect(budget.tryAdmit(1, 'missing')).toBe(false)
})

test('settled tryTier admits all copies sharing a cold URL while capping distinct cold URLs at limit', async () => {
  const { PerspectiveCamera } = await import('three')
  const { visualBudgetForCamera } = await import('./visual-lod')
  const gl = {}
  const camera = new PerspectiveCamera()
  // Frame 1 establishes cameraSampled; Frame 2 with unchanged camera sets settled = true.
  visualBudgetForCamera(gl, 1, camera)
  const settledBudget = visualBudgetForCamera(gl, 2, camera)
  for (let i = 0; i < 10; i++) {
    expect(settledBudget.tryTier('missing', false, 'shared-cold-hash')).toBe(true)
  }
  expect(settledBudget.tryTier('missing', false, 'second-cold-hash')).toBe(true)
  expect(settledBudget.tryTier('missing', false, 'third-cold-hash')).toBe(true)
  expect(settledBudget.tryTier('missing', false, 'fourth-cold-hash')).toBe(false)
  expect(settledBudget.tryTier('missing', false, 'shared-cold-hash')).toBe(true)
})

test('a landmark is foreground at any distance and keeps its tier while the eye looks away', async () => {
  const { PerspectiveCamera } = await import('three')
  const camera = new PerspectiveCamera(50, 16 / 9, 0.1, 1000)
  const box = (size: number) =>
    new Box3(new Vector3(-size / 2, 0, -size / 2), new Vector3(size / 2, size / 5, size / 2))
  const info = { foreground: false, distanceSq: 0, pixels: 0 }
  const at = (size: number, z: number, level: 0 | 1 | 2) =>
    projectedLevel(
      box(size),
      new Matrix4().makeTranslation(0, 0, -z),
      camera,
      800,
      level,
      undefined,
      info,
    )
  camera.position.y = 20
  camera.updateMatrixWorld()
  // A 46 m helipad 80 m away against a 2 m chair at 50 m.
  expect(at(46, 80, 2)).toBe(0)
  expect(info.foreground).toBe(true)
  expect(info.pixels).toBeGreaterThan(80)
  at(2, 50, 2)
  expect(info.foreground).toBe(false)
  camera.rotation.y = Math.PI
  camera.updateMatrixWorld()
  for (const level of [0, 1, 2] as const) expect(at(46, 80, level)).toBe(level)
  expect(info.foreground).toBe(false)
  // Not a landmark, yet large enough on return for its far mesh to read as blocks.
  expect(at(2, 30, 0)).toBe(1)
  // Too far to matter: the tier goes as before.
  expect(at(46, 2500, 0)).toBe(2)
  expect(at(2, 120, 0)).toBe(2)
})

test('an empty place first gets its middle mesh, and its far one only when tiny on screen', () => {
  const cost = {
    drawnTriangles: 9000,
    storedTriangles: 9000,
    storedBytes: 900_000,
    geometryBytes: 1,
    drawGroups: 4,
  }
  const mesh = (artifact: string, drawnTriangles: number) => ({
    kind: 'mesh' as const,
    artifact: artifact.repeat(64),
    slotIds: [],
    cost: {
      ...cost,
      drawnTriangles,
      storedTriangles: drawnTriangles,
      storedBytes: 12_000,
      drawGroups: 1,
    },
  })
  const node = ItemNode.parse({
    ...catalogNode(catalog),
    source: {
      kind: 'script',
      script: 'c'.repeat(64),
      artifact: 'a'.repeat(64),
      manifest: {
        triangles: 9000,
        bounds: catalog.bounds,
        lods: {
          version: 1,
          generatorVersion: 1,
          lod0: cost,
          lod1: mesh('b', 2000),
          lod2: mesh('d', 300),
        },
      },
    },
  })
  const lods = node.source!.manifest.lods!
  const first = (pixels: number) =>
    ([0, 1, 2] as const).map((level) => bootstrapLevel(node, level, pixels))
  expect(first(300)).toEqual([1, 1, 2])
  expect(first(25)).toEqual([1, 1, 2])
  expect(first(23)).toEqual([1, 2, 2])
  expect(first(15)).toEqual([2, 2, 2])
  // Fewer than 129 triangles, or 40 times fewer than the full model, read as blocks sooner.
  for (const triangles of [128, 224]) {
    lods.lod2 = mesh('d', triangles)
    expect(first(23)).toEqual([1, 1, 2])
    expect(first(19)).toEqual([1, 2, 2])
  }
  lods.lod2 = mesh('d', 300)
  // An item with lights is not tiered, yet a lighter mesh can still stand in for it.
  node.asset.interactive = { controls: [], effects: [] }
  expect(visualArtifact(node)).toBeUndefined()
  expect(resolveVisualTierSource(node, 0, 300).key).toBe('b'.repeat(64))
  expect(resolveVisualTierSource(node, 0, 5).key).toBe('d'.repeat(64))
  lods.lod2 = { kind: 'reuse', level: 1 }
  expect(first(5)).toEqual([1, 1, 2])
  // A dummy box is no silhouette.
  lods.lod1 = { kind: 'reuse', level: 0 }
  lods.lod2 = mesh('d', 12)
  expect(bootstrapLevel(node, 0, 5)).toBe(0)
  lods.lod1 = mesh('b', 2000)
  lods.lod2 = mesh('d', 300)
  lods.lod0.storedBytes = 128 * 1024
  expect(bootstrapLevel(node, 0, 300)).toBe(0)
  const flat = catalogNode({ ...catalog, far: { ...catalog.far, proxy: true } })
  expect(bootstrapLevel(flat, 0, 5)).toBe(1)
  expect(bootstrapLevel(catalogNode(catalog), 0, 5)).toBe(2)
  expect(bootstrapLevel(catalogNode(catalog), 0, 300)).toBe(1)
})

test('blocks never stand tall: a chunky far mesh goes at 20 px, a landmark keeps its middle one', async () => {
  const { PerspectiveCamera } = await import('three')
  const camera = new PerspectiveCamera(90, 1, 0.1, 5000)
  const tier = (triangles: number) => ({
    kind: 'mesh' as const,
    artifact: 'd'.repeat(64),
    slotIds: [],
    cost: palmCost(triangles),
  })
  const lods = (full: number, far: number) => ({
    ...palmLods,
    lod0: palmCost(full),
    lod1: tier(full / 4),
    lod2: tier(far),
  })
  // A metre away for every pixel wanted: 90° over 2,000 px makes 1 m at z metres 1000/z px.
  const at = (
    size: [number, number],
    pixels: number,
    previous: 0 | 1 | 2,
    tiers = lods(4000, 300),
  ) => {
    const box = new Box3(
      new Vector3(-size[0] / 2, 0, -0.01),
      new Vector3(size[0] / 2, size[1], 0.01),
    )
    const pose = new Matrix4().makeTranslation(0, 0, (-size[1] * 1000) / pixels)
    return projectedLevel(box, pose, camera, 2000, previous, tiers)
  }
  expect([19, 23, 25].map((px) => at([1, 1], px, 2))).toEqual([2, 2, 1])
  for (const chunky of [lods(4000, 99), lods(400, 128)])
    expect([15, 19, 21].map((px) => at([1, 1], px, 2, chunky))).toEqual([2, 2, 1])
  // Coming down it goes at 16 px like any other.
  expect([17, 15].map((px) => at([1, 1], px, 1, lods(4000, 99)))).toEqual([1, 2])
  // A roof 40 m wide and 1 m tall: 3 px tall is still 120 px wide.
  expect([3, 0.3].map((px) => at([40, 1], px, 2))).toEqual([1, 2])
  expect(at([40, 1], 100, 0)).toBe(0)
})
