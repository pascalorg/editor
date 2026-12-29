import { afterEach, describe, expect, test } from 'bun:test'
import {
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Plane,
  Vector3,
} from 'three'
import { ClippingGroup } from 'three/webgpu'
import { LayerPassIndex } from '../lib/layer-pass'
import { BATCHED_LAYER, OVERLAY_LAYER, SHADOW_ONLY_LAYER, ZONE_LAYER } from '../lib/layers'
import { hideFromScene, showInScene } from '../lib/scene-visibility'
import { box, closeWorlds, open, world } from './__tests__/transversal-world'

afterEach(closeWorlds)

/** Longer than the steady replay needs to settle, and than its pose rotation. */
const FRAMES = 24
const BOX_INDICES = 36

/** How many boxes of `material` the frame draws, natively, merged or instanced. */
function boxes(drawn: Object3D[], material: MeshStandardMaterial): number {
  let indices = 0
  for (const object of drawn) {
    const mesh = object as Mesh
    if (mesh.material !== material) continue
    const { groups, index, drawRange } = mesh.geometry
    const ranges = groups.length ? groups : [{ count: index!.count }]
    const count = ranges.reduce((sum, range) => sum + range.count, 0)
    const instances = 'isInstancedMesh' in mesh ? (mesh as InstancedMesh).count : 1
    indices += Math.min(count, drawRange.count) * instances
  }
  return indices / BOX_INDICES
}

/** What `released-registry.ts` of the nodes package does to a source, item leaf or not. */
function batching(scene: Object3D) {
  const list = new Set<Object3D>()
  scene.userData.__releasedBatchSources = list
  return {
    list,
    pack(mesh: Mesh, prune = true) {
      list.delete(mesh)
      hideFromScene(mesh, 'batched')
      if (prune) mesh.visible = false
    },
    release(mesh: Mesh) {
      mesh.visible = true
      showInScene(mesh, 'batched')
      list.add(mesh)
    },
  }
}

/** Two armchairs on a storey, beside a wall. A batch draws what `packed` names. */
function lobby() {
  const fabric = new MeshStandardMaterial()
  const gold = new MeshStandardMaterial()
  const plaster = new MeshStandardMaterial()
  const upholstery = box(fabric, 2)
  const trim = box(gold, 2)
  const chair = new Group().add(new Group().add(upholstery, trim))
  const wall = box(plaster, -4)
  const level = new Group().add(chair, wall)
  const t = world([], [level, new Group().add(box(plaster))], false)
  open.push(new LayerPassIndex(t.scene, [ZONE_LAYER, OVERLAY_LAYER]))
  const sources = batching(t.scene)
  const addBatch = (material: MeshStandardMaterial) => {
    const batch = box(material, 2)
    batch.userData.nodeBatch = true
    level.add(batch)
    return batch
  }
  return { ...t, ...sources, fabric, gold, plaster, upholstery, trim, chair, level, addBatch }
}
type Lobby = ReturnType<typeof lobby>

const counts = (t: Lobby) => {
  const drawn = t.frame()
  return { fabric: boxes(drawn, t.fabric), gold: boxes(drawn, t.gold) }
}

/** Both materials packed before the bake, then only the upholstery handed back. */
function releasedAfterBake(): Lobby {
  const t = lobby()
  t.pack(t.upholstery)
  t.pack(t.trim)
  const fabricBatch = t.addBatch(t.fabric)
  t.addBatch(t.gold)
  for (let i = 0; i < FRAMES; i++) expect(counts(t)).toEqual({ fabric: 1, gold: 1 })
  fabricBatch.visible = false
  t.release(t.upholstery)
  return t
}

