import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  BoxGeometry,
  type BufferGeometry,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
} from 'three'
import { LayerPassIndex } from '../lib/layer-pass'
import { OVERLAY_LAYER, SCENE_LAYER, ZONE_LAYER } from '../lib/layers'
import {
  box,
  boxesIn,
  closeWorlds,
  mergedOf,
  nativeOf,
  open,
  transversal,
  world,
} from './__tests__/transversal-world'
import { POSE_ROTATION_FRAMES } from './static-render-types'

afterEach(closeWorlds)

describe('steady frames', () => {
  /** What one frame puts on screen, without the identity of any object. */
  const seen = (drawn: Object3D[]) =>
    drawn.map((object) => {
      const { geometry, name, matrixWorld } = object as Mesh
      const { count, instanceMatrix } = object as InstancedMesh
      const instances = instanceMatrix && [...instanceMatrix.array.slice(0, count * 16)]
      const groups = geometry.groups.map((group) => [group.start, group.count])
      return { name, groups, instances, world: [...matrixWorld.elements] }
    })

  const named = <T extends Object3D>(name: string, object: T): T => Object.assign(object, { name })

  /** One of everything a sync decides from. Only an observed scene may repeat a frame. */
  function site(observed: boolean) {
    const steel = new MeshStandardMaterial()
    const glass = new MeshStandardMaterial({ transparent: true })
    const shape = new BoxGeometry(1, 1, 1)
    const batches: Mesh[] = []
    const visuals: Group[] = []
    const levels = [0, 1, 2].map((i) => {
      const batch = named(`batch-${i}`, box(steel, i))
      batch.userData.nodeBatch = true
      const visual = named(`visual-${i}`, new Group())
      visual.userData.linkedVisual = true
      visual.add(named(`leaf-${i}`, new Mesh(shape, steel)), named(`pane-${i}`, box(glass)))
      batches.push(batch)
      visuals.push(visual)
      return new Group().add(batch, visual)
    })
    const source = named('source', box(steel))
    source.layers.mask = 0
    const slices = [0, 1, 2].map((i) => named(`slice-${i}`, box(steel, i * 2)))
    source.add(...slices)
    const fan = named('fan', new Group().add(named('blade', new Mesh(shape, steel))))
    fan.userData.linkedVisual = true
    fan.userData.itemHasAnimations = true
    levels[0]!.add(fan)
    const cab = named('elevator-cab', new Group().add(named('lift', box(steel))))
    const window = named('window', box(glass))
    const { root, clip } = transversal(source, cab, window)
    const template = (name: string, geometry: BufferGeometry) => {
      const mesh = named(name, new InstancedMesh(geometry, steel, 3))
      mesh.userData.linkedTemplate = true
      for (let i = 0; i < 3; i++) mesh.setMatrixAt(i, new Matrix4().makeTranslation(i, 0, 5))
      return mesh
    }
    const pooled = [template('pooled-0', shape), template('pooled-1', shape)]
    const lone = [template('lone-0', shape.clone()), template('lone-1', shape.clone())]
    // Nothing marks a shadow map as drawn here, so with shadows every frame would draw them.
    const t = world([root, ...pooled, ...lone], levels, false)
    if (observed) open.push(new LayerPassIndex(t.scene, [ZONE_LAYER, OVERLAY_LAYER]))
    const steady = () => t.baked.getStats().steadyFrames
    return {
      ...t,
      batches,
      visuals,
      slices,
      source,
      fan,
      cab,
      window,
      root,
      clip,
      pooled,
      lone,
      steady,
    }
  }
  type Site = ReturnType<typeof site>
  const SETTLE = 12

  test('an unchanged layout repeats its lists, and an unobserved scene never does', () => {
    const t = site(true)
    const other = site(false)
    for (let i = 0; i < SETTLE; i++) expect(seen(t.frame())).toEqual(seen(other.frame()))
    const before = t.steady()
    const first = t.frame()
    for (let i = 0; i < 5; i++) expect(t.frame()).toEqual(first)
    expect(t.steady() - before).toBe(6)
    expect(other.steady()).toBe(0)
    expect(nativeOf(first).map(({ name }) => name)).not.toContain('source')
    expect(t.baked.getStats()).toMatchObject({ dynamicSourcesClaimed: 8, dynamicSourcesMerged: 8 })
    for (const mesh of mergedOf(first)) expect(mesh.userData.staticBakedMesh).toBe(true)
  })

  const changes: Record<string, (t: Site) => void> = {
    'a pooled visual hides': (t) => Object.assign(t.visuals[1]!, { visible: false }),
    'a pooled leaf gets a material': (t) => {
      ;(t.visuals[0]!.children[0] as Mesh).material = new MeshStandardMaterial()
    },
    'a slice hides': (t) => Object.assign(t.slices[2]!, { visible: false }),
    'the source is shown again': (t) => {
      t.source.remove(...t.slices)
      t.source.layers.set(SCENE_LAYER)
    },
    'a cut starts': (t) => Object.assign(t.clip, { enabled: true }),
    'a pooled template drops an instance': (t) => Object.assign(t.pooled[0]!, { count: 2 }),
    'a copied template drops an instance': (t) => Object.assign(t.lone[0]!, { count: 2 }),
    'a copied template empties': (t) => Object.assign(t.lone[1]!, { count: 0 }),
    'template instances are rewritten': (t) => {
      for (const mesh of [t.pooled[1]!, t.lone[1]!]) {
        mesh.setMatrixAt(0, new Matrix4().makeTranslation(9, 9, 9))
        mesh.instanceMatrix.needsUpdate = true
      }
    },
    'a batch rewrites its index': (t) => {
      t.batches[1]!.geometry.index!.needsUpdate = true
    },
    'a batch shortens its range': (t) => t.batches[1]!.geometry.setDrawRange(0, 12),
    'a batch gets a geometry': (t) => {
      t.batches[0]!.geometry = new BoxGeometry(2, 2, 2)
    },
    'a storey hides': (t) => Object.assign(t.levels[1]!, { visible: false }),
    'a storey only casts': (t) => {
      t.guard.shadowOnlyLevels = new Set([t.levels[2]!])
    },
    'an ancestor hides': (t) => Object.assign(t.root, { visible: false }),
    'a part is added': (t) => t.clip.add(named('added', box(new MeshStandardMaterial(), 8))),
  }
  const moves: Record<string, (t: Site) => void> = {
    'a pooled visual': (t) => t.visuals[2]!.position.setX(4),
    'a pane in a pooled visual': (t) => t.visuals[2]!.children[1]!.position.setX(4),
    'a slice': (t) => t.slices[1]!.position.setY(3),
    'a pooled template': (t) => t.pooled[1]!.position.setY(3),
    'the root of the slices': (t) => t.root.position.setX(7),
  }
  for (const [name, move] of Object.entries(moves)) {
    test(`shows within one rotation that ${name} moved unannounced`, () => {
      const [t, other] = [site(true), site(false)]
      for (let i = 0; i < SETTLE; i++) {
        t.frame()
        other.frame()
      }
      for (const { frame, ...parts } of [t, other]) {
        move({ frame, ...parts })
        // What moves a template also flags it, or no version of this pass would notice.
        parts.pooled[1]!.updateMatrix()
        for (let i = 0; i < 2 * POSE_ROTATION_FRAMES; i++) frame()
      }
      expect(seen(t.frame())).toEqual(seen(other.frame()))
    })
  }

  for (const [name, change] of Object.entries(changes)) {
    test(`shows at once that ${name}`, () => {
      const [t, other] = [site(true), site(false)]
      for (let i = 0; i < SETTLE; i++) {
        t.frame()
        other.frame()
      }
      const before = seen(t.frame())
      expect(before).toEqual(seen(other.frame()))
      const steady = t.steady()
      change(t)
      change(other)
      const after = seen(t.frame())
      expect(t.steady()).toBe(steady)
      expect(after).not.toEqual(before)
      expect(after).toEqual(seen(other.frame()))
      for (let i = 0; i < 4; i++) expect(seen(t.frame())).toEqual(seen(other.frame()))
    })
  }

  test('native parts that move keep the lists, and are drawn where they are', () => {
    const t = site(true)
    const at = (name: string) =>
      seen(t.frame())
        .find((draw) => draw.name === name)!
        .world.slice(12, 15)
    for (let i = 0; i < SETTLE; i++) t.frame()
    const before = t.steady()
    for (let i = 1; i <= 5; i++) {
      t.cab.position.y = i
      t.cab.children[0]!.position.x = i
      expect(at('lift')).toEqual([i, i, 0])
    }
    // An animation nobody announced is followed on every frame once it has been noticed.
    for (let i = 1; i <= 2 * POSE_ROTATION_FRAMES; i++) {
      t.fan.children[0]!.position.y = i
      t.window.position.y = -Math.min(i, POSE_ROTATION_FRAMES)
      const blade = at('blade')
      if (i > POSE_ROTATION_FRAMES) expect(blade).toEqual([0, i, 0])
    }
    expect(at('window')).toEqual([0, -POSE_ROTATION_FRAMES, 0])
    expect(t.steady() - before).toBe(5 + 2 * POSE_ROTATION_FRAMES + 1)
  })

  test('another round of copies keeps what is hidden, and a storey baked again keeps its own', () => {
    const steel = new MeshStandardMaterial()
    const batches = [0, 1, 2].map((i) => {
      const batch = box(steel, i)
      batch.userData.nodeBatch = true
      return batch
    })
    const sources = Array.from({ length: 70 }, (_, i) => box(steel, i))
    const levels = batches.map((batch) => new Group().add(batch))
    const t = world([transversal(...sources).root], levels, false)
    open.push(new LayerPassIndex(t.scene, [ZONE_LAYER, OVERLAY_LAYER]))
    expect(nativeOf(t.frame())).toEqual([])

    batches[0]!.visible = false
    batches[1]!.layers.mask = 0
    for (const source of sources) {
      source.layers.mask = 0
      source.add(box(steel), box(steel, 0.5))
    }
    for (let i = 0; i < 20; i++) t.frame(false)
    expect(boxesIn(t.frame())).toBe(141)
    batches[0]!.visible = true
    batches[1]!.layers.set(SCENE_LAYER)
    const shown = t.frame()
    expect(nativeOf(shown)).toEqual([])
    expect(boxesIn(shown)).toBe(143)

    t.guard.liveLevelIds = new Set(['L2'])
    t.frame()
    t.guard.liveLevelIds = new Set()
    for (let i = 0; i < 4; i++) t.frame()
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 1 })
    expect(t.frame()).not.toContain(batches[2]!)
    expect(boxesIn(t.frame())).toBe(143)
  })

  test('a pool is replaced within one rotation when an owner rewrites its vertices', () => {
    const t = site(true)
    for (let i = 0; i < SETTLE; i++) t.frame()
    const leaf = t.visuals[0]!.children[0] as Mesh
    const poolOf = () =>
      t
        .frame()
        .find(
          (object) =>
            'isInstancedMesh' in object &&
            (object as Mesh).geometry === leaf.geometry &&
            object.name.startsWith('static-scene-live-pool'),
        )
    const pool = poolOf()
    expect(pool).toBeDefined()
    leaf.geometry.attributes.position!.needsUpdate = true
    for (let i = 0; i < POSE_ROTATION_FRAMES + SETTLE; i++) t.frame()
    const next = poolOf()
    expect(next).toBeDefined()
    expect(next).not.toBe(pool)
  })

  test('slices cut after the bake are copied once the view rests', () => {
    const nowSpy = spyOn(performance, 'now').mockReturnValue(0)
    try {
      const steel = new MeshStandardMaterial()
      const sources = Array.from({ length: 70 }, (_, i) => box(steel, i))
      const t = world([transversal(...sources).root], undefined, false)
      open.push(new LayerPassIndex(t.scene, [ZONE_LAYER, OVERLAY_LAYER]))
      t.frame()
      for (const source of sources) {
        source.layers.mask = 0
        source.add(box(steel), box(steel, 0.5))
      }
      expect(nativeOf(t.frame())).toHaveLength(140)
      // A moving view never waits for the copies.
      for (let i = 0; i < 40; i++) expect(nativeOf(t.frame())).toHaveLength(140)
      // The first frame at rest only plans them, so its owner can still move one before they are used.
      expect(nativeOf(t.frame(false))).toHaveLength(140)
      const moved = sources[0]!.children[0] as Mesh
      moved.position.y = 3
      const rested = t.frame(false)
      expect(nativeOf(rested)).toEqual([moved])
      expect(mergedOf(rested)).toHaveLength(1)
      expect(boxesIn(rested)).toBe(139)
      expect(t.baked.getStats()).toMatchObject({ bakes: 1, dynamicSourcesClaimed: 140 })
    } finally {
      nowSpy.mockRestore()
    }
  })
})
