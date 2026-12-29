import { afterEach, describe, expect, test } from 'bun:test'
import { Matrix4, type Mesh, MeshStandardMaterial, Raycaster, Vector3 } from 'three'
import { onlyCullingHooks } from '../lib/layer-pass'
import { hasWideUvSpan } from '../lib/materials/anti-tiling'
import { markCatalogueFinish } from '../lib/materials/unpatterned-finish'
import { compiledWorld } from './__tests__/compiled-world'
import { closeWorlds } from './__tests__/transversal-world'
import type { PartitionedSnapshot } from './static-render-slices'

afterEach(closeWorlds)

type World = ReturnType<typeof compiledWorld>

const WALL = 'wall_1_0'
const rounds = ({ baked }: World) => baked.getStats().steadyRefusals['refresh-copies'] ?? 0
const snapshotOf = ({ baked }: World) =>
  (baked as unknown as { snapshot: PartitionedSnapshot }).snapshot
const namesOf = (meshes: readonly Mesh[]) =>
  meshes.map(({ material }) => [material].flat().map(({ name }) => name))
const nodesOf = (pages: readonly Mesh[]) => new Set(pages.flatMap((page) => page.userData.nodeIds))
const storeysOf = (pages: readonly Mesh[]) =>
  new Set([...nodesOf(pages)].map((id) => (id as string).split('_')[1]))

/** A world whose first bake and first round are behind it. */
function settled(storeys?: number, doors?: number) {
  const t = compiledWorld(storeys, doors)
  expect(namesOf(t.settle().opaque)).toEqual([])
  return t
}

describe('batched pages at rest', () => {
  test('only the panes are still drawn from a page', () => {
    const t = compiledWorld()
    const first = t.frame()
    expect(new Set(first.pages.map(({ material }) => material))).toEqual(new Set([t.look.pane]))
    expect(first.copies.length).toBeGreaterThan(0)
    expect(namesOf(t.settle().opaque)).toEqual([])
    expect(rounds(t)).toBe(0)
  })

  test('a page that is copied costs no new round, and no new bake', () => {
    const t = settled()
    const { copies } = t.frame()
    expect(t.frames(200).copies.map(({ id }) => id)).toEqual(copies.map(({ id }) => id))
    expect(rounds(t)).toBe(0)
    expect(t.baked.getStats().bakes).toBe(1)
  })
})

test('the hooks of a bake only filter draws, unless they call one of the application', () => {
  const t = compiledWorld(1, 1)
  t.frame()
  const filters = () => t.baked.render(t.scene, () => onlyCullingHooks(t.scene), true)
  expect(filters()).toBe(true)
  t.scene.onBeforeRender = () => {}
  expect(filters()).toBe(false)
  Reflect.deleteProperty(t.scene, 'onBeforeRender')
  expect(onlyCullingHooks(t.scene)).toBe(true)
})

