import { describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  type BufferGeometry,
  type Camera,
  DirectionalLight,
  DynamicDrawUsage,
  Group,
  InstancedMesh,
  Line,
  type Material,
  Matrix4,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  type Object3D,
  OrthographicCamera,
  PlaneGeometry,
  RepeatWrapping,
  Scene,
  Sprite,
  Texture,
  Vector3,
} from 'three'
import { SHADOW_ONLY_LAYER } from '../lib/layers'
import { hasWideUvSpan } from '../lib/materials/anti-tiling'
import { markCatalogueFinish } from '../lib/materials/unpatterned-finish'
import { setInteriorHold } from '../lib/shadow-only'
import { StaticRenderScene } from './static-render-scene'
import type { StaticSceneGuard } from './types'

const STOREY_M = 4
const BOX_INDICES = 36

type Draw = { object: Object3D; start: number; count: number; group: object | null }

function tower(storeys: number, fill: (level: Group, index: number) => void) {
  const scene = new Scene()
  const sun = new DirectionalLight(0xffffff, 2)
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  scene.add(sun)
  const levels = Array.from({ length: storeys }, (_, i) => {
    const level = new Group()
    level.userData.kind = 'level'
    level.userData.pascalId = `L${i}`
    level.position.y = i * STOREY_M
    fill(level, i)
    scene.add(level)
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
  const prepare = (bypass = false) =>
    baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass,
      moving: true,
      walkActive: true,
      shadowsEnabled: true,
      guard,
    })
  const frame = <T>(run: () => T, refreshShadows = false): T => {
    if (refreshShadows) sun.shadow.needsUpdate = true
    expect(prepare()).toBe(true)
    return baked.render(scene, run, true)
  }
  return { scene, levels, guard, baked, prepare, frame }
}

function box(material: Material | Material[], x = 0): Mesh {
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), material)
  mesh.position.x = x
  mesh.castShadow = true
  return mesh
}

function orbit(shadow = false, y = 0, halfHeight = 200): OrthographicCamera {
  const camera = new OrthographicCamera(-200, 200, halfHeight, -halfHeight, 0.1, 500)
  camera.position.set(0, y, 100)
  if (shadow) camera.layers.enable(SHADOW_ONLY_LAYER)
  camera.updateMatrixWorld(true)
  return camera
}

/** What r187's StandardDrawingPipeline would project: one item per group of an array material. */
function project(scene: Scene, camera: Camera): Draw[] {
  const draws: Draw[] = []
  const visit = (object: Object3D) => {
    if (!object.visible) return
    const mesh = object as Mesh
    if (mesh.isMesh && object.layers.test(camera.layers)) {
      const { geometry, material } = mesh
      if (Array.isArray(material)) {
        for (const group of geometry.groups) {
          if (material[group.materialIndex!]) draws.push({ object, ...group, group })
        }
      } else {
        const count = geometry.index?.count ?? geometry.attributes.position!.count
        draws.push({ object, start: 0, count, group: null })
      }
    }
    object.children.forEach(visit)
  }
  scene.children.forEach(visit)
  return draws
}

function pass<T>(scene: Scene, camera: Camera, inside: (draws: Draw[]) => T): T {
  const args = [null, scene, camera, null, null, null] as unknown as Parameters<
    Scene['onBeforeRender']
  >
  scene.onBeforeRender(...args)
  const result = inside(project(scene, camera))
  scene.onAfterRender(...args)
  return result
}

const isCross = (object: Object3D) => object.userData.crossStorey === true
const cross = (draws: Draw[]) => draws.filter(({ object }) => isCross(object))
const ranges = (draws: Draw[]) => cross(draws).map(({ start, count }) => [start, count])
const boxRange = (first: number, count: number) => [first * BOX_INDICES, count * BOX_INDICES]
const colorDraws = (t: ReturnType<typeof tower>, camera = orbit()) =>
  t.frame(() => pass(t.scene, camera, (draws) => draws))

