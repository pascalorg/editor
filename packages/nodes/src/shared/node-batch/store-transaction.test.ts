import { expect, spyOn, test } from 'bun:test'
import { BufferAttribute, BufferGeometry, Group, Matrix4, Mesh, MeshBasicMaterial } from 'three'
import { NodeBatchStore } from './store'
import type { BatchCandidate } from './types'

function triangles(n: number) {
  const shape = new BufferGeometry()
  const data = new Float32Array(9 * n)
  for (let i = 0; i < data.length; i += 9) data.set([0, 0, 0, 1, 0, 0, 0, 1, 0], i)
  return shape.setAttribute('position', new BufferAttribute(data, 3))
}

function fixture(limit?: number) {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root, limit)
  function candidate(nodeId: string, count = 1): BatchCandidate {
    const geometry = triangles(count)
    const mesh = new Mesh(geometry, material)
    const levelId = 'floor'
    return {
      nodeId,
      levelId,
      entries: [
        {
          nodeId,
          levelId,
          mesh,
          geometry,
          material,
          castShadow: false,
          receiveShadow: false,
          matrixInLevel: new Matrix4(),
        },
      ],
    }
  }
  return {
    root,
    store,
    candidate,
    material,
    batch: () => root.children[0] as Mesh & { instanceCount: number },
  }
}

// Fail real typed-array construction after N successful allocations. Scope
// the replacement to one synchronous join/flush, including on assertion errors.
function failAllocation(type: 'Float32Array' | 'Uint32Array', after: number, run: () => void) {
  const original = globalThis[type]
  let calls = 0
  Object.defineProperty(globalThis, type, {
    value: new Proxy(original, {
      construct(target, args, newTarget) {
        if (++calls === after + 1) throw new RangeError('injected allocation failure')
        return Reflect.construct(target, args, newTarget)
      },
    }),
  })
  try {
    run()
    expect(calls).toBeGreaterThan(after)
  } finally {
    Object.defineProperty(globalThis, type, { value: original })
  }
}

test('first attribute allocation failure leaves no attached batch, then visibility, release and rejoin work', () => {
  const { root, store, candidate, batch } = fixture()
  const a = candidate('a')
  const before = store.stats()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    failAllocation('Float32Array', 0, () => expect(store.join([a], 1)).toEqual([]))
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      reason: 'allocation',
      level: 'floor',
      material: a.entries[0]!.material.uuid,
      requestedBytes: 72,
      liveSlices: 0,
      idleSlices: 0,
      topNodeIds: ['a'],
    })
    expect(root.children).toHaveLength(0)
    expect(store.stats()).toEqual(before)
    store.setVisibility(() => false)
    expect(store.release('a')).toBe(false)
    expect(store.join([a], 1)).toEqual(a.entries)
    expect(batch().geometry.index!.array).toEqual(new Uint32Array(3))
    store.setVisibility(null)
    expect(batch().geometry.index!.array).toEqual(new Uint32Array([1, 2, 3]))
    expect(store.release('a')).toBe(true)
    expect(store.join([a], 1)).toEqual(a.entries)
  } finally {
    warn.mockRestore()
  }
})

test('late index-cache allocation failure preserves live indices and the released reservation', () => {
  const { store, candidate, batch } = fixture()
  const a = candidate('a'),
    b = candidate('b'),
    c = candidate('c')
  store.join([a, b], 1)
  store.release('a')
  const geometry = batch().geometry,
    saved = geometry.index!.array.slice()
  const stats = store.stats()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    failAllocation('Uint32Array', 2, () => expect(store.join([a, c], 1)).toEqual([]))
    expect(batch().geometry).toBe(geometry)
    expect(geometry.index!.array).toEqual(saved)
    expect(batch().instanceCount).toBe(1)
    expect(batch().userData.visibleSlices).toBe(1)
    expect(store.stats()).toEqual(stats)
    store.setVisibility(() => false)
    store.setVisibility(null)
    expect(geometry.index!.array).toEqual(saved)
    expect(store.join([a], 1)).toEqual(a.entries)
    expect(batch().geometry).toBe(geometry)
    store.release('b')
    expect(store.join([c], 1)).toEqual(c.entries)
    expect(batch().geometry.index!.array).toEqual(new Uint32Array([1, 2, 3, 4, 5, 6]))
  } finally {
    warn.mockRestore()
  }
})

