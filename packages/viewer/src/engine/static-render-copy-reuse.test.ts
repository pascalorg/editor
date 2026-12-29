import { afterEach, describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  Group,
  InstancedMesh,
  type Material,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  PlaneGeometry,
  Vector3,
} from 'three'
import { box, closeWorlds, MB, transversal, versionsOf, world } from './__tests__/transversal-world'
import {
  bakePartitionedScene,
  disposePartitionedSnapshot,
  type PartitionedSnapshot,
  refreshCopies,
} from './static-render-slices'

const snaps: PartitionedSnapshot[] = []
afterEach(() => {
  for (const snap of snaps.splice(0)) disposePartitionedSnapshot(snap)
  closeWorlds()
})

/** An item batch of a storey. A column costs its copy 76 bytes. */
function batch(material: Material, columns = 4, x = 0): Mesh {
  const mesh = new Mesh(new PlaneGeometry(1, 1, columns, 1), material)
  mesh.position.x = x
  mesh.userData.nodeBatch = true
  return mesh
}

function bake(levels: Group[], roots: Object3D[] = []) {
  const { scene } = world(roots, levels)
  const snap = bakePartitionedScene(scene)
  snaps.push(snap)
  const disposed: Object3D[] = []
  const watch = () => {
    for (const { mesh } of snap.crossStorey) {
      if (mesh.userData.watched) continue
      mesh.userData.watched = true
      mesh.geometry.addEventListener('dispose', () => void disposed.push(mesh))
    }
  }
  watch()
  /** One whole round, as the frames at rest run it. */
  const round = () => {
    scene.updateMatrixWorld(true)
    expect(refreshCopies(snap, Infinity)).toBe(false)
    expect(refreshCopies(snap, Infinity)).toBe(true)
    watch()
  }
  return { scene, snap, disposed, round }
}

const meshesOf = (snap: PartitionedSnapshot) => snap.crossStorey.map(({ mesh }) => mesh)
const chunkOf = (snap: PartitionedSnapshot, material: Material) =>
  meshesOf(snap).filter((mesh) => (mesh.material as Material[])[0] === material)

const _point = new Vector3()
/** World corners in the precision a merged buffer keeps them. */
function cornersOf(mesh: Mesh, start: number, count: number): Float32Array {
  const { index, attributes } = mesh.geometry
  const corners = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    _point.fromBufferAttribute(attributes.position!, index!.getX(start + i))
    _point.applyMatrix4(mesh.matrixWorld).toArray(corners, i * 3)
  }
  return corners
}

/** Every claimed source is in the chunks once, with the triangles it draws itself. */
function expectExact(snap: PartitionedSnapshot): void {
  const copies = new Map<Object3D, Float32Array>()
  for (const { mesh, segments } of snap.crossStorey) {
    for (const { source, start, count } of segments) {
      expect(copies.has(source!)).toBe(false)
      copies.set(source!, cornersOf(mesh, start, count))
    }
  }
  const claimed = snap.dynamicSources.map(({ mesh }) => mesh)
  for (const { merged } of snap.root.liveObjects) {
    for (const { mesh } of merged?.values() ?? []) claimed.push(mesh)
  }
  expect(new Set(copies.keys())).toEqual(new Set(claimed))
  for (const mesh of claimed) {
    const own = cornersOf(mesh, 0, mesh.geometry.index!.count)
    expect(Buffer.compare(Buffer.from(own.buffer), Buffer.from(copies.get(mesh)!.buffer))).toBe(0)
  }
}

