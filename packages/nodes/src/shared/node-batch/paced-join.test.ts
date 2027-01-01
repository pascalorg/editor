import { expect, test } from 'bun:test'
import {
  type BufferAttribute,
  type BufferGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Texture,
} from 'three'
import { fakeRenderer, mappedShape, shape } from './__fixtures__/fake-renderer'
import { batchUploads } from './gpu-uploads'
import { MOVING_BYTES, PacedJoin, RESTING_BYTES } from './paced-join'
import { NodeBatchStore } from './store'
import type { BatchCandidate } from './types'

function fixture() {
  const root = new Group()
  const store = new NodeBatchStore(() => root)
  const renderer = fakeRenderer()
  const uploads = batchUploads(renderer)!
  const paced = new PacedJoin(store, () => 0)
  const candidate = (nodeId: string, geometry: BufferGeometry, ...materials: MeshBasicMaterial[]) =>
    ({
      nodeId,
      levelId: 'floor',
      entries: materials.map((material, partIndex) => ({
        nodeId,
        partIndex,
        levelId: 'floor',
        mesh: new Mesh(geometry, material),
        geometry,
        material,
        castShadow: false,
        receiveShadow: false,
        matrixInLevel: new Matrix4(),
      })),
    }) satisfies BatchCandidate
  /** One frame: what the wave published, and what it copied to the GPU. */
  const frame = (moving = false, spent = 0) => {
    const budget = {
      spentBytes: spent,
      tryStartBatch: () => true,
      chargeBytes(bytes: number) {
        this.spentBytes += bytes
      },
    }
    const result = paced.advance({ budget, uploads, moving, ready: () => true })
    return { result, bytes: renderer.take() }
  }
  const finish = () => {
    for (let i = 0; i < 200; i++) {
      const { result } = frame()
      if (result) return result
    }
    throw new Error('the wave never ended')
  }
  /** Copies whatever a draw of every visible batch would still need. */
  const draw = () => {
    for (const mesh of root.children as Mesh[])
      if (mesh.visible) uploads.upload(mesh, mesh.geometry, Number.POSITIVE_INFINITY, true)
    return renderer.take()
  }
  /** The nodes that the visible index ranges of every batch draw. */
  const drawn = () =>
    root.children.flatMap((child) => child.userData.templateNodeIds as string[]).sort()
  const triangles = () =>
    (root.children as Mesh[]).reduce((sum, { geometry }) => {
      const used = geometry.index!.array.subarray(0, geometry.drawRange.count)
      return sum + used.filter((v) => v !== 0).length / 3
    }, 0)
  const begin = (wave: BatchCandidate[], stateOf: (id: string) => string = () => '') =>
    paced.begin('floor', wave, 1, stateOf)
  return {
    root,
    store,
    renderer,
    uploads,
    paced,
    candidate,
    begin,
    frame,
    finish,
    draw,
    drawn,
    triangles,
  }
}

const materials = (count: number) => Array.from({ length: count }, () => new MeshBasicMaterial())

test('a 20 MB level joins at 2 MB a frame, and publishes with nothing left to copy', () => {
  const { root, begin, candidate, frame, draw } = fixture()
  // 30 materials, 4 nodes each: 30 buckets of about 0.7 MB.
  const wave = materials(30).flatMap((material, m) =>
    Array.from({ length: 4 }, (_, i) => candidate(`n${m}_${i}`, shape(6000, m * 4 + i), material)),
  )
  begin(wave)
  const frames: number[] = []
  let joined = 0
  while (!joined && frames.length < 100) {
    const { result, bytes } = frame()
    frames.push(bytes)
    if (result) joined = result.joined.length
    else expect(root.children).toHaveLength(0)
  }
  expect(joined).toBe(120)
  expect(root.children).toHaveLength(30)
  expect(Math.max(...frames)).toBeLessThanOrEqual(RESTING_BYTES)
  expect(frames.reduce((a, b) => a + b, 0)).toBeGreaterThan(18 * 1024 ** 2)
  expect(draw()).toBe(0)
})

test('the same level joined in one call leaves the whole copy to one draw', () => {
  const { store, candidate, draw } = fixture()
  const wave = materials(30).flatMap((material, m) =>
    Array.from({ length: 4 }, (_, i) => candidate(`n${m}_${i}`, shape(6000, m * 4 + i), material)),
  )
  expect(store.join(wave, 1)).toHaveLength(120)
  expect(draw()).toBeGreaterThan(18 * 1024 ** 2)
})