test('failed release compaction keeps the surviving draw and retries on the next change', () => {
  const { store, candidate, batch } = fixture()
  const a = candidate('a'),
    b = candidate('b')
  store.join([a, b], 1)
  store.release('a')
  store.forgetReleased('a')
  const geometry = batch().geometry
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    failAllocation('Uint32Array', 0, () => store.flushReleases())
    expect(batch().geometry).toBe(geometry)
    expect(geometry.index!.array).toEqual(new Uint32Array([0, 0, 0, 4, 5, 6]))
    store.release('b')
    expect(store.join([b], 1)).toEqual(b.entries)
    expect(batch().geometry.index!.array).toEqual(new Uint32Array([1, 2, 3]))
  } finally {
    warn.mockRestore()
  }
})

test('budget admits fitting meshes and spills a whole grouped source across materials', () => {
  const { store, candidate, batch, root } = fixture(192)
  const a = candidate('a'),
    b = candidate('b'),
    grouped = candidate('grouped')
  const group = grouped.entries[0]!
  grouped.entries.push({
    ...group,
    material: new MeshBasicMaterial(),
    geometry: triangles(4),
    partIndex: 1,
  })
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const joined = store.join([a, grouped, b], 1)
    for (const e of joined) e.mesh.visible = false
    expect(joined).toEqual([...a.entries, ...b.entries])
    expect(group.mesh.visible).toBe(true)
    expect(b.entries[0]!.mesh.visible).toBe(false)
    expect(root.children).toHaveLength(1)
    expect(batch().instanceCount).toBe(2)
    expect(warn.mock.calls.some(([, d]) => d.reason === 'budget' && d.requestedBytes === 252)).toBe(
      true,
    )
    expect(store.stats()).toMatchObject({ nodes: 2, instances: 2 })
  } finally {
    warn.mockRestore()
  }
})

test('repeated paint and size changes compact idle vertices and stay within the old-plus-new byte cap', () => {
  const { store, candidate, batch, material } = fixture(400)
  const paint = new MeshBasicMaterial()
  const a = candidate('a'),
    b = candidate('b')
  store.join([a, b, candidate('idle')], 1)
  store.release('idle')
  for (let i = 0; i < 20; i++) {
    store.release('a')
    const entry = a.entries[0]!
    entry.material = i % 2 ? material : paint
    entry.geometry = triangles(i % 2 ? 2 : 1)
    expect(store.join([a], 1)).toEqual(a.entries)
    if (i % 2) {
      expect(batch().geometry.getAttribute('position').count).toBe(10)
      expect(batch().geometry.index!.count).toBe(9)
      expect([...batch().geometry.index!.array].sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    }
    expect(store.stats().instances).toBe(2)
  }
  // Old geometry + cache = 192 bytes; replacement for four triangles =
  // 252 bytes. The replacement alone fits, but their 444-byte peak spills.
  const c = candidate('overflow')
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    expect(store.join([c], 1)).toEqual([])
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      requestedBytes: 444,
      limit: 400,
      liveSlices: 2,
    })
    expect(c.entries[0]!.mesh.visible).toBe(true)
  } finally {
    warn.mockRestore()
  }
})

test('compacts idle storage first when it would otherwise force a budget spill', () => {
  const { store, candidate, batch } = fixture(300)
  store.join(
    ['a', 'b', 'c'].map((id) => candidate(id)),
    1,
  )
  store.release('b')
  store.release('c')
  const d = candidate('d', 2)
  expect(store.join([d], 1)).toEqual(d.entries)
  expect(batch().geometry.index!.array).toEqual(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]))
  expect(store.stats()).toMatchObject({ instances: 2, nodes: 2, overflowRebuilds: 2 })
})

test('a later material allocation failure discards staged edits to the same grouped mesh', () => {
  const { store, candidate, batch } = fixture()
  const a = candidate('a'),
    b = candidate('b')
  store.join([a, b], 1)
  store.release('a')
  const entry = a.entries[0]!
  entry.matrixInLevel.makeTranslation(7, 0, 0)
  a.entries.push({ ...entry, material: new MeshBasicMaterial(), partIndex: 1 })
  const geometry = batch().geometry,
    positions = geometry.getAttribute('position').array.slice()
  const stats = store.stats()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    failAllocation('Float32Array', 1, () => expect(store.join([a], 1)).toEqual([]))
    expect(geometry.getAttribute('position').array).toEqual(positions)
    expect(geometry.index!.array).toEqual(new Uint32Array([0, 0, 0, 4, 5, 6]))
    expect(store.stats()).toEqual(stats)
    expect(entry.mesh.visible).toBe(true)
    expect(store.join([a], 1)).toEqual(a.entries)
    expect(geometry.getAttribute('position').getX(1)).toBe(7)
  } finally {
    warn.mockRestore()
  }
})