function versions(geometry: BufferGeometry): string {
  const attributes = Object.entries(geometry.attributes).map(([name, attribute]) => {
    const { id, version } = attribute as { id: number; version: number }
    return `${name}:${id}:${version}`
  })
  return [...attributes, `index:${geometry.index!.id}:${geometry.index!.version}`].join('|')
}

describe('cross-storey meshes', () => {
  test('one draw covers every storey, in world space, split by material identity', () => {
    const a = new MeshStandardMaterial({ color: 0x999999 })
    const twin = new MeshStandardMaterial({ color: 0x999999 })
    const t = tower(4, (level, i) => {
      level.add(box(a), box(i < 3 ? twin : a, 3))
    })
    const draws = cross(colorDraws(t))
    const materials = draws.map(({ object }) => ((object as Mesh).material as Material[])[0])
    expect(new Set(materials)).toEqual(new Set([a, twin]))
    expect(new Set(draws.map(({ count }) => count / BOX_INDICES))).toEqual(new Set([3, 5]))

    const { geometry } = draws.find(({ object }) =>
      ((object as Mesh).material as Material[]).includes(a),
    )!.object as Mesh
    geometry.computeBoundingBox()
    expect(geometry.boundingBox!.min.y).toBe(-0.5)
    expect(geometry.boundingBox!.max.y).toBe(3 * STOREY_M + 0.5)
    expect(t.baked.getStats()).toMatchObject({ crossStoreyMeshes: 2, crossStoreyColorRuns: 2 })
    t.baked.dispose()
  })

  test('draw state, shadow flags and render order each keep their own mesh', () => {
    const material = new MeshStandardMaterial()
    const variants: ((mesh: Mesh) => void)[] = [
      () => {},
      (mesh) => Object.assign(mesh, { castShadow: false }),
      (mesh) => Object.assign(mesh, { receiveShadow: true }),
      (mesh) => Object.assign(mesh, { renderOrder: 2 }),
      (mesh) => mesh.geometry.deleteAttribute('uv'),
    ]
    const t = tower(3, (level) => {
      for (const vary of variants) {
        const mesh = box(material)
        vary(mesh)
        level.add(mesh)
      }
    })
    expect(cross(colorDraws(t))).toHaveLength(variants.length)
    t.baked.dispose()
  })

  test('surfaces that blend, refract, displace or run callbacks never merge across storeys', () => {
    const node = {} as never
    const excluded: Record<string, Material> = {
      transparent: new MeshStandardMaterial({ transparent: true }),
      opacity: new MeshStandardMaterial({ opacity: 0.5 }),
      transmission: new MeshPhysicalMaterial({ transmission: 0.4 }),
      transmissionNode: Object.assign(new MeshStandardMaterial(), { transmissionNode: node }),
      backdropNode: Object.assign(new MeshStandardMaterial(), { backdropNode: node }),
      positionNode: Object.assign(new MeshStandardMaterial(), { positionNode: node }),
      vertexNode: Object.assign(new MeshStandardMaterial(), { vertexNode: node }),
      displaced: new MeshStandardMaterial({
        displacementMap: new Texture(),
        displacementScale: 0.1,
      }),
    }
    const glass = new MeshStandardMaterial()
    glass.userData.isGlass = true
    excluded.glass = glass
    const plain = new MeshStandardMaterial()
    const t = tower(3, (level) => {
      for (const material of Object.values(excluded)) level.add(box(material))
      const before = box(plain)
      before.onBeforeRender = () => {}
      const after = box(plain)
      after.onAfterRender = () => {}
      level.add(before, after)
    })
    // Root content shares a material with the storeys and still stays out.
    t.scene.add(box(plain))
    expect(cross(colorDraws(t))).toHaveLength(0)
    expect(t.baked.getStats().crossStoreyMeshes).toBe(0)
    t.baked.dispose()
  })

  test('a bucket on fewer than three storeys keeps its per-level meshes', () => {
    const material = new MeshStandardMaterial()
    const t = tower(3, (level, i) => {
      if (i > 0) level.add(box(material), box(material, 3))
    })
    const draws = colorDraws(t)
    expect(cross(draws)).toHaveLength(0)
    expect(draws.map(({ count }) => count)).toEqual([2 * BOX_INDICES, 2 * BOX_INDICES])
    t.baked.dispose()
  })

  test('merging never flips stochastic sampling, even when narrow pieces have offset UVs', () => {
    const map = new Texture()
    map.wrapS = map.wrapT = RepeatWrapping
    map.userData.pascalTextureCacheKey = 'plaster.ktx2'
    const material = new MeshStandardMaterial({ map })
    markCatalogueFinish(material, { id: 'concrete-plaster', picture: 'plaster.ktx2' })
    const panel = (scale: number, offset: number) => {
      const mesh = new Mesh(new PlaneGeometry(1, 1), material)
      const uv = mesh.geometry.attributes.uv!
      for (let i = 0; i < uv.count; i++) {
        uv.setXY(i, uv.getX(i) * scale + offset, uv.getY(i) * scale)
      }
      return mesh
    }
    const t = tower(3, (level, i) => {
      // Two narrow panels per storey, ten repeats apart on every storey, and one wide slab.
      level.add(panel(1, i * 10), panel(1, i * 10 + 5), panel(8, 0))
    })
    const merged = cross(colorDraws(t)).map(({ object, count }) => ({
      count,
      wide: hasWideUvSpan((object as Mesh).geometry, material),
    }))
    expect(merged).toHaveLength(2)
    expect(merged).toContainEqual({ count: 6 * 6, wide: false })
    expect(merged).toContainEqual({ count: 3 * 6, wide: true })
    t.baked.dispose()
  })

  test('vertex caps split at a storey boundary', () => {
    const material = new MeshStandardMaterial()
    const t = tower(5, (level) => {
      // Five distinct 10k geometries per storey stay under the large-mesh pool.
      for (let i = 0; i < 5; i++) level.add(new Mesh(new PlaneGeometry(1, 1, 99, 99), material))
    })
    const meshes = cross(colorDraws(t)).map(({ object }) => (object as Mesh).geometry)
    const counts = meshes.map((geometry) => geometry.attributes.position!.count)
    expect(counts).toEqual([100_000, 100_000, 50_000])
    t.baked.dispose()
  })
})

