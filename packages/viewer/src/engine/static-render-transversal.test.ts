import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  Group,
  InstancedMesh,
  Line,
  type Material,
  Mesh,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
} from 'three'
import { SCENE_LAYER } from '../lib/layers'
import {
  box,
  boxesIn,
  closeWorlds,
  MB,
  mergedOf,
  nativeOf,
  transversal,
  versionsOf,
  world,
} from './__tests__/transversal-world'

afterEach(closeWorlds)

describe('opaque parts of transversals', () => {
  test('parts sharing a material draw together across roots, one draw per draw state', () => {
    const steel = new MeshStandardMaterial()
    const stone = steel.clone()
    const roots = [0, 10, 20].map((x) => {
      const { root } = transversal(box(steel, 0), box(steel, 2), box(stone, 4))
      root.position.x = x
      return root
    })
    const t = world(roots)
    const drawn = t.frame()
    expect(nativeOf(drawn)).toEqual([])
    expect(mergedOf(drawn).map(({ material }) => (material as Material[])[0])).toEqual([
      steel,
      stone,
    ])
    expect(boxesIn(drawn)).toBe(9)
    const { boundingBox } = mergedOf(drawn)[0]!.geometry
    expect([boundingBox!.min.x, boundingBox!.max.x]).toEqual([-0.5, 22.5])

    const unlit = box(steel)
    unlit.castShadow = false
    const late = box(steel)
    late.renderOrder = 2
    const split = world([
      transversal(box(steel), box(steel), unlit, unlit.clone(), late, late.clone()).root,
    ]).frame()
    expect(mergedOf(split).map((mesh) => [mesh.castShadow, mesh.renderOrder])).toEqual([
      [true, 0],
      [false, 0],
      [true, 2],
    ])
  })

  test('parts that blend, refract, displace, move or stand alone keep their native draw', () => {
    const steel = new MeshStandardMaterial()
    const variants: Material[] = [
      new MeshStandardMaterial({ transparent: true }),
      new MeshStandardMaterial({ opacity: 0.5 }),
      new MeshPhysicalMaterial({ transmission: 0.8 }),
      Object.assign(new MeshStandardMaterial(), { positionNode: {} }),
    ]
    for (const material of variants) {
      const panes = [box(material), box(material)]
      const drawn = world([transversal(box(steel), box(steel), ...panes).root]).frame()
      expect(nativeOf(drawn)).toEqual(panes)
      expect(boxesIn(drawn)).toBe(2)
    }

    const cab = new Group().add(box(steel), box(steel))
    cab.name = 'elevator-cab'
    const flagged = new Group().add(box(steel))
    flagged.userData.dynamicPart = true
    const ordered = new Group().add(box(steel))
    ordered.renderOrder = 3
    const lone = box(steel.clone())
    const line = new Line(new PlaneGeometry(1, 1))
    const { root } = transversal(box(steel), box(steel), cab, flagged, ordered, lone, line)
    const drawn = world([root]).frame()
    expect(boxesIn(drawn)).toBe(2)
    expect(nativeOf(drawn)).toEqual([
      ...cab.children,
      ...flagged.children,
      ...ordered.children,
      lone,
      line,
    ])
  })

  test('a cut transversal draws natively and its copy is not submitted', () => {
    const steel = new MeshStandardMaterial()
    const glass = new MeshStandardMaterial({ transparent: true })
    const cut = transversal(box(steel), box(steel), box(glass))
    const whole = transversal(box(steel), box(steel))
    const t = world([cut.root, whole.root])
    const [merged] = mergedOf(t.frame())
    const uploaded = versionsOf(merged!)

    cut.clip.enabled = true
    const half = t.frame()
    expect(nativeOf(half)).toEqual(cut.clip.children)
    expect(boxesIn(half)).toBe(2)
    whole.clip.enabled = true
    const none = t.frame()
    expect(mergedOf(none)).toEqual([])
    expect(nativeOf(none)).toEqual([...cut.clip.children, ...whole.clip.children])
    // The planes apply through the group, so the root must be submitted and not its parts.
    t.baked.render(t.scene, () => expect(t.scene.children).toContain(cut.root), true)

    cut.clip.enabled = false
    whole.clip.enabled = false
    const restored = t.frame()
    expect(mergedOf(restored)).toEqual([merged!])
    expect(boxesIn(restored)).toBe(4)
    expect(versionsOf(merged!)).toEqual(uploaded)
    expect(t.baked.getStats()).toMatchObject({ bakes: 1, levelRebakes: 0 })
  })

  test('a storey display that slices, restores or recreates parts shows the same frame', () => {
    const steel = new MeshStandardMaterial()
    const [sail, mast] = [box(steel), box(steel, 3)]
    const nested = new Group().add(sail)
    const { root, clip } = transversal(nested, mast)
    const t = world([root])
    expect(boxesIn(t.frame())).toBe(2)

    const slice = box(steel)
    sail.layers.mask = 0
    sail.add(slice)
    expect(nativeOf(t.frame())).toEqual([slice])
    expect(boxesIn(t.frame())).toBe(1)
    sail.remove(slice)
    sail.layers.set(SCENE_LAYER)
    expect(nativeOf(t.frame())).toEqual([])
    expect(boxesIn(t.frame())).toBe(2)

    const added = box(steel, 6)
    nested.add(added)
    expect(nativeOf(t.frame())).toEqual([added])
    nested.position.y = 1
    expect(nativeOf(t.frame())).toEqual([sail, added])
    expect(boxesIn(t.frame())).toBe(1)
    clip.remove(mast)
    const drawn = t.frame()
    expect(mergedOf(drawn)).toEqual([])
    expect(nativeOf(drawn)).toEqual([sail, added])
    root.visible = false
    expect(t.frame()).toEqual([])
    expect(t.baked.getStats().bakes).toBe(1)
  })

  test('a hidden source with every slice merged is not drawn, and a glass slice draws alone', () => {
    const steel = new MeshStandardMaterial()
    const source = box(steel)
    const slices = [0, 2, 4].map((x) => box(steel, x))
    source.layers.mask = 0
    source.add(...slices)
    const { root } = transversal(source)
    const t = world([root])
    const drawn = t.frame()
    expect(nativeOf(drawn)).toEqual([])
    expect(boxesIn(drawn)).toBe(3)
    t.baked.render(t.scene, () => expect(t.scene.children).not.toContain(root), true)

    slices[0]!.material = new MeshStandardMaterial({ transparent: true })
    expect(nativeOf(t.frame())).toEqual([slices[0]!])
    expect(boxesIn(t.frame())).toBe(2)
  })

  test('an instanced part its owner has emptied does not stop the others from merging', () => {
    const steel = new MeshStandardMaterial()
    const emptied = new InstancedMesh(new BoxGeometry(1, 1, 1), steel, 2)
    emptied.count = 0
    const drawn = world([transversal(box(steel), emptied, box(steel, 2)).root]).frame()
    expect(nativeOf(drawn)).toEqual([emptied])
    expect(boxesIn(drawn)).toBe(2)
  })
})

