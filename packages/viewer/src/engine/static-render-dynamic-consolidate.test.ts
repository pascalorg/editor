import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  BoxGeometry,
  type BufferGeometry,
  DirectionalLight,
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Plane,
  Scene,
  Vector3,
} from 'three'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { StaticRenderScene } from './static-render-scene'
import type { StaticSceneGuard } from './types'

const STOREY_M = 4
const SETTLED_FRAMES = 6
const SHADOW_ONLY_MASK = 1 << SHADOW_ONLY_LAYER

const open: StaticRenderScene[] = []
afterEach(() => {
  for (const baked of open.splice(0)) baked.dispose()
})

function tower(storeys: number, fill: (level: Group, index: number) => void) {
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 2)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(sun)
  const section = Object.assign(new Group(), {
    name: 'scene-renderer',
    isClippingGroup: true,
    enabled: false,
    clippingPlanes: [] as Plane[],
  })
  const building = new Group()
  section.add(building)
  scene.add(section)
  const levels = Array.from({ length: storeys }, (_, i) => {
    const level = new Group()
    level.userData.kind = 'level'
    level.userData.pascalId = `L${i}`
    level.position.y = i * STOREY_M
    building.add(level)
    fill(level, i)
    return level
  })
  const guard: StaticSceneGuard = {
    nodesRef: {},
    geometryRevision: 1,
    hasDirtyNodes: false,
    interactiveBypass: false,
    sectionActive: false,
    walkthroughMode: true,
    shadowOnlyLevels: new Set<Object3D>(),
  }
  const baked = StaticRenderScene.create(true)!
  open.push(baked)
  let compilerGeneration = 1
  /** Every mesh submitted by one frame, through whatever group it was submitted in. */
  const frame = (refreshShadows = false): Mesh[] => {
    // The renderer clears the flag once a map is drawn.
    sun.shadow.needsUpdate = refreshShadows
    const ready = baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving: true,
      walkActive: true,
      shadowsEnabled: true,
      compilerGeneration,
      guard,
    })
    expect(ready).toBe(true)
    return baked.render(
      scene,
      () => {
        const drawn: Mesh[] = []
        const visit = (object: Object3D) => {
          if (!object.visible) return
          if ('isMesh' in object) drawn.push(object as Mesh)
          object.children.forEach(visit)
        }
        scene.children.forEach(visit)
        return drawn
      },
      true,
    )
  }
  const settle = () => {
    let drawn: Mesh[] = []
    for (let i = 0; i < SETTLED_FRAMES; i++) drawn = frame()
    return drawn
  }
  const bumpCompiler = () => void compilerGeneration++
  return { scene, section, building, levels, guard, baked, frame, settle, bumpCompiler }
}

type FakeVisual = Group & { installedVersion?: number; appliedHash?: string | null }

/** The structure of a `LinkedVisual`: loads hand it a root whose meshes borrow shared resources. */
function linkedVisual(...parts: Mesh[]): FakeVisual {
  const visual: FakeVisual = new Group()
  visual.userData.linkedVisual = true
  if (parts.length) install(visual, 'near', ...parts)
  return visual
}

function install(visual: FakeVisual, hash: string, ...parts: Mesh[]) {
  visual.clear()
  visual.installedVersion = 1
  visual.appliedHash = hash
  visual.add(new Group().add(...parts))
}

function part(geometry: BufferGeometry, material: Material | Material[], x = 0): Mesh {
  const mesh = new Mesh(geometry, material)
  mesh.position.x = x
  mesh.castShadow = true
  return mesh
}

const isPool = (mesh: Mesh) => mesh.name.startsWith('static-scene-live-pool')
const poolsOf = (drawn: Mesh[]) => drawn.filter(isPool) as InstancedMesh[]
const nativeOf = (drawn: Mesh[]) => drawn.filter((mesh) => !isPool(mesh) && !isMerged(mesh))
const isMerged = (mesh: Mesh) => mesh.userData.crossStorey === true
const mergedOf = (drawn: Mesh[]) => drawn.filter(isMerged)
const trianglesOf = (mesh: Mesh) =>
  mesh.geometry.groups.reduce((sum, group) => sum + group.count, 0) / 3
const positionsOf = (pool: InstancedMesh) =>
  Array.from({ length: pool.count }, (_, i) => {
    const matrix = new Matrix4()
    pool.getMatrixAt(i, matrix)
    return new Vector3().setFromMatrixPosition(matrix.premultiply(pool.matrixWorld)).toArray()
  })