describe('sources that a batch releases after the bake', () => {
  test('released upholstery is drawn once on every frame while its trim stays packed', () => {
    const t = releasedAfterBake()
    const before = t.baked.getStats()
    for (let i = 0; i < FRAMES; i++) {
      const drawn = t.frame()
      expect(drawn.filter((object) => object === t.upholstery)).toHaveLength(1)
      expect(drawn).not.toContain(t.trim)
      expect(boxes(drawn, t.fabric)).toBe(1)
      expect(boxes(drawn, t.gold)).toBe(1)
    }
    const after = t.baked.getStats()
    expect(after).toMatchObject({ bakes: before.bakes, levelRebakes: 0 })
    // The lists of the bake are still repeated around it.
    expect(after.steadyFrames - before.steadyFrames).toBeGreaterThan(FRAMES / 2)
  })

  test('a source that was only moved off the scene layer is drawn once as well', () => {
    const t = lobby()
    t.pack(t.upholstery, false)
    expect(t.upholstery.layers.isEnabled(BATCHED_LAYER)).toBe(true)
    expect(counts(t).fabric).toBe(0)
    t.release(t.upholstery)
    for (let i = 0; i < FRAMES; i++) expect(counts(t)).toEqual({ fabric: 1, gold: 1 })
  })

  test('it follows the pose of the node', () => {
    const t = releasedAfterBake()
    t.frame()
    t.chair.position.setX(5)
    t.frame()
    expect(t.upholstery.matrixWorld.elements[12]).toBe(7)
  })

  test('it stops when packed again, hidden or taken out, and returns with its storey', () => {
    const t = releasedAfterBake()
    expect(t.frame()).toContain(t.upholstery)
    for (const hidden of [t.chair, t.level]) {
      hidden.visible = false
      expect(t.frame()).not.toContain(t.upholstery)
      hidden.visible = true
      expect(t.frame().filter((object) => object === t.upholstery)).toHaveLength(1)
    }
    t.pack(t.upholstery)
    expect(t.frame()).not.toContain(t.upholstery)
    expect(t.list.size).toBe(0)
    t.release(t.upholstery)
    expect(t.frame()).toContain(t.upholstery)
    t.upholstery.removeFromParent()
    expect(t.frame()).not.toContain(t.upholstery)
    expect(t.list.size).toBe(0)
  })

  test('a source released before the bake is drawn by the bake alone', () => {
    const t = lobby()
    t.pack(t.upholstery)
    t.release(t.upholstery)
    for (let i = 0; i < FRAMES; i++) {
      const drawn = t.frame()
      expect(boxes(drawn, t.fabric)).toBe(1)
      expect(drawn).not.toContain(t.upholstery)
    }
  })

  test('a source that was held while its storey was baked again is drawn once released', () => {
    const t = lobby()
    const node = (n: number) => ({ L0: { type: 'level' }, sofa: { parentId: 'L0', n } })
    t.guard.nodesRef = node(0)
    expect(counts(t).fabric).toBe(1)
    t.pack(t.upholstery)
    t.guard.nodesRef = node(1)
    for (let i = 0; i < 4; i++) t.frame()
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 1 })
    expect(counts(t).fabric).toBe(0)
    t.release(t.upholstery)
    for (let i = 0; i < FRAMES; i++) expect(counts(t)).toEqual({ fabric: 1, gold: 1 })
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 1 })
  })

  test('a storey drawn live draws it, and nothing else does', () => {
    const t = releasedAfterBake()
    t.guard.liveLevelIds = new Set(['L0'])
    expect(t.frame().filter((object) => object === t.upholstery)).toHaveLength(1)
  })

  test('hovering it, or the chair around it, never draws it twice', () => {
    const t = releasedAfterBake()
    for (const interactiveObjects of [[t.chair], [t.upholstery], [t.chair, t.upholstery]]) {
      t.guard.interactiveObjects = interactiveObjects
      for (let i = 0; i < 4; i++) expect(counts(t)).toEqual({ fabric: 1, gold: 1 })
    }
  })

  test('a live group that holds it draws it', () => {
    const t = lobby()
    const fan = new Group().add(t.chair.children[0]!)
    fan.userData.itemHasAnimations = true
    t.level.add(fan)
    t.pack(t.upholstery)
    expect(counts(t).fabric).toBe(0)
    t.release(t.upholstery)
    t.guard.interactiveObjects = [fan]
    for (let i = 0; i < FRAMES; i++) expect(counts(t).fabric).toBe(1)
  })

  test('a pooled group that holds it draws it, though no list names the group', () => {
    const t = lobby()
    const shape = t.upholstery.geometry
    const visuals = [0, 1, 2].map(() => {
      const visual = new Group().add(new Mesh(shape, t.fabric))
      visual.userData.linkedVisual = true
      return visual
    })
    t.level.add(...visuals)
    const held = visuals[0]!.children[0] as Mesh
    t.pack(held)
    expect(counts(t).fabric).toBe(3)
    t.release(held)
    t.guard.interactiveObjects = [visuals[0]!]
    for (let i = 0; i < FRAMES; i++) expect(counts(t).fabric).toBe(4)
    expect(t.baked.getStats().livePooledSources).toBeGreaterThan(0)
    expect(t.frame()).not.toContain(held)
  })

  test('its children, which the bake has drawn, are not drawn again with it', () => {
    const t = lobby()
    const button = box(t.gold, 1)
    t.upholstery.add(button)
    t.pack(t.upholstery, false)
    expect(counts(t)).toEqual({ fabric: 0, gold: 2 })
    t.release(t.upholstery)
    for (let i = 0; i < FRAMES; i++) expect(counts(t)).toEqual({ fabric: 1, gold: 2 })
    const standIn = t.frame().find((object) => (object as Mesh).material === t.fabric)!
    expect(standIn.parent).toBe(t.upholstery)
    expect(standIn.matrixWorld.equals(t.upholstery.matrixWorld)).toBe(true)
    // Released with its parent, a child draws itself.
    t.pack(t.upholstery, false)
    t.pack(button)
    t.baked.invalidate()
    expect(counts(t)).toEqual({ fabric: 0, gold: 1 })
    t.release(t.upholstery)
    t.release(button)
    for (let i = 0; i < 4; i++) expect(counts(t)).toEqual({ fabric: 1, gold: 2 })
  })

  test('an instanced source with children keeps its instances', () => {
    const t = lobby()
    const row = new InstancedMesh(t.upholstery.geometry, t.fabric, 3)
    for (let i = 0; i < 3; i++) row.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 0))
    row.add(box(t.gold))
    t.chair.add(row)
    t.pack(row, false)
    expect(counts(t)).toEqual({ fabric: 1, gold: 2 })
    t.release(row)
    for (let i = 0; i < 4; i++) expect(counts(t)).toEqual({ fabric: 4, gold: 2 })
  })

  test('under a storey that only casts it joins the shadow pass, and no color pass', () => {
    const t = lobby()
    t.pack(t.upholstery)
    const submitted = (shadowsEnabled: boolean) => {
      t.baked.prepare(t.scene, {
        presented: true,
        hasDirtyHydration: false,
        bypass: false,
        moving: true,
        walkActive: true,
        shadowsEnabled,
        guard: t.guard,
      })
      return t.baked.render(t.scene, () => t.scene.children.includes(t.upholstery), shadowsEnabled)
    }
    expect(submitted(true)).toBe(false)
    t.guard.shadowOnlyLevels = new Set([t.level])
    t.level.traverse((object) => hideFromScene(object, 'shadow-only'))
    t.release(t.upholstery)
    expect(t.upholstery.layers.mask).toBe(1 << SHADOW_ONLY_LAYER)
    expect(submitted(false)).toBe(false)
    // A storey that comes back has the shadow maps drawn again.
    t.levels[1]!.visible = false
    expect(submitted(true)).toBe(true)
  })
})