test('successive additions append only the new slice after growth and keep the unused tail out of the draw', () => {
  const { store, batch, candidate } = fixture()
  const a = candidate('a')
  const b = candidate('b')
  const c = candidate('c')
  for (const [part, id] of [
    [a, 'a'],
    [b, 'b'],
    [c, 'c'],
  ] as const)
    part.entries[0]!.subId = id
  store.join([a], 1)
  store.join([b], 1)
  const geometry = batch().geometry
  const oldIndices = geometry.index!.array.slice(0, 6)
  const before = store.stats()
  expect(store.join([c], 1)).toEqual(c.entries)
  expect(batch().geometry).toBe(geometry)
  expect(geometry.index!.array.slice(0, 6)).toEqual(oldIndices)
  expect(geometry.drawRange.count).toBe(9)
  expect(geometry.index!.count).toBeGreaterThan(geometry.drawRange.count)
  expect(geometry.index!.array.slice(6, 9)).toEqual(new Uint32Array([7, 8, 9]))
  expect(batch().userData.nodeIds).toEqual(['a', 'b', 'c'])
  expect(geometry.getAttribute('pascalEntity').getX(8)).toBe(2)
  expect(store.stats().overflowRebuilds).toBe(before.overflowRebuilds)
  expect(store.stats().geometryBytesCopied - before.geometryBytesCopied).toBe(48)
})

test('rechecking partial nodes preserves admitted siblings and catches changed skipped materials', () => {
  const { store, candidate } = fixture()
  const a = candidate('a')
  const b = candidate('b')
  const leftover = candidate('a')
  leftover.entries[0]!.material = new MeshBasicMaterial()
  a.entries.push(leftover.entries[0]!)
  expect(store.join([a, b], 2)).toHaveLength(2)
  expect(store.syncUnchangedNode('a', a)).toBe('same')
  const changed = {
    ...a,
    entries: [a.entries[0]!, { ...a.entries[1]!, material: b.entries[0]!.material }],
  }
  expect(store.syncUnchangedNode('a', changed)).toBe('changed')
})

test('mirroring a slice reverses tangent handedness as well as face winding', () => {
  const { store, candidate, batch } = fixture()
  const a = candidate('a')
  const e = a.entries[0]!
  e.geometry.setAttribute(
    'tangent',
    new BufferAttribute(new Float32Array([1, 0, 0, 1, 1, 0, 0, -1, 1, 0, 0, 1]), 4),
  )
  e.matrixInLevel.makeScale(-1, 1, 1)
  expect(store.join([a], 1)).toEqual(a.entries)
  const t = batch().geometry.getAttribute('tangent')
  expect([t.getX(1), t.getW(1), t.getW(2)]).toEqual([-1, -1, 1])
  expect(batch().geometry.index!.array).toEqual(new Uint32Array([1, 3, 2]))
})

test('remounts retain their hidden slots, preserving later exact matches and rebaking different shapes', () => {
  const { store, batch, candidate } = fixture()
  const old = candidate('item')
  const sibling = candidate('item').entries[0]!
  old.entries.push(sibling)
  store.join([old, candidate('other')], 1)
  const geometry = batch().geometry
  const indices = geometry.index!.array.slice()
  store.release('item')
  const replacement = candidate('item')
  replacement.entries[0]!.geometry.translate(4, 0, 0)
  // The first old slot is an exact match later in the new wave. The
  // remount must take the second old slot even though both have the same size.
  replacement.entries.push(old.entries[0]!)
  expect(store.join([replacement], 1)).toEqual(replacement.entries)
  expect(batch().geometry).toBe(geometry)
  expect(geometry.index!.array).toEqual(indices)
  expect(geometry.getAttribute('position').getX(1)).toBe(0)
  expect(geometry.getAttribute('position').getX(4)).toBe(4)
  expect(store.stats().overflowRebuilds).toBe(0)
})