describe('linked visuals', () => {
  const setup = (storeys = 4) => {
    const frameGeometry = new BoxGeometry(1, 2, 0.1)
    const oak = new MeshStandardMaterial()
    const visuals: FakeVisual[] = []
    const t = tower(storeys, (level) => {
      const visual = linkedVisual(part(frameGeometry, oak, 2))
      visuals.push(visual)
      level.add(visual)
    })
    return { ...t, frameGeometry, oak, visuals }
  }

  test('one instanced draw borrows the authored geometry and material, at exact positions', () => {
    const t = setup()
    const before = t.visuals.map((visual) => visual.children[0]!.children[0]! as Mesh)
    const drawn = t.settle()
    expect(drawn).toHaveLength(1)
    const [pool] = poolsOf(drawn)
    expect(pool!.geometry).toBe(t.frameGeometry)
    expect(pool!.material).toBe(t.oak)
    expect(positionsOf(pool!)).toEqual([0, 1, 2, 3].map((i) => [2, i * STOREY_M, 0]))
    expect(t.baked.getStats()).toMatchObject({ livePools: 1, livePooledSources: 4 })
    // The authored visuals stay mounted, visible and untouched.
    expect(t.visuals.map((visual) => visual.children[0]!.children[0]! as Mesh)).toEqual(before)
    expect(before.every((mesh) => mesh.visible && mesh.layers.mask === 1)).toBe(true)

    const uploads = pool!.instanceMatrix.version
    t.frame()
    expect(pool!.instanceMatrix.version).toBe(uploads)
  })

  test('glass stays native while the opaque frame around it is pooled', () => {
    const pane = new MeshStandardMaterial({ transparent: true, opacity: 0.3 })
    const slotGlass = new MeshStandardMaterial()
    const t = setup()
    const panes = t.visuals.flatMap((visual) => {
      const byMaterial = part(new BoxGeometry(1, 1, 0.01), pane)
      const bySlot = part(new BoxGeometry(1, 1, 0.01), slotGlass)
      bySlot.userData.slotId = ['glass']
      visual.children[0]!.add(byMaterial, bySlot)
      return [byMaterial, bySlot]
    })
    const drawn = t.settle()
    expect(poolsOf(drawn).map(({ count }) => count)).toEqual([4])
    expect(new Set(nativeOf(drawn))).toEqual(new Set(panes))
  })

  test('animated, held, callback and per-instance looks keep their native draw', () => {
    const variants: ((visual: FakeVisual, mesh: Mesh) => void)[] = [
      (visual) => Object.assign(visual.userData, { itemHasAnimations: true }),
      (visual) => Object.assign(visual.userData, { selected: true }),
      (_, mesh) => Object.assign(mesh, { onBeforeRender: () => {} }),
      (_, mesh) => Object.assign(mesh, { material: new MeshStandardMaterial() }),
    ]
    for (const vary of variants) {
      const t = setup()
      const meshes = t.visuals.map((visual) => {
        const mesh = visual.children[0]!.children[0]! as Mesh
        vary(visual, mesh)
        return mesh
      })
      expect(t.settle()).toEqual(meshes)
    }
  })

  test('visuals that load or mount after the bake join the pool without a rebake', () => {
    const t = setup()
    const late = linkedVisual()
    const structure = new Group()
    const proxy = new Group().add(structure)
    proxy.userData.linkedLevelProxy = true
    t.levels[1]!.add(late, proxy)
    t.settle()

    install(late, 'near', part(t.frameGeometry, t.oak, 5))
    const mounted = linkedVisual(part(t.frameGeometry, t.oak, 7))
    structure.add(mounted)
    const arriving = t.frame()
    expect(nativeOf(arriving)).toHaveLength(2)
    expect(poolsOf(arriving)[0]!.count).toBe(4)

    const settled = t.settle()
    expect(nativeOf(settled)).toHaveLength(0)
    expect(positionsOf(poolsOf(settled)[0]!).slice(4)).toEqual([
      [5, STOREY_M, 0],
      [7, STOREY_M, 0],
    ])
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 0 })
  })

  test('a source that changes draws natively in the same frame, then rejoins', () => {
    const far = new BoxGeometry(1, 2, 0.1)
    const changes: ((visual: FakeVisual, mesh: Mesh) => void)[] = [
      (visual) => install(visual, 'far', part(far, new MeshStandardMaterial())),
      (visual) => Object.assign(visual, { installedVersion: 2 }),
      (visual) => Object.assign(visual, { appliedHash: 'far' }),
      (visual) => visual.position.setX(3),
      (_, mesh) => Object.assign(mesh, { material: new MeshStandardMaterial() }),
      (_, mesh) => Object.assign(mesh, { castShadow: false }),
      (_, mesh) => mesh.parent!.add(part(far, new MeshStandardMaterial())),
    ]
    for (const change of changes) {
      const t = setup()
      const [pool] = poolsOf(t.settle())
      const visual = t.visuals[1]!
      change(visual, visual.children[0]!.children[0]! as Mesh)
      const drawn = t.frame()
      expect(pool!.count).toBe(3)
      expect(nativeOf(drawn)).toEqual(visual.children[0]!.children as Mesh[])
    }
    const t = setup()
    t.settle()
    t.visuals[1]!.position.x = 3
    expect(nativeOf(t.settle())).toHaveLength(0)
  })

  test('a pool that must wait to grow keeps drawing what it holds', () => {
    const t = setup(2)
    const other = new BoxGeometry(3, 1, 1)
    t.settle()
    // Both pools need a new instanced mesh on the same frame: 20 visuals outgrow 16 slots.
    for (const level of t.levels) {
      level.add(linkedVisual(part(other, t.oak)))
      for (let i = 0; i < 9; i++) level.add(linkedVisual(part(t.frameGeometry, t.oak, 5 + i)))
    }
    for (let i = 0; i < SETTLED_FRAMES; i++) {
      const drawn = t.frame()
      const [pool] = poolsOf(drawn)
      const instances = poolsOf(drawn).reduce((sum, { count }) => sum + count, 0)
      expect(instances + nativeOf(drawn).length).toBe(22)
      expect(pool!.count).toBeGreaterThanOrEqual(2)
    }
    expect(poolsOf(t.frame()).map(({ count }) => count)).toEqual([20, 2])
  })

  test('a removed source only moves the instances behind it', () => {
    const t = setup()
    const [pool] = poolsOf(t.settle())
    pool!.instanceMatrix.clearUpdateRanges()
    t.visuals[2]!.visible = false
    t.frame()
    expect(pool!.count).toBe(3)
    expect(pool!.instanceMatrix.updateRanges).toEqual([{ start: 2 * 16, count: 16 }])
  })

  test('a storey being edited leaves the pool and draws its own visuals', () => {
    const t = setup()
    const [pool] = poolsOf(t.settle())
    t.guard.liveLevelIds = new Set(['L2'])
    const drawn = t.frame()
    expect(pool!.count).toBe(3)
    expect(nativeOf(drawn)).toEqual([t.visuals[2]!.children[0]!.children[0]! as Mesh])
  })

  test('held casters move to a shadow-only sibling, and only while shadows render', () => {
    const t = setup()
    t.settle()
    const hold = (index: number, mask: number) =>
      t.visuals[index]!.traverse((object) => {
        object.layers.mask = mask
      })
    hold(0, SHADOW_ONLY_MASK)
    hold(1, SHADOW_ONLY_MASK)
    expect(t.frame().map((mesh) => (mesh as InstancedMesh).count)).toEqual([2])
    const [color, shadow] = poolsOf(t.frame(true))
    expect([color!.count, shadow!.count]).toEqual([2, 2])
    expect(shadow!.layers.mask).toBe(SHADOW_ONLY_MASK)
    expect(color!.layers.mask).toBe(1)
    hold(0, 1)
    hold(1, 1)
    expect(t.frame().map((mesh) => (mesh as InstancedMesh).count)).toEqual([4])
  })

  test('a section cut clips the pool of a clipped building', () => {
    const t = setup()
    t.settle()
    t.section.enabled = true
    t.section.clippingPlanes = [new Plane(new Vector3(0, -1, 0), 6)]
    t.guard.sectionActive = true
    const [pool] = poolsOf(t.settle())
    const isClipped = () =>
      t.scene.children.some((node) => 'isClippingGroup' in node && node.children.includes(pool!))
    expect(t.baked.render(t.scene, isClipped, true)).toBe(true)
  })

  test('mirrored storeys pool apart, with the winding of their native draw', () => {
    const geometry = new BoxGeometry(1, 2, 0.1)
    const material = new MeshStandardMaterial()
    const t = tower(4, (level, i) => {
      const visual = linkedVisual(part(geometry, material, 2))
      if (i >= 2) visual.scale.x = -1
      level.add(visual)
    })
    const pools = poolsOf(t.settle())
    expect(pools.map((pool) => Math.sign(pool.matrixWorld.determinant()))).toEqual([1, -1])
    expect(positionsOf(pools[1]!)).toEqual([
      [-2, 2 * STOREY_M, 0],
      [-2, 3 * STOREY_M, 0],
    ])
  })

  test('a moving view adopts and builds a few at a time once its first frames are drawn', () => {
    const material = new MeshStandardMaterial()
    const t = tower(2, () => {})
    /** Mounts eight new pairs and lists how many sources are pooled, frame by frame. */
    const pooledAfterMount = () => {
      const geometries = Array.from({ length: 8 }, () => new BoxGeometry(1, 1, 1))
      for (const level of t.levels) {
        level.clear()
        level.add(...geometries.map((geometry) => linkedVisual(part(geometry, material))))
      }
      return Array.from({ length: 10 }, () => {
        const drawn = t.frame()
        const pooled = poolsOf(drawn).reduce((sum, pool) => sum + pool.count, 0)
        expect(pooled + nativeOf(drawn).length).toBe(16)
        return pooled
      })
    }
    let now = 0
    let adoptionMs = 0
    const clock = spyOn(performance, 'now').mockImplementation(() => (now += adoptionMs))
    try {
      expect(pooledAfterMount().slice(0, 3)).toEqual([0, 16, 16])
      // Four new instanced meshes per frame, two sources each.
      expect(pooledAfterMount().slice(0, 4)).toEqual([0, 8, 16, 16])
      // Two adoptions of a millisecond pass the budget, so eight pairs take eight frames.
      adoptionMs = 1
      const pooled = pooledAfterMount()
      const steps = pooled.map((count, i) => count - (pooled[i - 1] ?? 0))
      expect(Math.max(...steps)).toBeLessThanOrEqual(4)
      expect(pooled[7]).toBeLessThan(16)
      expect(pooled.at(-1)).toBe(16)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('repeated linked templates', () => {
  const template = (geometry: BufferGeometry, material: Material, x: number) => {
    const mesh = new InstancedMesh(geometry, material, 3)
    mesh.userData.linkedTemplate = true
    for (let i = 0; i < 3; i++) mesh.setMatrixAt(i, new Matrix4().makeTranslation(x, i, 0))
    return mesh
  }
  const setup = () => {
    const geometry = new BoxGeometry(1, 1, 1)
    const material = new MeshStandardMaterial()
    const t = tower(1, () => {})
    const templates = [0, 10, 20].map((x) => template(geometry, material, x))
    t.building.add(...templates)
    return { ...t, geometry, material, templates }
  }

  test('templates sharing geometry and material flatten into one draw', () => {
    const t = setup()
    const drawn = t.settle()
    expect(drawn).toHaveLength(1)
    expect(drawn[0]!.geometry).toBe(t.geometry)
    expect(positionsOf(drawn[0] as InstancedMesh)).toEqual(
      [0, 10, 20].flatMap((x) => [0, 1, 2].map((y) => [x, y, 0])),
    )
  })

  test('a new count, new matrices or a replacement is on screen the same frame', () => {
    const t = setup()
    const [pool] = poolsOf(t.settle())
    t.templates[0]!.count = 2
    expect(nativeOf(t.frame())).toEqual([t.templates[0]!])
    expect(pool!.count).toBe(6)
    t.templates[1]!.instanceMatrix.needsUpdate = true
    expect(nativeOf(t.frame())).toEqual([t.templates[1]!])
    t.building.remove(t.templates[2]!)
    const next = template(t.geometry, t.material, 30)
    t.building.add(next)
    expect(nativeOf(t.frame())).toEqual([next])
    expect(poolsOf(t.settle())[0]!.count).toBe(8)
  })

  test('dynamic or tinted templates are never pooled', () => {
    const t = setup()
    t.templates[0]!.instanceMatrix.setUsage(DynamicDrawUsage)
    t.templates[1]!.setColorAt(0, new MeshStandardMaterial().color)
    expect(t.settle()).toEqual(t.templates)
  })
})

describe('batches their owner keeps rewriting', () => {
  const batches = (storeys: number, kind: 'item' | 'grouped' | 'compiled') => {
    const materials = [new MeshStandardMaterial(), new MeshStandardMaterial()]
    const sources: Mesh[] = []
    const compiled = new Group()
    compiled.name = 'compiled-root'
    const t = tower(storeys, (level, i) => {
      const mesh = part(new BoxGeometry(1, 1, 1), kind === 'grouped' ? materials : materials[0]!)
      sources.push(mesh)
      if (kind === 'grouped') {
        mesh.geometry.clearGroups()
        mesh.geometry.addGroup(0, 18, 0)
        mesh.geometry.addGroup(18, 18, 1)
      }
      if (kind !== 'compiled') {
        mesh.userData.nodeBatch = true
        level.add(mesh)
        return
      }
      const storey = new Group()
      storey.name = `compiled-storey:L${i}`
      storey.position.y = i * STOREY_M
      storey.add(new Group().add(mesh))
      compiled.add(storey)
    })
    t.scene.add(compiled)
    return { ...t, compiled, materials, sources }
  }

  test('storeys share one draw per material from two up, and a lone batch keeps its own', () => {
    for (const [kind, draws] of [
      ['item', 1],
      ['grouped', 2],
      ['compiled', 1],
    ] as const) {
      const t = batches(3, kind)
      const drawn = t.frame()
      expect(mergedOf(drawn)).toHaveLength(draws)
      expect(nativeOf(drawn)).toHaveLength(0)
      expect(mergedOf(drawn).reduce((sum, mesh) => sum + trianglesOf(mesh), 0)).toBe(36)
      expect(t.baked.getStats().dynamicSourcesMerged).toBe(3)
      expect(t.sources.every((mesh) => mesh.parent && mesh.visible)).toBe(true)
      expect(mergedOf(batches(2, kind).frame())).toHaveLength(draws)
      expect(nativeOf(batches(1, kind).frame())).toHaveLength(1)
    }
  })

  test('any rewrite brings the original back at once, without touching the merged buffers', () => {
    const rewrites: ((mesh: Mesh) => void)[] = [
      (mesh) => Object.assign(mesh.geometry.index!, { needsUpdate: true }),
      (mesh) => Object.assign(mesh.geometry.attributes.position!, { needsUpdate: true }),
      (mesh) => mesh.geometry.setDrawRange(0, 12),
      (mesh) => Object.assign(mesh, { geometry: mesh.geometry.clone() }),
      (mesh) => Object.assign(mesh, { material: new MeshStandardMaterial() }),
      (mesh) => mesh.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial())),
      (mesh) => mesh.layers.enable(3),
    ]
    for (const rewrite of rewrites) {
      const t = batches(4, 'item')
      const [merged] = mergedOf(t.frame())
      const { index, attributes } = merged!.geometry
      const uploads = [index!.version, attributes.position!.version]
      rewrite(t.sources[1]!)
      const drawn = t.frame()
      expect(nativeOf(drawn)[0]).toBe(t.sources[1]!)
      expect(trianglesOf(merged!)).toBe(36)
      expect([index!.version, attributes.position!.version]).toEqual(uploads)
    }
    const grouped = batches(3, 'grouped')
    grouped.frame()
    grouped.sources[0]!.geometry.clearGroups()
    grouped.sources[0]!.geometry.addGroup(6, 12, 0)
    const drawn = grouped.frame()
    expect(nativeOf(drawn)).toEqual([grouped.sources[0]!])
    expect(mergedOf(drawn).map(trianglesOf)).toEqual([12, 12])
  })

  test('hiding a batch hides its range, and editing its storey draws the original', () => {
    const t = batches(4, 'item')
    const [merged] = mergedOf(t.frame())
    t.sources[1]!.visible = false
    expect(t.frame()).toEqual([merged!])
    expect(trianglesOf(merged!)).toBe(36)
    t.sources[1]!.visible = true
    t.guard.liveLevelIds = new Set(['L3'])
    expect(nativeOf(t.frame())).toEqual([t.sources[3]!])
    expect(trianglesOf(merged!)).toBe(36)
  })

  test('a batch with a glass group, and glass beside a merged page, stay native', () => {
    const grouped = batches(3, 'grouped')
    grouped.materials[1]!.transparent = true
    expect(new Set(grouped.frame())).toEqual(new Set(grouped.sources))

    const t = batches(3, 'compiled')
    const glass = part(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ transparent: true }))
    t.sources[1]!.parent!.add(glass)
    const drawn = t.frame()
    expect(mergedOf(drawn)).toHaveLength(1)
    expect(nativeOf(drawn)).toEqual([glass])
  })

  test('compiled pages draw live when the compiler publishes, and changed cells stay live', () => {
    const t = batches(4, 'compiled')
    t.frame()
    t.bumpCompiler()
    const published = t.frame()
    expect(mergedOf(published)).toHaveLength(0)
    expect(nativeOf(published)).toEqual(t.sources)
    expect(mergedOf(t.frame())).toHaveLength(1)

    const preview = part(new BoxGeometry(1, 1, 1), t.materials[0]!)
    t.sources[2]!.parent!.add(preview)
    const drawn = t.frame()
    expect(nativeOf(drawn)).toEqual([t.sources[2]!, preview])
    expect(trianglesOf(mergedOf(drawn)[0]!)).toBe(36)
    t.compiled.children[0]!.visible = false
    expect(trianglesOf(mergedOf(t.frame())[0]!)).toBe(24)
    expect(t.baked.getStats().bakes).toBe(1)
  })
})