describe('visible ranges', () => {
  const setup = (storeys: number) => {
    const material = new MeshStandardMaterial()
    return tower(storeys, (level) => void level.add(box(material)))
  }

  test('hiding, soloing and restoring storeys only swaps groups, for any number of runs', () => {
    const t = setup(7)
    const all = colorDraws(t)
    const mesh = cross(all)[0]!.object as Mesh
    const uploaded = versions(mesh.geometry)
    const materialArray = mesh.material
    const show = (...visible: number[]) => {
      for (const [i, level] of t.levels.entries()) level.visible = visible.includes(i)
      return ranges(colorDraws(t))
    }

    expect(ranges(all)).toEqual([boxRange(0, 7)])
    expect(show(0, 1, 2, 4, 5, 6)).toEqual([boxRange(0, 3), boxRange(4, 3)])
    expect(show(0, 2, 3, 6)).toEqual([boxRange(0, 1), boxRange(2, 2), boxRange(6, 1)])
    expect(show(0, 2, 4, 6)).toHaveLength(4)
    expect(show(3)).toEqual([boxRange(3, 1)])
    expect(show()).toEqual([])
    expect(show(0, 1, 2, 3, 4, 5, 6)).toEqual([boxRange(0, 7)])
    expect(versions(mesh.geometry)).toBe(uploaded)
    expect(mesh.material).toBe(materialArray)
    expect(t.baked.getStats().bakes).toBe(1)
    t.baked.dispose()
  })

  test('a nested shadow pass draws cutaway storeys without leaking either set of ranges', () => {
    const t = setup(5)
    colorDraws(t)
    const shadowOnly = t.guard.shadowOnlyLevels as Set<Object3D>
    shadowOnly.add(t.levels[1]!).add(t.levels[4]!)
    const colorRanges = [boxRange(0, 1), boxRange(2, 2)]

    t.frame(() => {
      const outside = cross(project(t.scene, orbit()))[0]!.object as Mesh
      pass(t.scene, orbit(), (outer) => {
        expect(ranges(outer)).toEqual(colorRanges)
        const held = cross(outer).map(({ group }) => ({ group, copy: { ...group } }))
        pass(t.scene, orbit(true), (shadow) => {
          expect(ranges(shadow)).toEqual([boxRange(0, 5)])
          for (const { group } of cross(shadow)) {
            expect(held.some((item) => item.group === group)).toBe(false)
          }
        })
        // The outer list was projected before the nested pass and is drawn after it.
        for (const { group, copy } of held) expect(group).toEqual(copy)
        expect(ranges(project(t.scene, orbit()))).toEqual(colorRanges)
      })
      expect(outside.geometry.groups).toHaveLength(2)
    }, true)
    expect(t.baked.getStats()).toMatchObject({ crossStoreyColorRuns: 2, crossStoreyShadowRuns: 1 })
    t.baked.dispose()
  })

  test('a throwing pass restores the groups of every open camera', () => {
    const t = setup(3)
    colorDraws(t)
    ;(t.guard.shadowOnlyLevels as Set<Object3D>).add(t.levels[2]!)
    let mesh: Mesh | undefined
    expect(() =>
      t.frame(() => {
        pass(t.scene, orbit(), (draws) => {
          mesh = cross(draws)[0]!.object as Mesh
          pass(t.scene, orbit(true), () => {
            throw new Error('lost device')
          })
        })
      }, true),
    ).toThrow('lost device')
    const kept = mesh!.geometry.groups.map(({ start, count }) => [start, count])
    expect(kept).toEqual([boxRange(0, 2)])
    expect(mesh!.visible).toBe(true)
    t.baked.dispose()
  })

  test('frustum culling trims whole storeys off a run and never adds a draw', () => {
    const t = setup(9)
    const middle = colorDraws(t, orbit(false, 4 * STOREY_M, 1))
    expect(ranges(middle)).toEqual([boxRange(4, 1)])
    expect(ranges(colorDraws(t, orbit(false, 500, 1)))).toEqual([])
    expect(ranges(colorDraws(t))).toEqual([boxRange(0, 9)])
    t.baked.dispose()
  })

  test('interior reveals draw contiguous sources together and shadow-held ones only in shadow', () => {
    const material = new MeshStandardMaterial()
    const furniture: Mesh[] = []
    const t = tower(3, (level) => {
      for (let i = 0; i < 4; i++) {
        const mesh = box(material, i * 2)
        setInteriorHold(mesh, true)
        furniture.push(mesh)
        level.add(mesh)
      }
    })
    expect(colorDraws(t)).toHaveLength(0)
    const reveal = (...visible: number[]) => {
      for (const [i, mesh] of furniture.entries()) setInteriorHold(mesh, !visible.includes(i))
    }

    reveal(1, 2, 3, 4, 5, 9)
    expect(ranges(colorDraws(t))).toEqual([boxRange(1, 5), boxRange(9, 1)])
    t.frame(() => {
      pass(t.scene, orbit(), (draws) => expect(draws).toHaveLength(2))
      pass(t.scene, orbit(true), (draws) => expect(ranges(draws)).toEqual([boxRange(0, 12)]))
    }, true)

    furniture[3]!.visible = false
    expect(ranges(colorDraws(t))).toEqual([boxRange(1, 2), boxRange(4, 2), boxRange(9, 1)])
    furniture[3]!.visible = true
    reveal(...furniture.keys())
    expect(ranges(colorDraws(t))).toEqual([boxRange(0, 12)])
    t.baked.dispose()
  })

  test('an edited storey leaves the shared mesh for good without rebuilding it', () => {
    const t = setup(4)
    const mesh = cross(colorDraws(t))[0]!.object as Mesh
    const uploaded = versions(mesh.geometry)
    const holed = [boxRange(0, 2), boxRange(3, 1)]

    t.guard.liveLevelIds = new Set(['L2'])
    t.frame(() => {
      expect(t.scene.children).toContain(t.levels[2]!)
      expect(ranges(project(t.scene, orbit()))).toEqual(holed)
    })
    t.guard.liveLevelIds = new Set()
    const settled = colorDraws(t)
    expect(ranges(settled)).toEqual(holed)
    expect(settled.filter(({ object }) => !isCross(object))).toHaveLength(1)
    expect(cross(settled)[0]!.object).toBe(mesh)
    expect(versions(mesh.geometry)).toBe(uploaded)
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 1 })
    t.baked.dispose()
  })
})

