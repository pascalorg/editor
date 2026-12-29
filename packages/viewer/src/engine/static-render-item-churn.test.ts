import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  BoxGeometry,
  Group,
  type InstancedMesh,
  type Material,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
} from 'three'
import { hideFromScene, showInScene } from '../lib/scene-visibility'
import { box, closeWorlds, world } from './__tests__/transversal-world'
import { MODEL_SWAP_HOLD_MS } from './static-render-rebake-queue'
import {
  bakePartitionedScene,
  disposePartitionedSnapshot,
  rebakeLevelSlice,
} from './static-render-slices'

afterEach(closeWorlds)

const BOX_INDICES = 36

/** How many boxes of `material` the frame draws, natively, merged, ranged or instanced. */
function boxes(drawn: Object3D[], material: Material): number {
  let indices = 0
  for (const object of drawn) {
    const mesh = object as Mesh
    if (![mesh.material].flat().includes(material)) continue
    const { groups, index } = mesh.geometry
    const count = Array.isArray(mesh.material)
      ? groups.reduce((sum, group) => sum + group.count, 0)
      : index!.count
    indices += count * ('isInstancedMesh' in mesh ? (mesh as InstancedMesh).count : 1)
  }
  return indices / BOX_INDICES
}

/** Storeys of items that `released-registry.ts` of the nodes package packs and hands back. */
function furnished(storeys: number, items: number) {
  const fabric = new MeshStandardMaterial()
  const chairs = Array.from({ length: storeys }, () =>
    Array.from({ length: items }, (_, i) => {
      const chair = new Group()
      chair.userData.itemModelSettled = true
      chair.add(new Group().add(box(fabric, i * 2)))
      return chair
    }),
  )
  const levels = chairs.map((list) => new Group().add(box(new MeshStandardMaterial(), -4), ...list))
  const t = world([], levels, false)
  const released = new Set<Object3D>()
  t.scene.userData.__releasedBatchSources = released
  const meshOf = (chair: Group) => chair.children[0]!.children[0] as Mesh
  const pack = (chair: Group) => {
    const mesh = meshOf(chair)
    released.delete(mesh)
    hideFromScene(mesh, 'batched')
    mesh.visible = false
  }
  const release = (chair: Group) => {
    const mesh = meshOf(chair)
    mesh.visible = true
    showInScene(mesh, 'batched')
    released.add(mesh)
  }
  /** What React does on a switch of detail: the whole model is replaced. */
  const swap = (chair: Group) => {
    const { x } = meshOf(chair).position
    const model = chair.children[0]!
    model.clear()
    model.add(box(fabric, x))
  }
  const settle = (frames = 12) => {
    for (let i = 0; i < frames; i++) t.frame()
    return boxes(t.frame(), fabric)
  }
  const rebakes = () => t.baked.getStats().levelRebakes
  return { ...t, fabric, chairs, released, pack, release, swap, settle, rebakes }
}

describe('items that join and leave their batch without an edit', () => {
  test('a storey a batch took an item from is baked again once, whatever its items do next', () => {
    const t = furnished(3, 4)
    const all = t.chairs.flat()
    expect(t.settle()).toBe(12)
    for (const chair of all.slice(0, 11)) t.pack(chair)
    expect(t.settle()).toBe(1)
    expect(t.rebakes()).toBe(3)

    for (let round = 0; round < 4; round++) {
      for (const chair of all) t.release(chair)
      expect(boxes(t.frame(), t.fabric)).toBe(12)
      expect(t.settle()).toBe(12)
      for (const chair of all) t.pack(chair)
      expect(boxes(t.frame(), t.fabric)).toBe(0)
      expect(t.settle()).toBe(0)
    }
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 3 })
  })

  test('a source handed back when its storey is baked for another reason stays able to leave', () => {
    const t = furnished(1, 3)
    const [first, second] = t.chairs[0]!
    t.pack(first!)
    t.pack(second!)
    expect(t.settle()).toBe(1)
    t.release(first!)
    t.guard.liveLevelIds = new Set(['L0'])
    t.frame()
    t.guard.liveLevelIds = undefined
    expect(t.settle()).toBe(2)
    expect(t.rebakes()).toBe(1)
    t.pack(first!)
    expect(boxes(t.frame(), t.fabric)).toBe(1)
    expect(t.settle()).toBe(1)
    expect(t.rebakes()).toBe(1)
  })

  test('switches of detail bake a storey twice at most, and draw every model once', () => {
    let now = performance.now()
    const clock = spyOn(performance, 'now').mockImplementation(() => now)
    try {
      const t = furnished(1, 3)
      expect(t.settle()).toBe(3)
      for (let round = 0; round < 6; round++) {
        // Sooner after a bake, the old model stays under the new one while the view moves.
        now += MODEL_SWAP_HOLD_MS
        t.swap(t.chairs[0]![round % 3]!)
        expect(boxes(t.frame(), t.fabric)).toBe(3)
        expect(t.settle()).toBe(3)
      }
      expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 2 })
    } finally {
      clock.mockRestore()
    }
  })

  test('a model that mounts under a hidden item, or in a live storey, is not drawn twice', () => {
    const t = furnished(1, 2)
    const [chair] = t.chairs[0]!
    t.pack(chair!)
    expect(t.settle()).toBe(1)
    t.swap(chair!)
    expect(t.settle()).toBe(2)
    chair!.visible = false
    expect(boxes(t.frame(), t.fabric)).toBe(1)
    chair!.visible = true
    t.guard.interactiveObjects = [chair!]
    expect(boxes(t.frame(), t.fabric)).toBe(2)
    t.guard.liveLevelIds = new Set(['L0'])
    expect(boxes(t.frame(), t.fabric)).toBe(2)
  })
})