describe('bytes copied into merged meshes', () => {
  /** An item batch that costs `bytes` to copy: 32 per vertex and 2 per index. */
  const batch = (material: Material, bytes: number) => {
    const columns = Math.floor(bytes / (2 * 32 + 6 * 2)) - 1
    const mesh = new Mesh(new PlaneGeometry(1, 1, columns, 1), material)
    mesh.userData.nodeBatch = true
    return mesh
  }
  const bytesOf = (meshes: Mesh[]) =>
    meshes.reduce((sum, { geometry: { index, attributes } }) => {
      const buffers = [index!, ...Object.values(attributes)]
      return sum + buffers.reduce((n, { array }) => n + array!.byteLength, 0)
    }, 0)

  test('batches that share nothing spend nothing, and a full budget keeps the smallest', () => {
    const shared = new MeshStandardMaterial()
    const levels = Array.from({ length: 5 }, () => new Group())
    const repeated = levels.map(() => batch(shared, 1.55 * MB))
    for (const [i, level] of levels.entries()) {
      // Fifteen megabytes that no other batch can share.
      for (let n = 0; n < 4; n++) level.add(batch(new MeshStandardMaterial(), 0.75 * MB))
      level.add(repeated[i]!)
    }
    const drawn = world([], levels).frame()
    expect(nativeOf(drawn)).toHaveLength(20)
    expect(nativeOf(drawn).some((mesh) => repeated.includes(mesh as Mesh))).toBe(false)
    expect(bytesOf(mergedOf(drawn))).toBeGreaterThan(4 * MB)

    const heavy = new MeshStandardMaterial()
    for (const level of levels) level.add(batch(heavy, 1.56 * MB))
    const capped = mergedOf(world([], levels).frame())
    expect(new Set(capped.flatMap(({ material }) => material))).toEqual(new Set([shared]))
    expect(bytesOf(capped)).toBeLessThanOrEqual(10 * MB)
  })

  test('storey and transversal copies share one cap', () => {
    const material = new MeshStandardMaterial()
    const parts = Array.from({ length: 20 }, () => {
      const mesh = batch(material, MB)
      mesh.userData = {}
      return mesh
    })
    const levels = Array.from({ length: 12 }, () => new Group().add(batch(material, MB)))
    const drawn = world([transversal(...parts).root], levels).frame()
    const bytes = bytesOf(mergedOf(drawn))
    expect(bytes).toBeGreaterThan(16 * MB)
    expect(bytes).toBeLessThanOrEqual(18 * MB)
    // Whatever was not copied still draws.
    expect(mergedOf(drawn).flatMap(({ geometry }) => geometry.groups)).not.toHaveLength(0)
    expect(nativeOf(drawn).length).toBeGreaterThanOrEqual(32 - 18)
  })
})