describe('exact pooling of sources that must not be merged', () => {
  const poolOf = (draws: Draw[]) =>
    draws
      .map(({ object }) => object as InstancedMesh)
      .filter((mesh) => mesh.name === 'static-scene-instanced-pool')

  const matricesOf = (pool: InstancedMesh) =>
    Array.from({ length: pool.count }, (_, i) => {
      const matrix = new Matrix4()
      pool.getMatrixAt(i, matrix)
      return matrix.premultiply(pool.matrixWorld)
    })

  test('large and displaced meshes share one geometry, and stay native on a single storey', () => {
    const large = new PlaneGeometry(1, 1, 119, 119)
    const small = new BoxGeometry(1, 1, 1)
    const plain = new MeshStandardMaterial()
    const displaced = new MeshStandardMaterial({
      displacementMap: new Texture(),
      displacementScale: 0.05,
    })
    const sources: Mesh[] = []
    const t = tower(3, (level) => {
      const relief = new Mesh(small, displaced)
      relief.scale.set(2, 1, 1)
      relief.rotation.y = 0.3
      sources.push(new Mesh(large, plain), relief)
      level.add(...sources.slice(-2))
    })
    const lonely = new Mesh(new PlaneGeometry(1, 1, 119, 119), plain)
    t.levels[0]!.add(lonely)

    const draws = colorDraws(t)
    const pools = poolOf(draws)
    expect(draws).toHaveLength(3)
    expect(draws.some(({ object }) => object === lonely)).toBe(true)
    expect(pools.map(({ geometry }) => geometry)).toEqual([large, small])
    expect(pools.map(({ count }) => count)).toEqual([3, 3])
    const reliefs = sources.filter(({ geometry }) => geometry === small)
    matricesOf(pools[1]!).forEach((matrix, i) => {
      // Instance matrices are float32, the precision a model matrix uniform has too.
      expect(matrix.elements).toEqual(reliefs[i]!.matrixWorld.elements.map(Math.fround))
    })
    t.baked.dispose()
  })

  const instancedTower = (vary: (mesh: InstancedMesh) => void = () => {}) => {
    const geometry = new PlaneGeometry(1, 1, 39, 39)
    const material = new MeshStandardMaterial()
    const sources: InstancedMesh[] = []
    const t = tower(3, (level) => {
      const mesh = new InstancedMesh(geometry, material, 4)
      mesh.castShadow = true
      mesh.rotation.y = 0.5
      for (let i = 0; i < 4; i++) mesh.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0))
      vary(mesh)
      sources.push(mesh)
      level.add(mesh)
    })
    return { ...t, geometry, sources }
  }

  test('static instanced meshes flatten into one pool with their exact world matrices', () => {
    const t = instancedTower()
    const draws = colorDraws(t)
    const [pool] = poolOf(draws)
    expect(draws).toHaveLength(1)
    expect(pool!.geometry).toBe(t.geometry)
    const expected = t.sources.flatMap((source) =>
      matricesOf(source).map((matrix) => new Vector3(1, 2, 3).applyMatrix4(matrix)),
    )
    const actual = matricesOf(pool!).map((matrix) => new Vector3(1, 2, 3).applyMatrix4(matrix))
    expect(actual).toHaveLength(12)
    for (const [i, point] of actual.entries()) {
      expect(point.distanceTo(expected[i]!)).toBeLessThan(1e-5)
    }
    const uploads = pool!.instanceMatrix.version
    colorDraws(t)
    expect(pool!.instanceMatrix.version).toBe(uploads)
    t.levels[1]!.visible = false
    colorDraws(t)
    expect(pool!.count).toBe(8)
    t.baked.dispose()
  })

  test('dynamic, tinted, tangent-mapped and refractive instances stay native', () => {
    const refractive = new MeshPhysicalMaterial({ transmission: 1 })
    const variants: ((mesh: InstancedMesh) => void)[] = [
      (mesh) => mesh.instanceMatrix.setUsage(DynamicDrawUsage),
      (mesh) => mesh.setColorAt(0, new MeshStandardMaterial({ color: 0xff0000 }).color),
      (mesh) => mesh.geometry.setAttribute('tangent', mesh.geometry.attributes.position!.clone()),
      (mesh) => {
        mesh.material = refractive
      },
    ]
    for (const vary of variants) {
      const t = instancedTower(vary)
      const draws = colorDraws(t)
      expect(poolOf(draws)).toHaveLength(0)
      expect(draws.map(({ object }) => object)).toEqual(t.sources)
      t.baked.dispose()
    }
  })

  test('a pooled source keeps its interior hold, and draws natively once its instances change', () => {
    const t = instancedTower()
    const [pool] = poolOf(colorDraws(t))
    setInteriorHold(t.sources[1]!, true)
    colorDraws(t)
    expect(pool!.count).toBe(8)
    t.frame(() => {
      const casters = pass(t.scene, orbit(true), (draws) => draws)
      const counts = casters.map(({ object }) => (object as InstancedMesh).count)
      expect(counts).toEqual([8, 4])
    }, true)
    setInteriorHold(t.sources[1]!, false)

    t.sources[2]!.setMatrixAt(0, new Matrix4().makeTranslation(9, 0, 0))
    t.sources[2]!.instanceMatrix.needsUpdate = true
    const draws = colorDraws(t)
    expect(pool!.count).toBe(8)
    expect(draws.map(({ object }) => object)).toEqual([pool!, t.sources[2]!])
    t.baked.dispose()
  })
})