/** Storeys that share one merged wall mesh and one pool of columns. */
function shared(storeys: number) {
  const plaster = new MeshStandardMaterial()
  const [stone, trim] = [new MeshStandardMaterial(), new MeshStandardMaterial()]
  const column = new BoxGeometry(1, 1, 1, 20, 20, 20)
  const capital = new BoxGeometry(1, 1, 1, 20, 20, 20)
  const levels = Array.from({ length: storeys }, () =>
    new Group().add(
      box(plaster),
      new Mesh(column, stone),
      new Mesh(capital, [stone, stone, stone, trim, trim, trim]),
    ),
  )
  const t = world([], levels)
  const snap = bakePartitionedScene(t.scene)
  const disposed = new Set<object>()
  const watch = (object: { addEventListener(type: 'dispose', listener: () => void): void }) =>
    object.addEventListener('dispose', () => void disposed.add(object))
  for (const { mesh } of snap.crossStorey) watch(mesh.geometry as never)
  for (const { mesh } of snap.sharedPools) watch(mesh as never)
  for (const geometry of snap.poolProxyGeometries) watch(geometry as never)
  for (const geometry of [column, capital]) watch(geometry as never)
  return { ...t, snap, disposed, sources: [column, capital] as object[] }
}

describe('meshes shared by storeys that were all baked again on their own', () => {
  test('are freed with the last storey that drew from them, and not before', () => {
    const { scene, snap, disposed, sources } = shared(3)
    const merged = snap.crossStorey.map(({ mesh }) => mesh.geometry)
    const pools = snap.sharedPools.map(({ mesh }) => mesh)
    const proxies = [...snap.poolProxyGeometries]
    expect(merged.length).toBeGreaterThan(0)
    expect(pools.length).toBeGreaterThan(1)
    expect(proxies.length).toBeGreaterThan(1)

    for (const id of ['L0', 'L1']) expect(rebakeLevelSlice(snap, scene, id)).toBe(true)
    expect(disposed.size).toBe(0)
    expect(snap.sharedPools).toHaveLength(pools.length)

    expect(rebakeLevelSlice(snap, scene, 'L2')).toBe(true)
    expect(disposed).toEqual(new Set<object>([...merged, ...pools, ...proxies]))
    expect(snap.sharedPools).toEqual([])
    expect(snap.crossStorey).toEqual([])
    expect(snap.poolProxyGeometries).toEqual([])
    for (const source of sources) expect(disposed.has(source)).toBe(false)
    expect(snap.counts.outputInstancedMeshes).toBe(0)
    disposePartitionedSnapshot(snap)
  })

  test('stay when the building draws from them too', () => {
    const column = new BoxGeometry(1, 1, 1, 20, 20, 20)
    const stone = new MeshStandardMaterial()
    const levels = [0, 1].map(() => new Group().add(new Mesh(column, stone)))
    const { scene } = world([new Mesh(column, stone)], levels)
    const snap = bakePartitionedScene(scene)
    expect(snap.sharedPools).toHaveLength(1)
    for (const id of ['L0', 'L1']) rebakeLevelSlice(snap, scene, id)
    expect(snap.sharedPools).toHaveLength(1)
    disposePartitionedSnapshot(snap)
  })
})