test('a moving view copies at most 1 MB a frame, and neither packs nor publishes', () => {
  const { root, begin, candidate, frame, finish } = fixture()
  const [material] = materials(1)
  begin(Array.from({ length: 4 }, (_, i) => candidate(`n${i}`, shape(40_000, i), material!)))
  // Nothing is packed yet, and a moving frame does not start.
  expect(frame(true).bytes).toBe(0)
  frame()
  const moving = Array.from({ length: 6 }, () => frame(true, 1))
  for (const { bytes, result } of moving) {
    expect(bytes).toBeLessThanOrEqual(MOVING_BYTES)
    expect(result).toBeUndefined()
  }
  expect(root.children).toHaveLength(0)
  expect(finish().joined).toHaveLength(4)
})

test('a frame that other producers filled gets nothing more', () => {
  const { begin, candidate, frame } = fixture()
  const [a, b] = materials(2)
  begin([candidate('a', shape(3000), a!), candidate('b', shape(3000), b!)])
  expect(frame(false, RESTING_BYTES).bytes).toBe(0)
  expect(frame().bytes).toBeGreaterThan(0)
})

test('a buffer above the share still goes when no frame is ever free', () => {
  const { begin, candidate, frame } = fixture()
  const [material] = materials(1)
  begin([candidate('big', shape(400_000), material!)])
  let result: ReturnType<typeof frame>['result']
  for (let i = 0; i < 60 && !result; i++) result = frame(false, 1).result
  expect(result?.joined).toHaveLength(1)
})

test('members released, hidden or forgotten while their batch is repacked are not drawn by it', () => {
  const { store, begin, candidate, frame, finish, drawn, triangles } = fixture()
  const [material] = materials(1)
  const first = ['kept', 'released', 'hidden', 'forgotten'].map((id, i) =>
    candidate(id, shape(3000, i), material!),
  )
  store.join(first, 1)
  begin(Array.from({ length: 6 }, (_, i) => candidate(`new${i}`, shape(9000, i + 9), material!)))
  expect(frame().result).toBeUndefined()
  // The old draw still answers for its members.
  expect(drawn()).toEqual(['forgotten', 'hidden', 'kept', 'released'])
  store.release('released')
  store.release('forgotten')
  store.forgetReleased('forgotten')
  store.setVisibility((id) => id !== 'hidden')
  expect(drawn()).toEqual(['kept'])
  expect(finish().joined).toHaveLength(6)
  expect(drawn()).toEqual(['kept', 'new0', 'new1', 'new2', 'new3', 'new4', 'new5'])
  expect(triangles()).toBe(1000 + 6 * 3000)
  store.setVisibility(null)
  expect(drawn()).toContain('hidden')
  // The released member kept its place, and comes back into it.
  const copied = store.stats().geometryBytesCopied
  expect(store.join([first[1]!], 1)).toHaveLength(1)
  expect(store.stats().geometryBytesCopied).toBe(copied)
  expect(triangles()).toBe(3 * 1000 + 6 * 3000)
})

test('a node that changed in flight stays out of every material bucket and is offered again', () => {
  const { paced, begin, candidate, frame, finish, drawn } = fixture()
  const [a, b] = materials(2)
  const states: Record<string, string> = {}
  begin(
    ['x', 'cancelled', 'edited'].map((id, i) => candidate(id, shape(30_000, i), a!, b!)),
    (id) => states[id] ?? '',
  )
  expect(frame().result).toBeUndefined()
  paced.cancel('cancelled')
  states.edited = 'moved'
  const { joined, candidates, returned } = finish()
  expect(joined.map(({ nodeId }) => nodeId)).toEqual(['x', 'x'])
  expect(candidates.map(({ nodeId }) => nodeId)).toEqual(['x'])
  expect(returned.sort()).toEqual(['cancelled', 'edited'])
  expect(drawn()).toEqual(['x', 'x'])
})

test('a dropped wave frees its buffers and leaves the old draw as it was', () => {
  const { store, renderer, paced, begin, candidate, frame, draw, root } = fixture()
  const [material] = materials(1)
  store.join([candidate('old', shape(3000), material!)], 1)
  draw()
  const { geometry } = root.children[0] as Mesh
  const resident = renderer.versions.size
  begin([candidate('new', shape(200_000), material!)])
  frame()
  expect(renderer.versions.size).toBeGreaterThan(resident)
  expect(paced.abort()).toEqual(['new'])
  expect(paced.active).toBe(false)
  expect(renderer.versions.size).toBe(resident)
  expect((root.children[0] as Mesh).geometry).toBe(geometry)
  expect(draw()).toBe(0)
})