describe('what a copy takes over from its page', () => {
  test('a pane never goes into a copy, not even one without any transparency', () => {
    const t = compiledWorld()
    const solid = new MeshStandardMaterial({ name: 'solid' })
    const doors = t.ids.flatMap((_, storey) => t.door(storey, 0))
    t.publish(doors.map((p) => (p.part.partId === 'pane' ? { ...p, material: solid } : p)))
    const { opaque } = t.settle()
    expect(new Set(opaque.map(({ material }) => material))).toEqual(new Set([solid]))
  })

  test('a finish is copied, and its copy still biases its depth for each camera', () => {
    const t = compiledWorld()
    const { copies, opaque } = t.settle()
    expect(namesOf(opaque)).toEqual([])
    const finishes = copies.filter(({ material }) => [material].flat().includes(t.look.core))
    expect(finishes.length).toBeGreaterThan(0)
    for (const mesh of finishes) {
      t.look.core.polygonOffsetUnits = 0
      const args = [{}, t.scene, t.camera, mesh.geometry, t.look.core, null] as unknown
      mesh.onBeforeRender(...(args as Parameters<Mesh['onBeforeRender']>))
      expect(t.look.core.polygonOffsetUnits).toBeLessThan(0)
    }
  })

  test('a texture that only repeats across a whole page is sampled as the page samples it', () => {
    const t = compiledWorld()
    const { face } = t.look
    // Until its maps are there, any finish could still sample them stochastically.
    face.userData.pendingTextures = 1
    markCatalogueFinish(face, { id: 'concrete-plaster', picture: 'plaster.ktx2' })
    if (face.map) face.map.userData.pascalTextureCacheKey = 'plaster.ktx2'
    const walls = t.ids.flatMap((_, storey) => [0, 1, 2].map((slot) => t.wall(storey, slot)[0]!))
    t.publish(
      walls.map((wall, i) => ({
        ...wall,
        geometryHash: `offset:${i}`,
        part: { ...wall.part, uvs: wall.part.uvs!.map((uv, at) => uv / 10 + (at % 2) * i) },
      })),
    )
    const { copies, opaque } = t.settle()
    expect(namesOf(opaque)).toEqual([])
    const wide = ({ geometry }: Mesh) => hasWideUvSpan(geometry, face)
    const pages = [...t.compiler.pages.values()].filter(({ mesh }) => mesh.material === face)
    expect(pages.length).toBeGreaterThan(0)
    expect(pages.every(({ mesh }) => wide(mesh))).toBe(true)
    const faces = copies.filter(({ material }) => [material].flat().includes(face))
    expect(faces.length).toBeGreaterThan(0)
    expect(faces.every(wide)).toBe(true)
  })

  test('a part held at a mirrored pose is copied with the winding it is drawn with', () => {
    const t = compiledWorld()
    const mirrored = t.ids.map(
      (_, storey) => [`wall_${storey}_0`, t.place(storey, 0, true)] as const,
    )
    for (const [id, pose] of mirrored) {
      for (const key of t.compiler.identity.nodes.get(id)!) t.compiler.preview(key, pose)
    }
    const { drawn, opaque } = t.settle()
    expect(namesOf(opaque)).toEqual([])
    expect(
      drawn.filter(({ userData }) => userData.compilerPage && !('pageId' in userData)),
    ).toEqual([])
  })
})