describe('a later round of copies', () => {
  test('takes over every chunk of an unchanged scene', () => {
    const [a, b] = [new MeshStandardMaterial(), new MeshStandardMaterial()]
    const levels = [0, 1, 2].map((i) => new Group().add(batch(a, 4, i), batch(b, 4, i)))
    const { snap, disposed, round } = bake(levels, [transversal(box(a), box(a, 3)).root])
    const before = meshesOf(snap)
    const uploaded = before.map(versionsOf)
    round()
    round()
    expect(meshesOf(snap)).toEqual(before)
    expect(before.map(versionsOf)).toEqual(uploaded)
    expect(disposed).toEqual([])
    expectExact(snap)
  })

  const edits: Record<string, (mesh: Mesh) => void> = {
    'an index': ({ geometry }) => Object.assign(geometry.index!, { needsUpdate: true }),
    vertices: ({ geometry }) => {
      geometry.attributes.position!.setZ(0, 5)
      geometry.attributes.position!.needsUpdate = true
    },
    normals: ({ geometry }) => Object.assign(geometry.attributes.normal!, { needsUpdate: true }),
    'a geometry': (mesh) => Object.assign(mesh, { geometry: new BoxGeometry() }),
    'a pose': ({ position }) => position.setY(9),
  }
  for (const [name, edit] of Object.entries(edits)) {
    test(`builds only the chunk whose source changed ${name}`, () => {
      const [a, b] = [new MeshStandardMaterial(), new MeshStandardMaterial()]
      const batches = [0, 1, 2].map((i) => batch(a, 4, i))
      const levels = batches.map((mesh, i) => new Group().add(mesh, batch(b, 4, i)))
      const { snap, disposed, round } = bake(levels)
      const [changed, same] = [chunkOf(snap, a), chunkOf(snap, b)]
      edit(batches[1]!)
      round()
      expect(chunkOf(snap, b)).toEqual(same)
      expect(chunkOf(snap, a)).toHaveLength(1)
      expect(chunkOf(snap, a)).not.toEqual(changed)
      expect(disposed).toEqual(changed)
      expectExact(snap)
    })
  }

  test('keeps the full chunks of a material that gains a source, and what a hidden one holds', () => {
    const steel = new MeshStandardMaterial()
    const levels = Array.from({ length: 6 }, () => new Group())
    for (const level of levels) level.add(batch(steel, 7000), batch(steel, 7000))
    const { snap, disposed, round } = bake(levels)
    const before = meshesOf(snap)
    expect(before.length).toBeGreaterThan(3)
    levels[0]!.add(batch(steel, 50))
    levels[4]!.children[0]!.layers.mask = 0
    round()
    expect(meshesOf(snap).slice(0, before.length)).toEqual(before)
    expect(meshesOf(snap)).toHaveLength(before.length + 1)
    expect(disposed).toEqual([])
    expectExact(snap)
  })

  test('takes over the parts of an instanced source, and builds them all when one moves', () => {
    const steel = new MeshStandardMaterial()
    const templates = Array.from({ length: 14 }, (_, i) => {
      const mesh = new InstancedMesh(new PlaneGeometry(1, 1, 380, 1), steel, 5)
      mesh.userData.linkedTemplate = true
      for (let n = 0; n < 5; n++) mesh.setMatrixAt(n, new Matrix4().makeTranslation(n, i, 0))
      return mesh
    })
    const { snap, round } = bake([], templates)
    const before = meshesOf(snap)
    const parts = () => snap.crossStorey.reduce((sum, { copied }) => sum + copied!.parts.size, 0)
    expect(before.length).toBeGreaterThan(1)
    expect(parts()).toBe(70)
    round()
    expect(meshesOf(snap)).toEqual(before)
    templates[0]!.setMatrixAt(3, new Matrix4().makeTranslation(9, 9, 9))
    templates[0]!.instanceMatrix.needsUpdate = true
    round()
    expect(parts()).toBe(70)
    const kept = meshesOf(snap).filter((mesh) => before.includes(mesh))
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.length).toBeLessThan(before.length)
  })

  test('small additions do not leave a draw behind each', () => {
    const steel = new MeshStandardMaterial()
    const levels = [0, 1, 2].map((i) => new Group().add(batch(steel, 4, i)))
    const { snap, round } = bake(levels)
    for (let i = 0; i < 40; i++) {
      levels[i % 3]!.add(batch(steel, 4, i))
      round()
      expect(meshesOf(snap).length).toBeLessThanOrEqual(1 + Math.log2(i + 4))
    }
    expectExact(snap)
  })

  test('chooses the sources a new bake would, even when the budget is spent', () => {
    const steel = new MeshStandardMaterial()
    const part = (bytes: number) => {
      const mesh = batch(steel, Math.floor(bytes / 76))
      mesh.userData = {}
      return mesh
    }
    const { root, clip } = transversal(...Array.from({ length: 9 }, () => part(MB)))
    const { scene, snap, disposed, round } = bake([], [root])
    const before = meshesOf(snap)
    const claimed = ({ root: { liveObjects } }: PartitionedSnapshot) =>
      new Set(liveObjects.flatMap(({ merged }) => [...(merged?.keys() ?? [])]))
    expect(claimed(snap).size).toBe(9)

    // Slices of a storey display: smaller than the parts, so they take the place of some.
    const slices = Array.from({ length: 5 }, () => part(MB / 2))
    clip.add(...slices)
    round()
    const now = claimed(snap)
    expect(now.size).toBeLessThan(14)
    for (const slice of slices) expect(now.has(slice)).toBe(true)
    expect(disposed.length).toBeGreaterThan(0)
    expect(meshesOf(snap).filter((mesh) => before.includes(mesh)).length).toBeGreaterThan(3)
    expectExact(snap)
    const anew = bakePartitionedScene(scene)
    snaps.push(anew)
    expect(now).toEqual(claimed(anew))
    // What fits is chosen once: another round writes nothing.
    const settled = meshesOf(snap)
    round()
    expect(meshesOf(snap)).toEqual(settled)
  })

  test('a chunk whose source was rewritten before it was built serves its own round only', () => {
    const steel = new MeshStandardMaterial()
    const batches = [0, 1, 2].map((i) => batch(steel, 4, i))
    const { scene, snap, round } = bake(batches.map((mesh) => new Group().add(mesh)))
    const { geometry } = batches[1]!
    const [first, second] = [geometry.index!, geometry.index!.clone()]
    second.array.reverse()
    batches[0]!.geometry.index!.needsUpdate = true
    scene.updateMatrixWorld(true)
    refreshCopies(snap, Infinity)
    geometry.setIndex(second)
    refreshCopies(snap, Infinity)
    geometry.setIndex(first)
    const mixed = meshesOf(snap)
    round()
    expect(meshesOf(snap)).not.toEqual(mixed)
    expectExact(snap)
  })

  test('one that is dropped halfway leaves the chunks it would have taken over', () => {
    const [a, b] = [new MeshStandardMaterial(), new MeshStandardMaterial()]
    const levels = [0, 1, 2].map((i) => new Group().add(batch(a, 4, i), batch(b, 4, i)))
    const { snap, disposed } = bake(levels)
    const before = meshesOf(snap)
    levels[0]!.add(batch(a), batch(b))
    refreshCopies(snap, Infinity)
    refreshCopies(snap, 0)
    expect(snap.nextCopies!.built).toHaveLength(1)
    disposePartitionedSnapshot(snap)
    // Once each, and not before.
    expect(disposed).toEqual(before)
  })

  test('any series of edits leaves every claimed source in the chunks exactly once', () => {
    let seed = 7
    const random = (below: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
      return (seed >> 8) % below
    }
    const materials = [0, 1, 2].map(() => new MeshStandardMaterial())
    const levels = [0, 1, 2, 3].map(() => new Group())
    const any = () => batch(materials[random(3)]!, 1 + random(1500), random(50))
    for (const level of levels) for (let i = 0; i < 6; i++) level.add(any())
    const { snap, disposed, round } = bake(levels)
    let takenOver = 0
    for (let turn = 0; turn < 30; turn++) {
      for (let i = random(4); i >= 0; i--) {
        const level = levels[random(4)]!
        const mesh = level.children[random(level.children.length)] as Mesh
        const act = random(6)
        if (act === 0 || !mesh) level.add(any())
        else if (act === 1) mesh.removeFromParent()
        else if (act === 2) mesh.position.x += 1
        else if (act === 3) mesh.geometry.index!.needsUpdate = true
        else if (act === 4) mesh.material = materials[random(3)]!
        else mesh.layers.mask ^= 1
      }
      const before = new Set(meshesOf(snap))
      round()
      takenOver += meshesOf(snap).filter((mesh) => before.has(mesh)).length
      expect(meshesOf(snap).some((mesh) => disposed.includes(mesh))).toBe(false)
      expect(new Set(disposed).size).toBe(disposed.length)
      expectExact(snap)
    }
    expect(takenOver).toBeGreaterThan(40)
  })
})