test('disposing a batch in flight drops the wave without publishing it', () => {
  const { store, begin, candidate, frame, finish, root } = fixture()
  const [material] = materials(1)
  store.join([candidate('old', shape(3000), material!)], 1)
  begin([candidate('new', shape(200_000), material!)])
  frame()
  store.disposeAll()
  expect(finish()).toEqual({ candidates: [], joined: [], returned: ['new'] })
  expect(root.children).toHaveLength(0)
})

test('an append copies its vertices before the frame that shows them', () => {
  const { store, begin, candidate, frame, finish, draw, drawn, root } = fixture()
  const [material] = materials(1)
  store.join([candidate('old', shape(300), material!)], 1)
  draw()
  const { geometry } = root.children[0] as Mesh
  begin([candidate('new', shape(3000, 5), material!)])
  const { bytes, result } = frame()
  expect(bytes).toBeGreaterThanOrEqual(3000 * 24)
  expect((result ?? finish()).joined).toHaveLength(1)
  expect((root.children[0] as Mesh).geometry).toBe(geometry)
  expect(draw()).toBe(0)
  expect(drawn()).toEqual(['new', 'old'])
})

test('an append larger than the room left is copied in parts, and no draw finds a rest', () => {
  const { store, renderer, begin, candidate, frame, draw, drawn, root } = fixture()
  const [material] = materials(1)
  // The second join grows the buffers by a quarter: room enough for the third.
  for (const id of ['a', 'b']) store.join([candidate(id, shape(100_000), material!)], 1)
  draw()
  const mesh = root.children[0] as Mesh
  const { geometry } = mesh
  const { overflowRebuilds } = store.stats()
  begin([candidate('new', shape(45_000, 5), material!)])
  const share = 256 * 1024
  let frames = 0
  for (let result: unknown; !result; frames++) {
    renderer.draw(mesh)
    expect(renderer.take()).toBe(0)
    expect(drawn()).toEqual(['a', 'b'])
    const next = frame(false, RESTING_BYTES - share)
    expect(next.bytes).toBeLessThanOrEqual(share)
    result = next.result
  }
  // 45,000 vertices of 24 bytes and as many indices.
  expect(frames).toBeGreaterThanOrEqual(5)
  expect(draw()).toBe(0)
  expect(mesh.geometry).toBe(geometry)
  expect(store.stats().overflowRebuilds).toBe(overflowRebuilds)
  expect(drawn()).toEqual(['a', 'b', 'new'])
})

test('a wave dropped after it overwrote an idle place never gives that place back as it was', () => {
  const { store, begin, candidate, frame, paced, finish, root } = fixture()
  const [material] = materials(1)
  const entry = candidate('a', shape(30_000, 1), material!)
  const { mesh } = entry.entries[0]!
  const as = (geometry: BufferGeometry) => {
    mesh.geometry = geometry
    return { ...entry, entries: [{ ...entry.entries[0]!, geometry }] }
  }
  const original = entry.entries[0]!.geometry
  store.join([entry, candidate('b', shape(300), material!)], 1)
  store.release('a')
  begin([as(shape(30_000, 2))])
  frame(false, RESTING_BYTES - 1024)
  paced.abort()
  begin([as(original)])
  expect(finish().joined).toHaveLength(1)
  const packed = (root.children[0] as Mesh).geometry.getAttribute('position').array
  expect(packed.slice(3, 3 + 90_000)).toEqual(original.getAttribute('position').array)
})

test('an idle place forgotten while it is written again still ends up drawn once', () => {
  const { store, begin, candidate, frame, finish, drawn, triangles } = fixture()
  const [material] = materials(1)
  const a = candidate('a', shape(30_000, 1), material!)
  store.join([a, candidate('b', shape(300), material!)], 1)
  store.release('a')
  a.entries[0]!.geometry = shape(30_000, 2)
  begin([a])
  frame(false, RESTING_BYTES - 1024)
  store.forgetReleased('a')
  expect(finish().joined).toHaveLength(1)
  expect(drawn()).toEqual(['a', 'b'])
  expect(triangles()).toBe(10_000 + 100)
})

