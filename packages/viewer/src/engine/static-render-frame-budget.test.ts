import { afterEach, describe, expect, test } from 'bun:test'
import {
  type Camera,
  Group,
  type Material,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
} from 'three'
import { box, closeWorlds, STOREY_M, transversal, world } from './__tests__/transversal-world'
import {
  bakePartitionedScene,
  disposePartitionedSnapshot,
  type PartitionedSnapshot,
  rebakeLevelSlice,
  refreshCopies,
} from './static-render-slices'

const snaps: PartitionedSnapshot[] = []
afterEach(() => {
  for (const snap of snaps.splice(0)) disposePartitionedSnapshot(snap)
  closeWorlds()
})

function tower(storeys: number) {
  const levels = Array.from({ length: storeys }, () =>
    new Group().add(box(new MeshStandardMaterial())),
  )
  const t = world([], levels)
  const [sun] = t.scene.children as [Object3D & { shadow: { needsUpdate: boolean } }]
  const camera = new PerspectiveCamera()
  const light = new OrthographicCamera()
  /** Draws one frame from storey `at` and returns which storeys it drew live. */
  const draw = (at: number, moving = true) => {
    camera.position.y = at * STOREY_M
    camera.updateMatrixWorld()
    sun.shadow.needsUpdate = false
    const { baked, scene, guard } = t
    const before = baked.getStats().levelRebakes
    const ready = baked.prepare(scene, {
      presented: true,
      hasDirtyHydration: false,
      bypass: false,
      moving,
      walkActive: true,
      shadowsEnabled: true,
      guard,
    })
    expect(ready).toBe(true)
    const shadows = sun.shadow.needsUpdate
    const live: number[] = []
    baked.render(
      scene,
      () => {
        for (const each of [light, camera] as Camera[]) {
          scene.onBeforeRender(null!, scene, each, null!, null!, null!)
        }
        levels.forEach((level, i) => void (scene.children.includes(level) && live.push(i)))
      },
      true,
    )
    return { live, rebaked: baked.getStats().levelRebakes - before, shadows }
  }
  const shift = () => {
    for (const level of levels) level.position.y += 0.01
  }
  return { ...t, draw, shift, levels }
}

describe('storeys that must be baked again while the view moves', () => {
  test('are taken one per frame, nearest to the eye first, and drawn live until then', () => {
    const t = tower(6)
    t.draw(3)
    t.shift()
    const frames = Array.from({ length: 7 }, () => t.draw(3.1))
    expect(frames.map(({ rebaked }) => rebaked)).toEqual([1, 1, 1, 1, 1, 1, 0])
    expect(frames.map(({ live }) => live)).toEqual([
      [0, 1, 2, 4, 5],
      [0, 1, 2, 5],
      [0, 1, 5],
      [0, 1],
      [0],
      [],
      [],
    ])
    expect(t.baked.getStats().bakes).toBe(1)
  })

  test('refresh the shadows when the change is found and when the last one is done', () => {
    const t = tower(5)
    t.draw(0)
    t.shift()
    const shadows = Array.from({ length: 6 }, () => t.draw(0).shadows)
    expect(shadows).toEqual([true, false, false, false, true, false])
  })

  test('follow the eye, and a storey that keeps changing does not hold back the others', () => {
    const t = tower(6)
    t.draw(0)
    t.shift()
    expect(t.draw(0).live).toEqual([1, 2, 3, 4, 5])
    // The eye is the one the previous frame was drawn from.
    expect(t.draw(5).live).toEqual([2, 3, 4, 5])
    expect(t.draw(5).live).toEqual([2, 3, 4])
    for (let i = 0; i < 8; i++) {
      t.levels[5]!.position.y += 0.01
      expect(t.draw(5).rebaked).toBe(1)
    }
    expect(t.draw(5).live).toEqual([])
  })

  test('are all caught up in the first frame at rest', () => {
    const t = tower(6)
    t.draw(0)
    t.shift()
    expect(t.draw(0).rebaked).toBe(1)
    expect(t.draw(0, false)).toMatchObject({ rebaked: 5, live: [] })
  })
})

function batch(material: Material, x: number): Mesh {
  const mesh = new Mesh(new PlaneGeometry(1, 1, 4, 1), material)
  mesh.position.x = x
  mesh.userData.nodeBatch = true
  return mesh
}

function copies(storeys = 4) {
  const [a, b] = [new MeshStandardMaterial(), new MeshStandardMaterial()]
  const levels = Array.from({ length: storeys }, (_, i) => new Group().add(batch(a, i)))
  const { scene } = world([transversal(box(a), box(a, 3)).root], levels)
  const snap = bakePartitionedScene(scene)
  snaps.push(snap)
  for (const [i, level] of levels.entries()) level.add(batch(b, i), batch(a, 10 + i))
  scene.updateMatrixWorld(true)
  return { scene, snap, levels }
}

const claimed = ({ dynamicSources }: PartitionedSnapshot) =>
  new Set(dynamicSources.map(({ mesh }) => mesh))

describe('a round of copies with no time to spare', () => {
  test('is planned over many frames, swapped in once, and chooses what a new bake would', () => {
    const { scene, snap } = copies()
    const before = [...snap.crossStorey]
    let planning = 0
    let frames = 0
    while (!refreshCopies(snap, 0)) {
      expect(snap.crossStorey).toEqual(before)
      if (!snap.nextCopies!.plan) planning++
      expect(++frames).toBeLessThan(200)
    }
    // One frame per source at least: 12 batches and the parts of the transversal.
    expect(planning).toBeGreaterThan(12)
    expect(snap.nextCopies).toBeNull()
    const anew = bakePartitionedScene(scene)
    snaps.push(anew)
    expect(claimed(snap).size).toBe(12)
    expect(claimed(snap)).toEqual(claimed(anew))
  })

  test('takes one frame to plan when the budget allows it', () => {
    const { snap } = copies()
    expect(refreshCopies(snap, Infinity)).toBe(false)
    expect(snap.nextCopies!.plan).not.toBeNull()
    expect(refreshCopies(snap, Infinity)).toBe(true)
  })

  test('is given up when a storey is baked again halfway, and starts over', () => {
    const { scene, snap } = copies()
    for (let i = 0; i < 5; i++) expect(refreshCopies(snap, 0)).toBe(false)
    expect(snap.nextCopies!.plan).toBeNull()
    expect(rebakeLevelSlice(snap, scene, 'L1')).toBe(true)
    expect(snap.nextCopies).toBeNull()
    while (!refreshCopies(snap, 0)) {}
    expect(claimed(snap).size).toBe(12)
  })
})