test('shrinking a released slice leaves zero indices in the unused suffix across visibility changes', () => {
  const { store, batch, candidate } = fixture()
  const a = candidate('a', 2)
  const other = candidate('other', 3)
  a.entries[0]!.subId = 'leaf-a'
  other.entries[0]!.subId = 'leaf-b'
  store.join([a, other], 1)
  const geometry = batch().geometry
  const indices = geometry.index!.array.slice()
  const drawRange = { ...geometry.drawRange }
  store.release('a')
  a.entries[0]!.geometry = triangles(1).translate(3, 0, 0)
  expect(store.join([a], 1)).toEqual(a.entries)
  expect(batch().geometry).toBe(geometry)
  expect(geometry.drawRange).toEqual(drawRange)
  expect(geometry.boundingBox!.max.x).toBe(4)
  expect([...geometry.index!.array].slice(0, 9)).toEqual([1, 2, 3, 0, 0, 0, 7, 8, 9])
  store.setVisibility((id) => id !== 'a')
  expect(geometry.boundingBox!.max.x).toBe(1)
  expect([...geometry.index!.array].slice(0, 9)).toEqual([0, 0, 0, 0, 0, 0, 7, 8, 9])
  store.release('a')
  a.entries[0]!.geometry = triangles(2).translate(7, 0, 0)
  expect(store.join([a], 1)).toEqual(a.entries)
  expect(batch().geometry).toBe(geometry)
  expect(geometry.boundingBox!.max.x).toBe(1)
  expect(geometry.index!.array.slice(0, 6)).toEqual(new Uint32Array(6))
  store.setVisibility(null)
  expect(geometry.boundingBox!.max.x).toBe(8)
  expect(geometry.index!.array).toEqual(indices)
  expect(geometry.drawRange).toEqual(drawRange)
  expect(batch().userData.nodeIds).toEqual(['a', 'other'])
  expect(batch().userData.subIds).toEqual(['leaf-a', 'leaf-b'])
  expect(geometry.getAttribute('pascalEntity').getX(6)).toBe(0)
  expect(geometry.getAttribute('pascalEntity').getX(7)).toBe(1)
})

test('remount detects replaced zero-version BufferAttribute after prior hash-cache warm-up', () => {
  const { store, batch, candidate } = fixture()
  const makeGeom = (x: number) => {
    const g = new BufferGeometry()
    return g.setAttribute(
      'position',
      new BufferAttribute(new Float32Array([x, 0, 0, x + 1, 0, 0, x, 1, 0]), 3),
    )
  }
  const aInitial = candidate('a')
  const bInitial = candidate('b')
  const sharedMaterial = aInitial.entries[0]!.material
  bInitial.entries[0]!.material = sharedMaterial
  store.join([aInitial, bInitial], 2)

  // Warm the shape hash cache on a freshly mounted geometry at x=0.
  const geomA = makeGeom(0)
  const mountedA: BatchCandidate = {
    nodeId: 'a',
    levelId: 'floor',
    entries: [
      {
        ...aInitial.entries[0]!,
        geometry: geomA,
        mesh: new Mesh(geomA, sharedMaterial),
      },
    ],
  }
  expect(store.syncUnchangedNode('a', mountedA)).toBe('mesh-refs-changed')
  expect(batch().geometry.getAttribute('position').getX(1)).toBe(0)

  // Replace position with a brand-new version-0 BufferAttribute at x=7 and rebake.
  geomA.setAttribute('position', makeGeom(7).getAttribute('position'))
  expect(store.syncUnchangedNode('a', mountedA)).toBe('changed')
  store.release('a')
  store.join([mountedA], 2)
  expect(batch().geometry.getAttribute('position').getX(1)).toBe(7)

  // Remount back to a fresh x=0 geometry: must NOT hit stale cached x=0 hash on geomA.
  const geomReturn = makeGeom(0)
  const remountA: BatchCandidate = {
    nodeId: 'a',
    levelId: 'floor',
    entries: [
      {
        ...aInitial.entries[0]!,
        geometry: geomReturn,
        mesh: new Mesh(geomReturn, sharedMaterial),
      },
    ],
  }
  expect(store.syncUnchangedNode('a', remountA)).toBe('changed')
  store.release('a')
  store.join([remountA], 2)
  expect(batch().geometry.getAttribute('position').getX(1)).toBe(0)
})