describe('ready flag, census and stale checks', () => {
  test('ready persists after a baked pass and clears on fallback, failure and disposal', () => {
    const material = new MeshStandardMaterial()
    const t = tower(3, (level) => void level.add(box(material)))
    t.scene.add(new Line(), new Sprite())
    const data = t.scene.userData
    expect(t.prepare()).toBe(true)
    expect(data.__staticRenderReady).toBeFalsy()
    t.frame(() => expect(data.__staticRenderActive).toBe(true))
    expect(data.__staticRenderActive).toBeFalsy()
    expect(data.__staticRenderReady).toBe(true)
    expect(data.__staticRenderCensus).toEqual({ meshes: 1, lines: 1, sprites: 1, lights: 1 })

    expect(t.prepare(true)).toBe(false)
    expect(data.__staticRenderReady).toBe(false)
    t.frame(() => {})
    expect(data.__staticRenderReady).toBe(true)
    expect(() =>
      t.frame(() => {
        throw new Error('lost device')
      }),
    ).toThrow('lost device')
    expect(data.__staticRenderReady).toBe(false)
    t.frame(() => {})
    t.baked.invalidate()
    expect(data.__staticRenderReady).toBe(false)
    t.frame(() => {})
    t.baked.dispose()
    expect(data.__staticRenderReady).toBe(false)
  })

  test('at most four idle storeys are scanned per frame, and every storey within one rotation', () => {
    const scans = new Map<number, number>()
    const material = new MeshStandardMaterial()
    const t = tower(10, (level, i) => {
      const wing = new Group()
      wing.userData.kind = 'building'
      wing.add(box(material))
      let visible = true
      Object.defineProperty(wing, 'visible', {
        get: () => {
          scans.set(i, (scans.get(i) ?? 0) + 1)
          return visible
        },
        set: (value: boolean) => {
          visible = value
        },
      })
      level.add(wing)
    })
    colorDraws(t)
    const seen = new Set<number>()
    for (let turn = 0; turn < 3; turn++) {
      scans.clear()
      expect(t.prepare()).toBe(true)
      expect(scans.size).toBeLessThanOrEqual(4)
      for (const storey of scans.keys()) seen.add(storey)
    }
    expect(seen.size).toBe(10)
    t.baked.dispose()
  })
})
