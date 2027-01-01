import { afterEach, describe, expect, test } from 'bun:test'
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene } from 'three'
import {
  getLayoutRevision,
  getScopedLayoutRevision,
  LayerPassIndex,
  trackLayoutScope,
  withSuppressedLayoutRevision,
} from '../lib/layer-pass'
import { OVERLAY_LAYER, SCENE_LAYER, ZONE_LAYER } from '../lib/layers'
import {
  box,
  boxesIn,
  closeWorlds,
  nativeOf,
  open,
  transversal,
  world,
} from './__tests__/transversal-world'

afterEach(closeWorlds)

const LAYERS = [ZONE_LAYER, OVERLAY_LAYER]

/** Three storeys of one batch each, seen by a view that has settled into repeating its lists. */
function settled(observed = true) {
  const steel = new MeshStandardMaterial()
  const batches = [0, 1, 2].map((i) => {
    const batch = box(steel, i)
    batch.userData.nodeBatch = true
    return batch
  })
  const levels = batches.map((batch) => new Group().add(batch))
  const t = world([transversal(box(steel, 9)).root], levels, false)
  if (observed) open.push(new LayerPassIndex(t.scene, LAYERS))
  const settle = () => {
    for (let i = 0; i < 8; i++) t.frame()
  }
  settle()
  /** The reason each of the next frames was synced for, or null for a repeated one. */
  const reasons = (frames: number) =>
    Array.from({ length: frames }, () => {
      const { steadyFrames } = t.baked.getStats()
      t.frame()
      const next = t.baked.getStats()
      return next.steadyFrames > steadyFrames ? null : next.lastSteadyRefusal
    })
  return { ...t, batches, settle, reasons }
}

describe('steady refusals', () => {
  test('names what each new sync was for, and counts it', () => {
    const t = settled()
    expect(t.reasons(2)).toEqual([null, null])
    const before = t.baked.getStats()

    t.batches[0]!.geometry.setDrawRange(0, 12)
    expect(t.reasons(3)).toEqual(['drawn', null, null])
    t.batches[1]!.visible = false
    expect(t.reasons(2)).toEqual(['visibility', null])
    t.levels[2]!.add(box(new MeshStandardMaterial()))
    expect(t.reasons(3)).toEqual(['layout-revision', 'not-built', null])
    t.levels[1]!.visible = false
    expect(t.reasons(3)).toEqual(['key-mismatch', 'not-built', null])
    t.guard.liveLevelIds = new Set(['L0'])
    expect(t.reasons(2)).toEqual(['live-level', 'live-level'])

    const { steadyRefusals } = t.baked.getStats()
    expect(steadyRefusals.drawn).toBe((before.steadyRefusals.drawn ?? 0) + 1)
    expect(steadyRefusals['live-level']).toBe(2)
    expect(before.steadyRefusals['live-level']).toBeUndefined()
  })

  test('a scene nobody observes says so on every frame', () => {
    const t = settled(false)
    expect(new Set(t.reasons(4))).toEqual(new Set(['layout-unobserved']))
  })

  test('a compiler publication costs two syncs, not three', () => {
    const t = settled()
    let compilerGeneration = 1
    const prepare = t.baked.prepare.bind(t.baked)
    t.baked.prepare = (scene, options) => prepare(scene, { ...options, compilerGeneration })
    t.settle()
    for (let i = 0; i < 3; i++) {
      compilerGeneration++
      expect(t.reasons(4)).toEqual(['compiler-sync', 'not-built', null, null])
    }
  })
})

describe('layout scope', () => {
  test('changes under a storey that is not listed keep the lists, and show with the storey', () => {
    for (const hide of ['hidden', 'shadow-only'] as const) {
      const [t, other] = [settled(), settled(false)]
      const drawn = ({ frame }: typeof t) => {
        const list = frame()
        return [nativeOf(list).length, boxesIn(list)]
      }
      const show = (shown: boolean) => {
        for (const { levels, guard } of [t, other]) {
          if (hide === 'hidden') levels[2]!.visible = shown
          else guard.shadowOnlyLevels = new Set(shown ? [] : [levels[2]!])
        }
      }
      const before = drawn(t)
      show(false)
      t.settle()
      for (const { levels, batches } of [t, other]) {
        levels[2]!.add(new Group())
        batches[2]!.castShadow = false
        batches[2]!.layers.mask = 0
      }
      expect(t.reasons(3)).toEqual([null, null, null])
      show(true)
      const after = drawn(t)
      expect(after).not.toEqual(before)
      expect(after).toEqual(drawn(other))
    }
  })

  test('changes under a listed storey, or outside them all, call for a new sync', () => {
    const t = settled()
    t.batches[0]!.layers.mask = 0
    expect(t.reasons(1)).toEqual(['layout-revision'])
    t.settle()
    t.building.add(box(new MeshStandardMaterial(), 6))
    expect(t.reasons(1)).toEqual(['layout-revision'])
    t.settle()
    t.batches[0]!.layers.set(SCENE_LAYER)
    expect(t.reasons(1)).toEqual(['layout-revision'])
  })
})

describe('scoped layout revision', () => {
  function storeys() {
    const scene = new Scene()
    const roots = [new Group(), new Group()]
    const meshes = roots.map((root) => {
      const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
      root.add(new Group().add(mesh))
      return mesh
    })
    scene.add(...roots)
    open.push(new LayerPassIndex(scene, LAYERS))
    for (const root of roots) trackLayoutScope(root)
    const read = () => roots.map((root) => getScopedLayoutRevision([root]))
    /** Whether `change` reaches each storey on its own. The shared revision must move either way. */
    const reaches = (change: () => void) => {
      const [before, shared] = [read(), getLayoutRevision()]
      change()
      expect(getLayoutRevision()).toBeGreaterThan(shared)
      return read().map((revision, i) => revision > before[i]!)
    }
    return { scene, roots, meshes, read, reaches }
  }

  test('a change counts for the storey it happened under, and for all of them outside', () => {
    const { scene, roots, meshes, reaches } = storeys()
    const [first] = meshes
    const late = new Group().add(new Mesh())
    expect(reaches(() => first!.layers.set(OVERLAY_LAYER))).toEqual([true, false])
    expect(reaches(() => Object.assign(first!, { castShadow: true }))).toEqual([true, false])
    expect(reaches(() => roots[1]!.add(late))).toEqual([false, true])
    expect(reaches(() => roots[1]!.remove(late))).toEqual([false, true])
    expect(reaches(() => roots[0]!.add(meshes[1]!))).toEqual([true, true])
    expect(reaches(() => scene.add(late))).toEqual([true, true])
    expect(reaches(() => roots[0]!.layers.set(OVERLAY_LAYER))).toEqual([true, true])
    expect(reaches(() => scene.remove(roots[0]!))).toEqual([true, true])
  })

  test('a storey nobody tracks answers with the latest revision', () => {
    const { roots, meshes } = storeys()
    meshes[0]!.layers.set(OVERLAY_LAYER)
    expect(getScopedLayoutRevision([new Group()])).toBe(getLayoutRevision())
    expect(getScopedLayoutRevision(roots)).toBe(getLayoutRevision())
  })

  test('a pass that toggles layers for itself moves no revision', () => {
    const { roots, meshes, read } = storeys()
    const before = [getLayoutRevision(), ...read()]
    withSuppressedLayoutRevision(() => {
      meshes[0]!.layers.mask = 0
      roots[1]!.add(new Mesh())
    })
    expect([getLayoutRevision(), ...read()]).toEqual(before)
  })
})
