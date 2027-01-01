import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { type MaterialMapProperties, MaterialPresetPayloadSchema } from '@pascal-app/core'
import {
  BoxGeometry,
  Matrix3,
  Mesh,
  PerspectiveCamera,
  RenderTarget,
  Scene,
  Texture,
  TextureLoader,
  Vector3,
} from 'three'
import type { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu'
import { createSettledArms, drawBoth } from '../engine/__tests__/retained-arms'
import { bake } from '../engine/__tests__/retained-world'
import { drawMaterials, recordMipmaps } from './__tests__/recorded-materials'
import {
  applyMaterialPresetToMaterials,
  clearMaterialCache,
  configureMaterialAnisotropy,
  createMaterial,
  createMaterialFromPreset,
} from './materials'

const SIZE = 64
const url = (name: string) => `https://cdn.test/project/${name}.png`
const image = () => ({ complete: true, width: SIZE, height: SIZE })
const { load: originalLoad, loadAsync: originalLoadAsync } = TextureLoader.prototype

/** What the network was asked for, and the images that it still owes. */
let requested: string[] = []
let owed: Array<{ url: string; land: () => void; fail: () => void }> = []
const landAll = () => {
  for (const { land } of owed.splice(0)) land()
}
const settle = async () => {
  for (let i = 0; i < 6; i++) await Bun.sleep(0)
}

beforeEach(() => {
  clearMaterialCache()
  requested = []
  owed = []
  TextureLoader.prototype.load = ((address, onLoad, _progress, onError) => {
    const texture = new Texture()
    requested.push(address)
    owed.push({
      url: address,
      land: () => {
        texture.image = image()
        texture.needsUpdate = true
        onLoad?.(texture as never)
      },
      fail: () => onError?.(new Event('error')),
    })
    return texture
  }) as typeof originalLoad
  TextureLoader.prototype.loadAsync = (async (address) => {
    requested.push(address)
    return new Texture(image() as never)
  }) as typeof originalLoadAsync
})

afterEach(() => {
  Object.assign(TextureLoader.prototype, { load: originalLoad, loadAsync: originalLoadAsync })
  configureMaterialAnisotropy()
  clearMaterialCache()
})

type Placement = { repeat?: [number, number]; offset?: [number, number]; flipY?: boolean }
const placed = (name: string, placement: Placement = {}) =>
  createMaterial({ texture: { url: url(name), ...placement } }) as MeshStandardNodeMaterial

const presetOf = (maps: Record<string, string>, mapProperties: Partial<MaterialMapProperties>) =>
  MaterialPresetPayloadSchema.parse({ maps, mapProperties })

type Any = Record<string, any>
const viewer = (materials: MeshStandardNodeMaterial[]) =>
  drawMaterials(materials, new BoxGeometry(), { width: SIZE, height: SIZE })
/** What `n` images cost, uploaded once each with the mip levels under the first. */
const uploadsOf = (n: number) => ({ created: n, copies: n, mipLevels: n * Math.log2(SIZE) })

/** The transform that three gives a texture of its own. */
function uvMatrix(repeat: number[], offset = [0, 0], rotation = 0) {
  return new Matrix3().setUvTransform(
    offset[0]!,
    offset[1]!,
    repeat[0]!,
    repeat[1]!,
    rotation,
    0,
    0,
  )
}
const at = (matrix: Matrix3, u: number, v: number) =>
  new Vector3(u, v, 1).applyMatrix3(matrix).toArray().slice(0, 2)

describe('two placements of one image', () => {
  test('one request, one GPU texture, one program and the exact UVs of each', async () => {
    const a = placed('rug', { repeat: [2, 3], offset: [0.25, 0.5] })
    const b = placed('rug', { repeat: [7, 5], offset: [-0.1, 0.3] })
    landAll()
    expect(requested).toEqual([url('rug')])
    expect(a.map).not.toBe(b.map)
    expect(a.map!.source).toBe(b.map!.source)

    const view = await viewer([a, b])
    expect(view.uploads()).toEqual(uploadsOf(1))
    expect(view.gpuTexture(a.map!)).toBe(view.gpuTexture(b.map!))

    const [rugA, rugB] = view.meshes as [Mesh, Mesh]
    expect(view.pipelineOf(rugA)).toBe(view.pipelineOf(rugB))
    expect(view.fragmentOf(rugA)).toMatch(/textureSample\([^;]*\* vec3<f32>\([^;]*, 1\.0 \)/)
    const uvMatrixOf = (mesh: Mesh) => {
      // The other one is the normal matrix of a mesh that is not turned.
      const matrices = view.mat3sOf(mesh)
      expect(matrices).toHaveLength(2)
      return matrices.find((matrix) => !matrix.equals(new Matrix3()))!
    }
    const [uvA, uvB] = [uvMatrixOf(rugA), uvMatrixOf(rugB)]
    for (const [u, v] of [
      [0, 0],
      [0.5, 0.25],
      [1, 1],
    ] as const) {
      expect(at(uvA, u, v)).toEqual([u * 2 + 0.25, v * 3 + 0.5].map(Math.fround))
      const [x, y] = at(uvB, u, v)
      expect(x).toBeCloseTo(u * 7 - 0.1, 6)
      expect(y).toBeCloseTo(v * 5 + 0.3, 6)
    }
  })

  test('every slot of a rotated preset keeps the transform of its own placement', async () => {
    const slots = [
      ['map', 'albedoMap'],
      ['normalMap', 'normalMap'],
      ['roughnessMap', 'roughnessMap'],
      ['metalnessMap', 'metalnessMap'],
      ['displacementMap', 'displacementMap'],
      ['aoMap', 'aoMap'],
      ['bumpMap', 'bumpMap'],
      ['alphaMap', 'alphaMap'],
      ['emissiveMap', 'emissiveMap'],
      ['clearcoatMap', 'clearcoatMap'],
      ['clearcoatRoughnessMap', 'clearcoatRoughnessMap'],
      ['sheenColorMap', 'sheenColorMap'],
      ['sheenRoughnessMap', 'sheenRoughnessMap'],
    ] as const
    const maps = Object.fromEntries(slots.map(([, map]) => [map, url(map)]))
    const placements = [
      { repeatX: 2, repeatY: 3, rotation: 0.4 },
      { repeatX: 11, repeatY: 0.5, rotation: -1.1 },
    ]
    const materials = placements.map(
      (placement) =>
        createMaterialFromPreset(presetOf(maps, placement)) as MeshPhysicalNodeMaterial,
    )
    await settle()
    expect(requested.toSorted()).toEqual(Object.values(maps).toSorted())
    const { renderer, gpuTexture, uploads } = await viewer([])
    for (const [slot] of slots) {
      const [a, b] = materials.map((material) => (material as unknown as Any)[slot] as Texture)
      expect(a!.matrix.elements, slot).toEqual(uvMatrix([2, 3], [0, 0], 0.4).elements)
      expect(b!.matrix.elements, slot).toEqual(uvMatrix([11, 0.5], [0, 0], -1.1).elements)
      renderer.initTexture(a!)
      renderer.initTexture(b!)
      expect(gpuTexture(a!), slot).toBe(gpuTexture(b!))
    }
    expect(uploads()).toEqual(uploadsOf(slots.length))
  })

  test('slots share an image too, but never across colour spaces or orientations', async () => {
    const orm = createMaterialFromPreset(
      presetOf({ albedoMap: url('orm'), aoMap: url('orm'), roughnessMap: url('orm') }, {}),
    ) as MeshStandardNodeMaterial
    await settle()
    expect(requested).toEqual([url('orm')])
    const upright = placed('sign')
    const flipped = placed('sign', { flipY: false })
    landAll()
    const { renderer, gpuTexture } = await viewer([])
    for (const map of [orm.map, orm.aoMap, orm.roughnessMap, upright.map, flipped.map])
      renderer.initTexture(map!)
    expect(gpuTexture(orm.aoMap!)).toBe(gpuTexture(orm.roughnessMap!))
    expect(gpuTexture(orm.map!)).not.toBe(gpuTexture(orm.aoMap!))
    expect(gpuTexture(orm.map!).format).toBe('rgba8unorm-srgb')
    expect(gpuTexture(orm.aoMap!).format).toBe('rgba8unorm')
    expect(gpuTexture(upright.map!)).not.toBe(gpuTexture(flipped.map!))
  })

  test('a placement asked for while the image loads waits for the same request', async () => {
    const a = placed('slow', { repeat: [1, 1] })
    const b = placed('slow', { repeat: [4, 4] })
    const maps = [a.map!, b.map!]
    expect(maps.map((map) => [map.version, map.userData.pendingLoad])).toEqual([
      [0, true],
      [0, true],
    ])
    const view = await viewer([a, b])
    expect(view.uploads()).toEqual(uploadsOf(0))
    landAll()
    expect(maps.map((map) => [map.version, map.userData.pendingLoad])).toEqual([
      [1, false],
      [1, false],
    ])
    view.render()
    expect(view.uploads()).toEqual(uploadsOf(1))
    expect(view.gpuTexture(a.map!)).toBe(view.gpuTexture(b.map!))
    expect(requested).toHaveLength(1)
  })

  test('a failed image is asked for again by the next placement', () => {
    placed('flaky', { repeat: [1, 1] })
    placed('flaky', { repeat: [2, 2] })
    for (const { fail } of owed.splice(0)) fail()
    const retried = placed('flaky', { repeat: [3, 3] })
    expect(requested).toHaveLength(2)
    landAll()
    expect(retried.map!.version).toBe(1)
  })

  test('a placement does not inherit what another one set', () => {
    placed('tile', { repeat: [3, 3], offset: [0.5, 0.5] })
    landAll()
    const plain = placed('tile').map!
    expect([...plain.repeat, ...plain.offset, plain.flipY]).toEqual([1, 1, 0, 0, true])
  })
})

describe('the lifetime of a shared GPU texture', () => {
  test('disposing one placement never frees what another still draws', async () => {
    const materials = [2, 3, 4].map((n) => placed('stone', { repeat: [n, n] }))
    landAll()
    const view = await viewer(materials)
    expect(view.live.size).toBe(1)
    const [a, b, c] = materials.map(({ map }) => map!) as [Texture, Texture, Texture]

    // The first one created the GPU texture.
    view.scene.remove(view.meshes[0]!)
    a.dispose()
    view.render()
    expect(view.live.size).toBe(1)
    expect(view.submitted()).toContain('texture')
    expect(view.submitted()).not.toContain('destroyed')

    view.scene.remove(view.meshes[1]!)
    b.dispose()
    b.dispose()
    view.render()
    expect(view.live.size).toBe(1)
    expect(view.submitted()).not.toContain('destroyed')

    view.scene.remove(view.meshes[2]!)
    c.dispose()
    expect(view.live.size).toBe(0)
    expect(view.uploads()).toEqual(uploadsOf(1))

    // Three allows a disposed texture to be drawn again.
    view.scene.add(view.meshes[0]!)
    view.render()
    expect(view.live.size).toBe(1)
    expect(view.uploads()).toEqual(uploadsOf(2))
    expect(view.submitted()).not.toContain('destroyed')
  })

  test('two renderers each own theirs', async () => {
    const materials = [2, 3].map((n) => placed('stone', { repeat: [n, n] }))
    landAll()
    const [main, preview] = [await viewer(materials), await viewer(materials)]
    expect([main.live.size, preview.live.size]).toEqual([1, 1])
    preview.renderer.dispose()
    expect(main.live.size).toBe(1)
    main.render()
    expect(main.submitted()).not.toContain('destroyed')
    for (const { map } of materials) map!.dispose()
    expect(main.live.size).toBe(0)
  })

  test('a new anisotropy changes the samplers without a second copy', async () => {
    const materials = [2, 3].map((n) => placed('stone', { repeat: [n, n] }))
    landAll()
    const view = await viewer(materials)
    configureMaterialAnisotropy(4)
    view.render()
    expect(view.uploads()).toEqual(uploadsOf(1))
    expect(view.submitted()).toContain('"maxAnisotropy":4')
    expect(view.submitted()).not.toContain('"maxAnisotropy":8')
  })

  test('a map flipped in place leaves the pixels of its siblings alone', async () => {
    const maps = { albedoMap: url('flip') }
    const shared = createMaterialFromPreset(presetOf(maps, {})) as MeshStandardNodeMaterial
    await settle()
    const own = createMaterial().clone() as MeshStandardNodeMaterial
    own.userData = {}
    applyMaterialPresetToMaterials(own, presetOf(maps, {}))
    expect(own.map).not.toBe(shared.map)
    const view = await viewer([shared, own])
    expect(view.uploads()).toEqual(uploadsOf(1))
    const before = view.gpuTexture(shared.map!)

    applyMaterialPresetToMaterials(own, presetOf(maps, { flipY: !own.map!.flipY }))
    await settle()
    view.render()
    expect(view.gpuTexture(shared.map!)).toBe(before)
    expect(view.gpuTexture(own.map!)).not.toBe(before)
    expect(view.submitted()).not.toContain('destroyed')
  })
})

test('a texture that nobody shares keeps three’s own upload', async () => {
  const source = new Texture(image() as never)
  source.needsUpdate = true
  const { renderer, gpuTexture, uploads, live } = await viewer([])
  const clone = source.clone()
  renderer.initTexture(source)
  renderer.initTexture(clone)
  expect(gpuTexture(source)).not.toBe(gpuTexture(clone))
  expect(uploads()).toEqual(uploadsOf(2))
  source.dispose()
  expect(live.size).toBe(1)
})

const settledFloors = (floors: MeshStandardNodeMaterial[]) =>
  createSettledArms(
    () => {
      const scene = new Scene()
      const camera = new PerspectiveCamera(60, 1, 0.1, 100)
      camera.position.z = 10
      camera.updateMatrixWorld()
      const geometry = new BoxGeometry()
      for (const [i, material] of floors.entries()) {
        const mesh = new Mesh(geometry, material)
        mesh.position.x = i * 2 - 1
        scene.add(bake(mesh))
      }
      return { scene, camera, target: new RenderTarget(16, 16), lighting: 0 }
    },
    (renderer) => recordMipmaps(renderer.backend.device),
  )
const REPLAYED = { replayed: 2, reasons: {} }

test('retained draws replay, and a new placement of their image does not wake them', async () => {
  const floors = [2, 3].map((n) => placed('floor', { repeat: [n, n] }))
  landAll()
  const arms = await settledFloors(floors)
  expect(drawBoth(arms)).toEqual(REPLAYED)
  const { source } = floors[0]!.map!
  const { version } = source
  placed('floor', { repeat: [9, 9] })
  expect(source.version).toBe(version)
  for (let i = 0; i < 3; i++) expect(drawBoth(arms)).toEqual(REPLAYED)
})

test('a preset copied to a material of its own does not wake the retained draws either', async () => {
  const at = (n: number) => presetOf({ albedoMap: url('oak') }, { repeatX: n, repeatY: n })
  const floors = [2, 3].map((n) => createMaterialFromPreset(at(n)) as MeshStandardNodeMaterial)
  await settle()
  const arms = await settledFloors(floors)
  expect(drawBoth(arms)).toEqual(REPLAYED)
  const own = createMaterial().clone() as MeshStandardNodeMaterial
  own.userData = {}
  applyMaterialPresetToMaterials(own, at(2))
  expect(own.map).not.toBe(floors[0]!.map)
  expect(own.map!.source).toBe(floors[0]!.map!.source)
  for (let i = 0; i < 3; i++) expect(drawBoth(arms)).toEqual(REPLAYED)
})

test('a new sampler reaches the retained draws, which then replay again', async () => {
  const floors = [2, 3].map((n) => placed('floor', { repeat: [n, n] }))
  landAll()
  const arms = await settledFloors(floors)
  expect(drawBoth(arms)).toEqual(REPLAYED)
  configureMaterialAnisotropy(floors[0]!.map!.anisotropy * 2)
  // `drawBoth` compares what each arm submits with three's own renderer.
  expect(drawBoth(arms).replayed).toBe(0)
  for (let i = 0; i < 3; i++) drawBoth(arms)
  expect(drawBoth(arms)).toEqual(REPLAYED)
})