describe('every part is drawn once on every frame', () => {
  /** Runs `act`, then draws until the pages have settled again. */
  const through = (t: World, act: () => void) => {
    act()
    const first = t.frame()
    const last = t.settle()
    expect(namesOf(last.opaque)).toEqual([])
    return first
  }

  test('through an edit and its undo, which leave the other storeys alone', () => {
    const t = settled()
    const before = t.baked.getStats()
    for (const length of [6, 4]) {
      const first = through(t, () => t.publish(t.wall(1, 0, length)))
      expect(nodesOf(first.opaque)).toContain(WALL)
      expect(storeysOf(first.opaque)).toEqual(new Set(['1']))
      expect(first.copies.length).toBeGreaterThan(0)
    }
    const after = t.baked.getStats()
    expect([after.bakes, after.levelRebakes]).toEqual([before.bakes, before.levelRebakes])
    expect(rounds(t)).toBe(2)
  })

  test('through a drag, which keeps its own page native and starts no round', () => {
    const t = settled()
    const keys = [...t.compiler.identity.nodes.get(WALL)!]
    const drag = (step: number) => {
      const pose = t.place(1, 0, false)
      pose.elements[12]! += step * 0.01
      return pose
    }
    for (let step = 1; step <= 200; step++) {
      for (const key of keys) t.compiler.preview(key, drag(step))
      const { opaque } = t.frame()
      expect(nodesOf(opaque)).toContain(WALL)
      expect(storeysOf(opaque)).toEqual(new Set(['1']))
    }
    expect(rounds(t)).toBe(0)
    for (let step = 1; step <= 100; step++) {
      t.publish(t.wall(1, 0, 4 + step * 0.05))
      for (const key of t.compiler.identity.nodes.get(WALL)!) t.compiler.preview(key, null)
      expect(storeysOf(t.frame().opaque)).toEqual(new Set(['1']))
    }
    expect(rounds(t)).toBe(0)
    expect(namesOf(t.settle().opaque)).toEqual([])
    expect(rounds(t)).toBe(1)
  })

  test('through a cutaway, in and out, one wall after another', () => {
    const t = settled()
    const walls = ['wall_0_0', 'wall_0_1', 'wall_0_2', 'wall_2_1']
    const cut = (id: string, film: MeshStandardMaterial | null) => {
      for (const key of [...t.compiler.identity.nodes.get(id)!]) {
        t.compiler.setDisplayMaterial(key, film)
        if (film) t.worn.set(key, film)
        else t.worn.delete(key)
      }
    }
    for (const film of [t.look.film, null]) {
      for (const id of walls) {
        cut(id, film)
        t.frames(3)
      }
      const { pages } = t.settle()
      const filmed = pages.filter(({ material }) => material === t.look.film)
      expect(filmed.length > 0).toBe(film !== null)
      expect(pages.filter(({ material }) => material !== t.look.pane)).toHaveLength(filmed.length)
    }
  })

  test('with a storey hidden and shown, before the first bake and after it', () => {
    const t = compiledWorld()
    t.showStorey(3, false)
    expect(namesOf(t.settle().opaque)).toEqual([])
    const first = through(t, () => t.showStorey(3, true))
    expect(storeysOf(first.opaque)).toEqual(new Set(['3']))
    for (const visible of [false, true]) {
      t.showStorey(1, visible)
      expect(namesOf(t.frames(30).opaque)).toEqual([])
    }
  })

  test('with a storey that only casts its shadow, and in the shadow map of the others', () => {
    const t = settled()
    const { casters } = t.frame({ shadows: true })
    expect(casters.filter(({ userData }) => userData.compilerPage)).toEqual([])
    expect(casters.length).toBeGreaterThan(0)
    for (const on of [true, false]) {
      t.castOnly(2, on)
      const { opaque, casters } = t.frame({ shadows: true })
      expect(namesOf(opaque)).toEqual([])
      expect(casters.some(({ userData }) => userData.compilerPage)).toBe(on)
      expect(namesOf(t.settle().opaque)).toEqual([])
      t.frame({ shadows: true })
    }
  })

  test('when parts leave a page, and when they come back', () => {
    const t = settled()
    const gone = [...t.wall(2, 1), ...t.door(2, 1)]
    through(t, () =>
      t.publish(
        [],
        gone.map(({ key }) => key),
      ),
    )
    through(t, () => t.publish(gone))
    for (const visible of [false, true]) {
      if (visible) t.hidden.delete(WALL)
      else t.hidden.add(WALL)
      through(t, () => t.compiler.setVisibility('node', WALL, { visible }))
    }
  })

  test('when a part changes its material, for good or for a moment', () => {
    const t = settled()
    const paint = new MeshStandardMaterial({ name: 'paint' })
    const [face, base] = t.wall(1, 0)
    through(t, () => {
      t.compiler.setOverride(WALL, paint)
      for (const { key } of [face!, base!]) t.worn.set(key, paint)
    })
    through(t, () => {
      t.compiler.setOverride(WALL, null)
      t.worn.clear()
    })
    through(t, () => {
      t.publish([{ ...face!, material: paint }, base!])
    })
  })

  test('while a leaf swings, which no round copies before it has come to rest', () => {
    const t = settled()
    const leaf = [...t.compiler.identity.slots.values()].filter(
      ({ primitive }) => primitive.nodeId === 'door_1_1' && primitive.part.parentId,
    )
    const swing = (angle: number | null) =>
      t.compiler.previewGroup(
        'door_1_1',
        'leaf',
        angle === null ? null : new Matrix4().makeRotationY(angle),
      )
    for (let step = 1; step <= 90; step++) {
      swing(step / 60)
      const { drawn } = t.frame()
      const own = drawn.filter(({ userData }) => userData.compilerPage && !('pageId' in userData))
      expect(own).toHaveLength(leaf.length)
    }
    // The other leaves hold still, and are copied while this one goes on.
    for (let step = 90; step <= 200; step++) {
      swing(step / 60)
      t.frame()
    }
    expect(namesOf(t.frame().opaque)).toEqual([])
    swing(null)
    expect(namesOf(t.settle().opaque)).toEqual([])
  })

  test('when a storey moves without a publication, even if a pick has posed it first', () => {
    const t = settled()
    for (const lift of [0.5, 0]) {
      t.levels[2]!.position.y += lift === 0 ? -0.5 : 0.5
      const storey = t.compiler.storeys.get(t.ids[2]!)!
      storey.matrixAutoUpdate = false
      storey.matrix.makeTranslation(0, lift, 0)
      storey.matrixWorldNeedsUpdate = true
      t.compiler.pick(new Raycaster(new Vector3(0, 0, 50), new Vector3(0, 0, -1)))
      through(t, () => {})
    }
  })

  test('while a storey is edited live, and once it is not', () => {
    const t = settled()
    t.guard.liveLevelIds = new Set([t.ids[1]!])
    expect(storeysOf(t.frames(5).opaque)).toEqual(new Set(['1']))
    t.guard.liveLevelIds = new Set()
    expect(namesOf(t.settle().opaque)).toEqual([])
  })

  test('when the compiler lets go of everything in the middle of a round', () => {
    const t = settled()
    t.publish(t.wall(1, 0, 6))
    for (let i = 0; i < 200 && !snapshotOf(t).nextCopies; i++) t.frame()
    expect(snapshotOf(t).nextCopies).toBeDefined()
    t.compiler.clear()
    expect(t.expected().size).toBe(0)
    expect(namesOf(t.frames(30).drawn)).toEqual([])
  })

  test('under a section, which cuts all that is compiled and none of its copies', () => {
    const t = settled()
    for (const plane of [4, null]) {
      t.cutAt(plane)
      t.frame()
      const { drawn, cut, copies } = t.settle()
      const compiled = drawn.filter(({ userData }) => userData.compilerPage)
      expect(compiled.some(({ material }) => material !== t.look.pane)).toBe(plane !== null)
      if (plane === null) continue
      expect(copies).toEqual([])
      expect(cut).toEqual(expect.arrayContaining(compiled))
    }
  })

  test.each([1, 2, 3, 4, 5, 6])('through whatever happens, in any order (seed %i)', (seed) => {
    const t = compiledWorld(3, 2)
    let state = seed
    const below = (end: number) => {
      state = (state + 0x6d2b79f5) | 0
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)
      return ((mixed ^ (mixed >>> 14)) >>> 0) % end
    }
    const keysOf = (id: string) => [...(t.compiler.identity.nodes.get(id) ?? [])]
    const paint = new MeshStandardMaterial({ name: 'paint' })
    let plane: number | null = null
    const acts: ((storey: number, slot: number, id: string) => void)[] = [
      (storey, slot) => t.publish(t.wall(storey, slot, 4 + below(3))),
      (storey, slot) => t.publish([...t.wall(storey, slot), ...t.door(storey, slot)]),
      (_storey, _slot, id) => {
        if (!t.worn.has(`${id}/face`) && !t.hidden.has(id)) t.publish([], keysOf(id))
      },
      (storey, slot, id) => {
        const pose = below(2) ? t.place(storey, slot, slot === 1).setPosition(below(9), 0, 7) : null
        for (const key of keysOf(id)) t.compiler.preview(key, pose)
      },
      (storey, slot) => {
        const turn = below(2) ? new Matrix4().makeRotationY(below(9) / 6) : null
        t.compiler.previewGroup(`door_${storey}_${slot}`, 'leaf', turn)
      },
      (_storey, _slot, id) => {
        const film = below(2) ? t.look.film : null
        for (const key of keysOf(id)) {
          t.compiler.setDisplayMaterial(key, film)
          if (film) t.worn.set(key, film)
          else t.worn.delete(key)
        }
      },
      (_storey, _slot, id) => {
        const visible = t.hidden.delete(id)
        if (!visible) t.hidden.add(id)
        t.compiler.setVisibility('node', id, { visible })
      },
      (storey) => t.showStorey(storey, !t.levels[storey]!.visible),
      (storey) => t.castOnly(storey, !t.guard.shadowOnlyLevels!.has(t.levels[storey]!)),
      () => {
        plane = plane === null ? 4 : null
        t.cutAt(plane)
      },
      (storey) => {
        t.guard.liveLevelIds = below(2) ? new Set([t.ids[storey]!]) : new Set()
      },
      (storey, slot) => {
        const face = t.wall(storey, slot)[0]!
        t.publish([{ ...face, material: below(2) ? paint : t.look.face }])
      },
    ]
    for (let step = 0; step < 100; step++) {
      const [storey, slot] = [below(3), below(2)]
      acts[below(acts.length)]!(storey, slot, `wall_${storey}_${slot}`)
      t.frames(1 + below(3) * below(8), {
        ms: [8, 40, 300][below(3)],
        shadows: below(4) === 0,
        moving: below(4) === 0,
        walkActive: below(4) > 0,
        bypass: below(8) === 0,
      })
    }
    expect(rounds(t)).toBeGreaterThan(1)
  })
})