test('a section cut clips a released source under the cut and no other', () => {
  const fabric = new MeshStandardMaterial()
  const [inside, outside, loose] = [box(fabric), box(fabric), box(fabric)]
  const level = new Group().add(new Group().add(inside, box(new MeshStandardMaterial())))
  const t = world([], [level], false)
  const cut = Object.assign(new ClippingGroup(), { name: 'scene-renderer', enabled: false })
  cut.clippingPlanes = [new Plane(new Vector3(0, -1, 0), 2)]
  const site = new Group().add(outside, box(new MeshStandardMaterial()))
  // Nothing in it is baked, so the pass submits it whole, and what it holds with it.
  const bare = new Group().add(loose)
  for (const group of [site, bare]) group.userData.kind = 'site'
  t.scene.add(cut.add(t.building), site, bare)
  const { pack, release } = batching(t.scene)
  pack(inside)
  pack(outside)
  pack(loose)
  t.frame()
  release(inside)
  release(outside)
  release(loose)
  for (const active of [false, true, false]) {
    cut.enabled = t.guard.sectionActive = active
    t.guard.interactiveObjects = [level]
    const seen = { loose: [] as Object3D[], clipped: [] as Object3D[] }
    t.baked.prepare(t.scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving: true,
      walkActive: true,
      shadowsEnabled: false,
      guard: t.guard,
    })
    t.baked.render(
      t.scene,
      () => {
        const proxy = t.scene.children.find((object) => 'isClippingGroup' in object)
        seen.loose.push(...t.scene.children)
        seen.clipped.push(...(proxy?.children ?? []))
      },
      false,
    )
    const times = (list: Object3D[], mesh: Mesh) => list.filter((object) => object === mesh).length
    expect(times(seen.clipped, inside)).toBe(Number(active))
    expect(times(seen.loose, inside)).toBe(Number(!active))
    expect(times(seen.clipped, outside)).toBe(0)
    expect(times(seen.loose, outside)).toBe(1)
    expect(seen.loose).toContain(bare)
    expect(times([...seen.loose, ...seen.clipped], loose)).toBe(0)
  }
})