test('a wave in flight keeps its buckets from being compacted or pruned', () => {
  const { store, begin, candidate, frame, finish, root } = fixture()
  const [material] = materials(1)
  store.join(
    ['a', 'b', 'c'].map((id, i) => candidate(id, shape(3000, i), material!)),
    1,
  )
  begin([candidate('new', shape(200_000), material!)])
  frame()
  const { geometry } = root.children[0] as Mesh
  for (const id of ['a', 'b']) {
    store.release(id)
    store.forgetReleased(id)
  }
  expect(store.flushReleases(0)).toBe(true)
  expect((root.children[0] as Mesh).geometry).toBe(geometry)
  store.release('c')
  store.flushReleases(0)
  expect(store.pruneEmpty(1e6)).toBe(true)
  expect(root.children).toHaveLength(1)
  expect(finish().joined).toHaveLength(1)
})

test('compaction stops for the frame once its room is used', () => {
  const { store, candidate } = fixture()
  const wave = materials(5).flatMap((material, m) =>
    ['a', 'b', 'c'].map((id, i) => candidate(`${id}${m}`, shape(3000, i), material)),
  )
  store.join(wave, 1)
  for (const id of ['a', 'b'])
    for (let m = 0; m < 5; m++) {
      store.release(`${id}${m}`)
      store.forgetReleased(`${id}${m}`)
    }
  let room = 2
  const frames: number[] = []
  for (let pending = true; pending; room = 2) {
    let compacted = 0
    pending = store.flushReleases(0, true, () => {
      compacted++
      return --room
    })
    frames.push(compacted)
  }
  expect(frames).toEqual([2, 2, 1])
})

test('a remounted model takes its idle place back: nothing is packed or rebuilt', () => {
  const { store, candidate, drawn } = fixture()
  const [material] = materials(1)
  const ids = Array.from({ length: 20 }, (_, i) => `n${i}`)
  const mount = () => ids.map((id, i) => candidate(id, shape(3000, i), material!))
  store.join(mount(), 1)
  const before = store.stats()
  for (let round = 0; round < 5; round++) {
    for (const id of ids) store.release(id)
    store.flushReleases()
    expect(store.join(mount(), 1)).toHaveLength(20)
    store.flushReleases()
  }
  const after = store.stats()
  expect(after.overflowRebuilds).toBe(before.overflowRebuilds)
  expect(after.geometryBytesCopied).toBe(before.geometryBytesCopied)
  expect(drawn()).toEqual([...ids].sort())
})

test('a remounted model with another shape, or two alike, never share one place', () => {
  const { store, candidate, triangles } = fixture()
  const [material] = materials(1)
  const twin = () => {
    const pair = candidate('twin', shape(300), material!, material!)
    for (const entry of pair.entries) entry.partIndex = undefined as never
    return pair
  }
  store.join([twin(), candidate('other', shape(300, 4), material!)], 1)
  for (const id of ['twin', 'other']) store.release(id)
  const { geometryBytesCopied } = store.stats()
  expect(store.join([twin()], 1)).toHaveLength(2)
  expect(store.stats().geometryBytesCopied).toBe(geometryBytesCopied)
  expect(store.join([candidate('other', shape(300, 5), material!)], 1)).toHaveLength(1)
  expect(store.stats().geometryBytesCopied).toBeGreaterThan(geometryBytesCopied)
  expect(triangles()).toBe(300)
})

test('attributes are copied ahead only for a material that reads them', () => {
  const { uploads, renderer } = fixture()
  const copied = (material: MeshStandardMaterial) => {
    const geometry = mappedShape(300)
    uploads.upload(new Mesh(geometry, material), geometry, Infinity, true)
    return Object.keys(geometry.attributes).filter((name) =>
      renderer.versions.has(geometry.getAttribute(name) as BufferAttribute),
    )
  }
  const lightMap = new Texture()
  lightMap.channel = 1
  const plain = ['position', 'normal']
  expect(copied(new MeshStandardMaterial())).toEqual(plain)
  expect(copied(new MeshStandardMaterial({ map: new Texture() }))).toEqual([...plain, 'uv'])
  expect(copied(new MeshStandardMaterial({ lightMap }))).toEqual([...plain, 'uv1'])
  expect(copied(new MeshStandardMaterial({ vertexColors: true }))).toEqual([...plain, 'color'])
  expect(copied(new MeshStandardMaterial({ normalMap: new Texture() }))).toEqual([
    ...plain,
    'uv',
    'tangent',
  ])
})

test('a renderer without the known internals gets no early copies', () => {
  expect(batchUploads(null)).toBeNull()
  expect(batchUploads({})).toBeNull()
})
