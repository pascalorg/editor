import { expect, spyOn, test } from 'bun:test'
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  SphereGeometry,
} from 'three'
import { NodeBatchStore } from './store'
import type { BatchCandidate } from './types'

function heavyGeometry(widthSegments = 24, heightSegments = 16) {
  return new SphereGeometry(0.5, widthSegments, heightSegments)
}

function makeCandidate(
  nodeId: string,
  geometry: BufferGeometry,
  material: MeshBasicMaterial,
  matrixInLevel = new Matrix4(),
  overrides: Partial<BatchCandidate['entries'][number]> = {},
): BatchCandidate {
  const mesh = new Mesh(geometry, material)
  return {
    nodeId,
    levelId: 'floor',
    entries: [
      {
        nodeId,
        levelId: 'floor',
        mesh,
        geometry,
        material,
        castShadow: false,
        receiveShadow: false,
        matrixInLevel,
        ...overrides,
      },
    ],
  }
}

function failAllocation(type: 'Float32Array', after: number, run: () => void) {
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

test('hybrid split routes repeated heavy geometries to InstancedMesh and unique shapes on the same material to merged Mesh', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()
  const uniqueA = heavyGeometry(16, 12)
  const uniqueB = heavyGeometry(18, 12)

  const candidates = [
    makeCandidate('chair_0', shared, material, new Matrix4().makeTranslation(0, 0, 0)),
    makeCandidate('chair_1', shared, material, new Matrix4().makeTranslation(4, 0, 0)),
    makeCandidate('chair_2', shared, material, new Matrix4().makeTranslation(8, 0, 0)),
    makeCandidate('unique_a', uniqueA, material, new Matrix4().makeTranslation(0, 0, 5)),
    makeCandidate('unique_b', uniqueB, material, new Matrix4().makeTranslation(0, 0, 10)),
  ]
  const uniqueCopiedBytes = [uniqueA, uniqueB].reduce(
    (sum, g) => sum + g.getAttribute('position')!.count * (3 + 3 + 2) * 4 + g.index!.count * 4,
    0,
  )

  const joined = store.join(candidates, 2)
  expect(joined).toHaveLength(5)
  expect(root.children).toHaveLength(2)

  const inst = root.children.find((c): c is InstancedMesh => (c as InstancedMesh).isInstancedMesh)!
  const merged = root.children.find((c): c is Mesh => !(c as InstancedMesh).isInstancedMesh)!
  expect(inst).toBeInstanceOf(InstancedMesh)
  expect(inst.geometry).toBe(shared)
  expect(inst.count).toBe(3)
  expect(inst.boundingBox!.min.x).toBeCloseTo(-0.5, 4)
  expect(inst.boundingBox!.max.x).toBeCloseTo(8.5, 4)
  expect(inst.boundingSphere!.radius).toBeGreaterThan(4)
  expect(merged.constructor).toBe(Mesh)
  expect(store.stats()).toMatchObject({
    instanced: 1,
    merged: 2,
    batches: 2,
    instances: 5,
    nodes: 5,
    geometryBytesCopied: uniqueCopiedBytes,
  })
  store.disposeAll()
})

test('move, hide, show, and undo on an instanced item preserve stable slot indices with zero-scale hiding', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()
  const c0 = makeCandidate('i0', shared, material, new Matrix4().makeTranslation(1, 0, 0))
  const c1 = makeCandidate('i1', shared, material, new Matrix4().makeTranslation(2, 0, 0))
  const c2 = makeCandidate('i2', shared, material, new Matrix4().makeTranslation(3, 0, 0))
  store.join([c0, c1, c2], 2)

  let inst = root.children[0] as InstancedMesh & { instanceCount: number }
  const rangeSpy = spyOn(inst.instanceMatrix, 'addUpdateRange')
  const readSlot = (target: InstancedMesh, idx: number) => {
    const m = new Matrix4()
    target.getMatrixAt(idx, m)
    return {
      x: m.elements[12],
      scaleSum: Math.abs(m.elements[0]) + Math.abs(m.elements[5]) + Math.abs(m.elements[10]),
    }
  }
  const readVisibleX = (target: InstancedMesh) =>
    Array.from({ length: target.count }, (_, idx) => readSlot(target, idx))
      .filter((s) => s.scaleSum > 0)
      .map((s) => s.x)
      .sort((a, b) => a - b)

  expect(readVisibleX(inst)).toEqual([1, 2, 3])
  expect(inst.instanceMatrix.updateRanges).toHaveLength(0)

  // Hide non-tail slot (i0 at slot 0): writes zero-scale only to slot 0 (64 B); peers i1/i2 stay put.
  store.release('i0')
  store.flushReleases()
  expect(inst.count).toBe(3)
  expect(inst.userData.visibleSlices).toBe(2)
  expect(inst.instanceCount).toBe(2)
  expect(readSlot(inst, 0).scaleSum).toBe(0)
  expect(readSlot(inst, 1)).toEqual({ x: 2, scaleSum: 3 })
  expect(readSlot(inst, 2)).toEqual({ x: 3, scaleSum: 3 })
  expect(readVisibleX(inst)).toEqual([2, 3])
  expect(rangeSpy).toHaveBeenCalledTimes(1)
  expect(rangeSpy.mock.calls[0]).toEqual([0, 16])

  // Hide tail slot (i2 at slot 2): tail trims draw count with 0 GPU writes.
  rangeSpy.mockClear()
  store.release('i2')
  store.flushReleases()
  expect(inst.count).toBe(2)
  expect(inst.userData.visibleSlices).toBe(1)
  expect(rangeSpy).toHaveBeenCalledTimes(0)
  expect(readVisibleX(inst)).toEqual([2])
  rangeSpy.mockRestore()

  // Unmoved tail rejoin of i2 keeps the same mesh with 0 GPU matrix writes.
  const preTailRejoin = inst
  const tailRejoinSpy = spyOn(preTailRejoin.instanceMatrix, 'addUpdateRange')
  store.join([c2], 2)
  expect(root.children[0]).toBe(preTailRejoin)
  expect(tailRejoinSpy).toHaveBeenCalledTimes(0)
  expect(preTailRejoin.count).toBe(3)
  expect(readVisibleX(preTailRejoin)).toEqual([2, 3])
  tailRejoinSpy.mockRestore()

  // The renderer uploads the current data and retains a private clone for velocity.
  inst.instanceMatrix.clearUpdateRanges()
  const snapshot = inst.instanceMatrix.clone()
  const previous = inst.instanceMatrix.clone()
  previous.array.set(inst.instanceMatrix.array)
  previous.version = inst.instanceMatrix.version
  const prevMesh = inst
  const prevDispose = spyOn(prevMesh, 'dispose')
  c0.entries[0]!.matrixInLevel = new Matrix4().makeTranslation(10, 0, 0)
  store.join([c0], 2)
  inst = root.children[0] as InstancedMesh & { instanceCount: number }
  expect(inst).toBe(prevMesh)
  expect(prevDispose).not.toHaveBeenCalled()
  expect(inst.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 16 }])
  expect(previous.updateRanges).toEqual(inst.instanceMatrix.updateRanges)
  expect(previous.array).toEqual(inst.instanceMatrix.array)
  expect(previous.version).toBe(inst.instanceMatrix.version)
  expect(snapshot.array[0]).toBe(0)
  expect(inst.count).toBe(3)
  expect(inst.instanceCount).toBe(3)
  expect(readSlot(inst, 0)).toEqual({ x: 10, scaleSum: 3 })
  expect(readSlot(inst, 1)).toEqual({ x: 2, scaleSum: 3 })
  expect(readSlot(inst, 2)).toEqual({ x: 3, scaleSum: 3 })
  expect(inst.boundingBox!.max.x).toBeCloseTo(10.5, 4)
  expect(store.stats().overflowRebuilds).toBe(0)

  // Undo the move without invalidating the other slots.
  store.release('i0')
  store.flushReleases()
  c0.entries[0]!.matrixInLevel = new Matrix4().makeTranslation(1, 0, 0)
  store.join([c0], 2)
  inst = root.children[0] as InstancedMesh & { instanceCount: number }
  expect(readVisibleX(inst)).toEqual([1, 2, 3])
  expect(inst.boundingBox!.max.x).toBeCloseTo(3.5, 4)
  expect(store.stats().overflowRebuilds).toBe(0)

  store.disposeAll()
})

test('x-ray visibility hides and restores instanced subsets without overflowing when joining while hidden', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()

  store.join(
    ['a0', 'a1', 'a2'].map((id, i) =>
      makeCandidate(id, shared, material, new Matrix4().makeTranslation(i * 2, 0, 0)),
    ),
    2,
  )
  store.setVisibility(() => false)
  let inst = root.children[0] as InstancedMesh & { instanceCount: number }
  expect(inst.count).toBe(0)
  expect(inst.userData.visibleSlices).toBe(0)
  expect(inst.visible).toBe(false)
  expect(inst.instanceCount).toBe(3)

  // Join 3 more while all are hidden: capacity must cover total joined (6), not active (0).
  store.join(
    ['b0', 'b1', 'b2'].map((id, i) =>
      makeCandidate(id, shared, material, new Matrix4().makeTranslation((i + 3) * 2, 0, 0)),
    ),
    2,
  )
  inst = root.children[0] as InstancedMesh & { instanceCount: number }
  expect(inst.instanceMatrix.count).toBeGreaterThanOrEqual(6)
  expect(inst.count).toBe(0)
  expect(inst.userData.visibleSlices).toBe(0)

  // Subset reveal keeps slots 0..2 zero-scaled.
  const grown = inst
  store.setVisibility((id) => id.startsWith('b'))
  inst = root.children[0] as InstancedMesh & { instanceCount: number }
  expect(inst.count).toBe(6)
  expect(inst).toBe(grown)
  expect(inst.userData.visibleSlices).toBe(3)
  expect(inst.visible).toBe(true)
  const m = new Matrix4()
  for (let i = 0; i < 3; i++) {
    inst.getMatrixAt(i, m)
    expect(m.elements[0]).toBe(0)
    expect(m.elements[5]).toBe(0)
    expect(m.elements[10]).toBe(0)
  }
  for (let i = 3; i < 6; i++) {
    inst.getMatrixAt(i, m)
    expect(m.elements[0]).toBe(1)
    expect(m.elements[12]).toBe(i * 2)
  }

  store.setVisibility(null)
  inst = root.children[0] as InstancedMesh & { instanceCount: number }
  expect(inst.count).toBe(6)
  expect(inst.userData.visibleSlices).toBe(6)
  expect(inst.boundingBox!.max.x).toBeCloseTo(10.5, 4)
  store.disposeAll()
})

test('repeated tangent geometry stays instanced while mirrored transforms route to merged', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()

  const mirroredA = makeCandidate('mirrored_a', shared, material, new Matrix4().makeScale(-1, 1, 1))
  const mirroredB = makeCandidate(
    'mirrored_b',
    shared,
    material,
    new Matrix4().makeScale(-1, 1, 1).setPosition(5, 0, 0),
  )
  const tangentGeo = heavyGeometry()
  tangentGeo.computeTangents()
  const tan0 = makeCandidate('tan_0', tangentGeo, material)
  const tan1 = makeCandidate('tan_1', tangentGeo, material, new Matrix4().makeTranslation(3, 0, 0))

  const joined = store.join(
    [
      makeCandidate('pos_0', shared, material),
      makeCandidate('pos_1', shared, material, new Matrix4().makeTranslation(2, 0, 0)),
      mirroredA,
      mirroredB,
      tan0,
      tan1,
    ],
    2,
  )
  expect(joined).toHaveLength(6)
  const inst = root.children.filter((c): c is InstancedMesh => (c as InstancedMesh).isInstancedMesh)
  const merged = root.children.filter(
    (c): c is Mesh => !(c as InstancedMesh).isInstancedMesh,
  ) as Array<Mesh & { instanceCount: number }>
  expect(inst).toHaveLength(2)
  expect(inst.map((m) => m.count)).toEqual([2, 2])
  const tangentBatch = inst.find((m) => m.geometry === tangentGeo)!
  expect(tangentBatch.geometry.getAttribute('tangent')).toBe(tangentGeo.getAttribute('tangent'))
  expect(inst.some((m) => m.geometry === shared)).toBe(true)
  expect(merged).toHaveLength(1)
  expect(merged[0]!.instanceCount).toBe(2)
  expect(merged[0]!.geometry.hasAttribute('tangent')).toBe(false)
  store.disposeAll()
})

test('incremental promotion moves a single repeated copy out of merged without double-draw across concurrent merged rebuilds', () => {
  // Standalone promotion first.
  {
    const root = new Group()
    const material = new MeshBasicMaterial()
    const store = new NodeBatchStore(() => root)
    const shared = heavyGeometry()
    const unique = heavyGeometry(16, 12)

    store.join(
      [
        makeCandidate('rep_0', shared, material, new Matrix4().makeTranslation(1, 0, 0)),
        makeCandidate('unique_0', unique, material, new Matrix4().makeTranslation(20, 0, 0)),
      ],
      2,
    )
    expect(root.children).toHaveLength(1)
    expect((root.children[0] as InstancedMesh).isInstancedMesh).toBeUndefined()

    const joined = store.join(
      [makeCandidate('rep_1', shared, material, new Matrix4().makeTranslation(3, 0, 0))],
      2,
    )
    expect(joined).toHaveLength(1)
    expect(root.children).toHaveLength(2)
    const inst = root.children.find(
      (c): c is InstancedMesh => (c as InstancedMesh).isInstancedMesh,
    )!
    const merged = root.children.find(
      (c): c is Mesh & { instanceCount: number } => !(c as InstancedMesh).isInstancedMesh,
    )!
    expect(inst.count).toBe(2)
    expect(merged.instanceCount).toBe(1)
    expect(merged.userData.visibleSlices).toBe(1)
    expect(store.stats()).toMatchObject({
      instances: 3,
      nodes: 3,
      instanced: 1,
      merged: 2,
    })
    store.disposeAll()
  }

  // Concurrent promotion while merged bucket forces a rebuild (overflow).
  {
    const root = new Group()
    const material = new MeshBasicMaterial()
    const store = new NodeBatchStore(() => root)
    const shared = heavyGeometry()
    const uniqueSmall = heavyGeometry(14, 10)
    const uniqueBig = heavyGeometry(28, 18)

    store.join(
      [
        makeCandidate('rep_0', shared, material, new Matrix4().makeTranslation(0, 0, 0)),
        makeCandidate('unique_0', uniqueSmall, material, new Matrix4().makeTranslation(10, 0, 0)),
      ],
      2,
    )
    const oldMerged = root.children[0] as Mesh & { instanceCount: number }
    const oldMergedGeom = oldMerged.geometry
    store.join(
      [
        makeCandidate('rep_1', shared, material, new Matrix4().makeTranslation(4, 0, 0)),
        makeCandidate('unique_1', uniqueBig, material, new Matrix4().makeTranslation(30, 0, 0)),
      ],
      2,
    )
    expect(oldMerged.geometry).not.toBe(oldMergedGeom)
    expect(oldMerged.instanceCount).toBe(2)
    expect(oldMerged.userData.visibleSlices).toBe(2)
    const expectedIndices = uniqueSmall.index!.count + uniqueBig.index!.count
    expect(oldMerged.geometry.drawRange.count).toBe(expectedIndices)
    expect(
      oldMerged.geometry
        .index!.array.subarray(0, expectedIndices)
        .every(
          (v) =>
            v > 0 &&
            v <
              1 +
                uniqueSmall.getAttribute('position')!.count +
                uniqueBig.getAttribute('position')!.count,
        ),
    ).toBe(true)
    const inst = root.children.find(
      (c): c is InstancedMesh => (c as InstancedMesh).isInstancedMesh,
    )!
    expect(inst.count).toBe(2)
    expect(store.stats()).toMatchObject({
      instances: 4,
      nodes: 4,
      instanced: 1,
      merged: 2,
    })
    store.disposeAll()
  }
})

test('grouped multi-material failure rolls back both instanced and merged buckets cleanly', () => {
  // Small limit allows instanced repeated bucket (2 * 64 = 128 B) while the merged second material overflows.
  const limit = 4096
  const root = new Group()
  const matA = new MeshBasicMaterial()
  const matB = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root, limit)
  const shared = heavyGeometry()
  const tooBigUnique = heavyGeometry(30, 20)

  const peer = makeCandidate('peer', shared, matA)
  const peer2 = makeCandidate('peer2', shared, matA, new Matrix4().makeTranslation(4, 0, 0))
  const groupedMesh = new Mesh(shared, matA)
  const grouped: BatchCandidate = {
    nodeId: 'grouped',
    levelId: 'floor',
    entries: [
      {
        nodeId: 'grouped',
        levelId: 'floor',
        mesh: groupedMesh,
        geometry: shared,
        material: matA,
        castShadow: false,
        receiveShadow: false,
        matrixInLevel: new Matrix4().makeTranslation(2, 0, 0),
        partIndex: 0,
      },
      {
        nodeId: 'grouped',
        levelId: 'floor',
        mesh: groupedMesh,
        geometry: tooBigUnique,
        material: matB,
        castShadow: false,
        receiveShadow: false,
        matrixInLevel: new Matrix4().makeTranslation(2, 0, 0),
        partIndex: 1,
      },
    ],
  }
  const peerB = makeCandidate('peerB', new BoxGeometry(), matB)
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const joined = store.join([peer, peer2, grouped, peerB], 1)
    // Only grouped spills on matB; grouped rolls back across matA too while peers stay cleanly instanced/merged.
    expect(joined.some((e) => e.nodeId === 'grouped')).toBe(false)
    expect(store.has('grouped')).toBe(false)
    const inst = root.children.find((c): c is InstancedMesh => (c as InstancedMesh).isInstancedMesh)
    expect(inst?.count).toBe(2)
    expect(store.stats().nodes).toBe(3)
  } finally {
    warn.mockRestore()
    store.disposeAll()
  }
})

test('shared source geometry is never disposed by batch teardown, and source disposal cleans instanced containers', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const shared = heavyGeometry()
  let geoDisposals = 0
  shared.addEventListener('dispose', () => geoDisposals++)

  const store = new NodeBatchStore(() => root)
  store.join(
    [
      makeCandidate('a', shared, material),
      makeCandidate('b', shared, material, new Matrix4().makeTranslation(2, 0, 0)),
    ],
    2,
  )
  const meshDispose = spyOn(root.children[0] as InstancedMesh, 'dispose')
  store.disposeAll()
  expect(meshDispose).toHaveBeenCalledTimes(1)
  expect(geoDisposals).toBe(0)
  expect(root.children).toHaveLength(0)

  // Disposing source geometry removes empty container immediately and orphans active ones on pruneDetached.
  store.join(
    [
      makeCandidate('a', shared, material),
      makeCandidate('b', shared, material, new Matrix4().makeTranslation(2, 0, 0)),
    ],
    2,
  )
  const activeBatch = root.children[0] as InstancedMesh
  shared.dispose()
  expect(activeBatch.visible).toBe(false)
  const orphaned = store.pruneDetached()
  expect(orphaned).toEqual(new Set(['a', 'b']))
  expect(root.children).toHaveLength(0)

  // Empty batch disposes synchronously when its source geometry disposes.
  const shared2 = heavyGeometry()
  store.join(
    [
      makeCandidate('c', shared2, material),
      makeCandidate('d', shared2, material, new Matrix4().makeTranslation(2, 0, 0)),
    ],
    2,
  )
  store.release('c')
  store.release('d')
  store.flushReleases()
  expect(root.children).toHaveLength(1)
  shared2.dispose()
  expect(root.children).toHaveLength(0)
  store.disposeAll()
})

test('syncUnchangedNode checks geometry identity and attribute stamp on instanced slots', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()
  const cloneSameShape = shared.clone()
  const mat = new Matrix4().makeTranslation(1, 0, 0)

  const a = makeCandidate('a', shared, material, mat)
  const b = makeCandidate('b', shared, material, new Matrix4().makeTranslation(5, 0, 0))
  store.join([a, b], 2)

  expect(store.syncUnchangedNode('a', a)).toBe('same')
  // New Mesh pointing to the same shared BufferGeometry swaps ref cleanly.
  const remountSameRef = makeCandidate('a', shared, material, mat)
  expect(store.syncUnchangedNode('a', remountSameRef)).toBe('mesh-refs-changed')
  // Distinct BufferGeometry object (even with identical vertices) forces change so ownership stays exact.
  const remountClone = makeCandidate('a', cloneSameShape, material, mat)
  expect(store.syncUnchangedNode('a', remountClone)).toBe('changed')

  // Replacing position attribute on shared geometry invalidates syncUnchangedNode.
  const nextPos = (shared.getAttribute('position') as BufferAttribute).clone()
  nextPos.setX(0, nextPos.getX(0) + 1)
  shared.setAttribute('position', nextPos)
  expect(store.syncUnchangedNode('a', remountSameRef)).toBe('changed')

  store.disposeAll()
  shared.dispose()
  cloneSameShape.dispose()
})

test('instanced capacity growth swaps InstancedMesh cleanly and rolls back allocation failure', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    // Rollback on initial Float32Array allocation failure leaves no container and no leaked listener.
    failAllocation('Float32Array', 0, () =>
      expect(
        store.join(
          [
            makeCandidate('a', shared, material),
            makeCandidate('b', shared, material, new Matrix4().makeTranslation(2, 0, 0)),
          ],
          2,
        ),
      ).toEqual([]),
    )
    expect(root.children).toHaveLength(0)
    expect(store.stats().nodes).toBe(0)

    store.join(
      [
        makeCandidate('a', shared, material, new Matrix4().makeTranslation(0, 0, 0)),
        makeCandidate('b', shared, material, new Matrix4().makeTranslation(2, 0, 0)),
      ],
      2,
    )
    const initialMesh = root.children[0] as InstancedMesh & {
      instanceCount: number
    }
    initialMesh.layers.set(7)
    const oldDispose = spyOn(initialMesh, 'dispose')

    // Allocation failure during growth preserves the live initial InstancedMesh untouched.
    failAllocation('Float32Array', 0, () =>
      expect(
        store.join(
          [makeCandidate('c', shared, material, new Matrix4().makeTranslation(4, 0, 0))],
          2,
        ),
      ).toEqual([]),
    )
    expect(root.children[0]).toBe(initialMesh)
    expect(initialMesh.count).toBe(2)
    expect(oldDispose).not.toHaveBeenCalled()

    // Successful growth replaces the InstancedMesh, preserves matrices and bumps rebuilds.
    expect(
      store.join([makeCandidate('c', shared, material, new Matrix4().makeTranslation(4, 0, 0))], 2),
    ).toHaveLength(1)
    const grownMesh = root.children[0] as InstancedMesh & {
      instanceCount: number
    }
    expect(grownMesh).not.toBe(initialMesh)
    expect(grownMesh.layers.mask).toBe(1 << 7)
    expect(oldDispose).toHaveBeenCalledTimes(1)
    expect(grownMesh.count).toBe(3)
    expect(grownMesh.instanceCount).toBe(3)
    expect(store.stats().overflowRebuilds).toBe(1)
  } finally {
    warn.mockRestore()
    store.disposeAll()
    shared.dispose()
  }
})

test('streaming into spare capacity updates only the new slot and its velocity history', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const geometry = heavyGeometry()
  const store = new NodeBatchStore(() => root)
  const make = (i: number) =>
    makeCandidate(`item_${i}`, geometry, material, new Matrix4().makeTranslation(i + 0.1, 0, 0))
  store.join([make(0), make(1)], 2)
  store.join([make(2)], 2)
  const mesh = root.children[0] as InstancedMesh
  const previous = mesh.instanceMatrix.clone()
  previous.array.set(mesh.instanceMatrix.array)
  const original = mesh.instanceMatrix.array.slice(0, 48)
  store.join([make(3)], 2)
  expect(root.children[0]).toBe(mesh)
  expect(mesh.instanceMatrix.updateRanges).toEqual([{ start: 48, count: 16 }])
  expect(mesh.instanceMatrix.array.slice(0, 48)).toEqual(original)
  expect(mesh.instanceMatrix.array[60]).toBe(Math.fround(3.1))
  expect(previous.updateRanges).toEqual(mesh.instanceMatrix.updateRanges)
  expect(previous.array).toEqual(mesh.instanceMatrix.array)

  for (const visible of [false, true]) {
    mesh.instanceMatrix.clearUpdateRanges()
    previous.clearUpdateRanges()
    store.setVisibility(visible ? null : (id) => id !== 'item_1')
    expect(root.children[0]).toBe(mesh)
    expect(mesh.instanceMatrix.updateRanges).toEqual([{ start: 16, count: 16 }])
    expect(mesh.instanceMatrix.array[16]).toBe(visible ? 1 : 0)
    expect(previous.array).toEqual(mesh.instanceMatrix.array)
    expect(previous.updateRanges).toEqual(mesh.instanceMatrix.updateRanges)
  }
  expect(store.stats().overflowRebuilds).toBe(1)
  store.disposeAll()
})

test('10k concentrated single-level single-material repeated furniture joins with zero spills under default 64 MiB cap', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const catalog = Array.from({ length: 20 }, (_, k) => heavyGeometry(16 + (k % 5) * 2, 12))
  const candidates = Array.from({ length: 10_000 }, (_, i) =>
    makeCandidate(
      `furn_${i}`,
      catalog[i % catalog.length]!,
      material,
      new Matrix4().makeTranslation((i % 100) * 2, 0, Math.floor(i / 100) * 2),
    ),
  )

  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const joined = store.join(candidates, 2)
    expect(joined).toHaveLength(10_000)
    expect(warn).not.toHaveBeenCalled()
    expect(store.stats()).toMatchObject({
      instanced: 20,
      merged: 20,
      instances: 10_000,
      nodes: 10_000,
      geometryBytesCopied: 0,
    })
  } finally {
    warn.mockRestore()
    store.disposeAll()
    for (const g of catalog) g.dispose()
  }
})

test('editing position attribute recomputes local bounds even when geometry.boundingBox is stale', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()
  shared.computeBoundingBox()

  const a = makeCandidate('a', shared, material, new Matrix4().makeTranslation(0, 0, 0))
  const b = makeCandidate('b', shared, material, new Matrix4().makeTranslation(1, 0, 0))
  store.join([a, b], 2)

  const pos = shared.getAttribute('position') as BufferAttribute
  for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + 100)
  pos.needsUpdate = true
  // Intentionally leave shared.boundingBox stale at x ~ 0.

  expect(store.syncUnchangedNode('a', a)).toBe('changed')
  store.release('a')
  store.join([a], 2)

  const inst = root.children[0] as InstancedMesh
  expect(inst.boundingBox!.min.x).toBeGreaterThan(99)
  expect(inst.boundingSphere!.center.x).toBeGreaterThan(99)
  expect(store.syncUnchangedNode('b', b)).toBe('same')
  store.disposeAll()
  shared.dispose()
})

test('concurrent promotion and merged rebuild strictly stays within maxBatchBytes cap', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const limit = 46_000
  const store = new NodeBatchStore(() => root, limit)
  const make600 = () =>
    new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(600 * 3), 3))
  const shared = make600()
  const u = make600()
  const v = make600()

  store.join([makeCandidate('a', shared, material), makeCandidate('u', u, material)], 2)
  const oldMerged = root.children[0] as Mesh
  const residentBefore =
    Object.values(oldMerged.geometry.attributes).reduce((n, a) => n + a.array.byteLength, 0) +
    (oldMerged.geometry.index?.array.byteLength ?? 0) +
    2 * 600 * 4

  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const joined = store.join(
      [makeCandidate('b', shared, material), makeCandidate('v', v, material)],
      2,
    )
    expect(joined.map((e) => e.nodeId)).toEqual(['b'])
    const currentMerged = root.children.find(
      (c): c is Mesh => !(c as InstancedMesh).isInstancedMesh,
    )!
    expect(currentMerged.geometry).toBe(oldMerged.geometry)
    expect(residentBefore).toBeLessThanOrEqual(limit)
  } finally {
    warn.mockRestore()
    store.disposeAll()
    shared.dispose()
    u.dispose()
    v.dispose()
  }
})

test('6 geometry attributes route to InstancedMesh while 7 attributes fall back to merged Mesh', () => {
  const makeWithAttrs = (count: number) => {
    const g = new SphereGeometry(0.5, 24, 16) // starts with 3 attributes: position, normal, uv
    const vertCount = g.getAttribute('position')!.count
    for (let i = 3; i < count; i++) {
      g.setAttribute(`custom${i}`, new BufferAttribute(new Float32Array(vertCount), 1))
    }
    return g
  }

  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const sixAttr = makeWithAttrs(6)
  const sevenAttr = makeWithAttrs(7)

  store.join(
    [
      makeCandidate('six0', sixAttr, material),
      makeCandidate('six1', sixAttr, material, new Matrix4().makeTranslation(2, 0, 0)),
      makeCandidate('seven0', sevenAttr, material),
      makeCandidate('seven1', sevenAttr, material, new Matrix4().makeTranslation(4, 0, 0)),
    ],
    2,
  )
  const inst = root.children.filter((c) => (c as InstancedMesh).isInstancedMesh)
  const merged = root.children.filter((c) => !(c as InstancedMesh).isInstancedMesh)
  expect(inst).toHaveLength(1)
  expect((inst[0] as InstancedMesh).geometry).toBe(sixAttr)
  expect(merged).toHaveLength(1)
  store.disposeAll()
  sixAttr.dispose()
  sevenAttr.dispose()
})

test('retrying an already-joined merged member is a no-op and disposed-rejoin orphans cleanly', () => {
  // Retry already-joined merged member
  {
    const root = new Group()
    const material = new MeshBasicMaterial()
    const store = new NodeBatchStore(() => root)
    const shared = heavyGeometry()
    const unique = heavyGeometry(16, 12)
    const one = makeCandidate('one', shared, material)
    store.join([one, makeCandidate('unique', unique, material)], 2)
    expect(store.join([one], 2)).toEqual([])
    expect(store.stats()).toMatchObject({ merged: 1, instanced: 0, instances: 2, nodes: 2 })
    expect(store.syncUnchangedNode('one', one)).toBe('same')
    store.disposeAll()
    shared.dispose()
    unique.dispose()
  }

  // Disposed source geometry followed by rejoin before pruneDetached()
  {
    const root = new Group()
    const material = new MeshBasicMaterial()
    const store = new NodeBatchStore(() => root)
    const g = heavyGeometry()
    store.join(
      [
        makeCandidate('a', g, material),
        makeCandidate('b', g, material, new Matrix4().makeTranslation(2, 0, 0)),
      ],
      2,
    )
    g.dispose()
    store.join(
      [
        makeCandidate('c', g, material, new Matrix4().makeTranslation(4, 0, 0)),
        makeCandidate('d', g, material, new Matrix4().makeTranslation(6, 0, 0)),
      ],
      2,
    )
    expect(store.pruneDetached()).toEqual(new Set(['a', 'b']))
    store.disposeAll()
    expect(root.children).toHaveLength(0)
    expect(store.stats()).toMatchObject({
      merged: 0,
      instanced: 0,
      batches: 0,
      instances: 0,
      nodes: 0,
    })
  }
})

test('partial admission reuses existing instanced capacity even when budget forbids growth', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root, 256)
  const g = heavyGeometry()
  store.join(
    ['a', 'b', 'c', 'd'].map((id, i) =>
      makeCandidate(id, g, material, new Matrix4().makeTranslation(i, 0, 0)),
    ),
    2,
  )
  store.release('c')
  store.release('d')
  store.flushReleases()

  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const joined = store.join(
      ['e', 'f', 'g'].map((id, i) =>
        makeCandidate(id, g, material, new Matrix4().makeTranslation(10 + i, 0, 0)),
      ),
      2,
    )
    expect(joined.map((e) => e.nodeId)).toEqual(['e', 'f'])
    const inst = root.children[0] as InstancedMesh & { instanceCount: number }
    expect(inst.count).toBe(4)
    expect(inst.instanceCount).toBe(4)
    expect(inst.instanceMatrix.count).toBe(4)
  } finally {
    warn.mockRestore()
    store.disposeAll()
    g.dispose()
  }
})

test('tail-trimmed slots whose GPU matrices were skipped get zero-scaled if higher slots later extend draw count', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const g = heavyGeometry()

  store.join(
    ['s0', 's1', 's2', 's3', 's4'].map((id, i) =>
      makeCandidate(id, g, material, new Matrix4().makeTranslation(i + 1, 0, 0)),
    ),
    2,
  )
  const inst = root.children[0] as InstancedMesh
  const rangeSpy = spyOn(inst.instanceMatrix, 'addUpdateRange')

  // Hide tail slots sequentially (s4 -> s3 -> s2) so each trims draw count with 0 GPU uploads.
  store.setVisibility((id) => id !== 's4')
  store.setVisibility((id) => id !== 's4' && id !== 's3')
  store.setVisibility((id) => id !== 's4' && id !== 's3' && id !== 's2')
  expect(inst.count).toBe(2)
  expect(rangeSpy).toHaveBeenCalledTimes(0)

  // Reveal s4 alone without waking s2/s3: since s4 stayed unmoved on GPU, same mesh stays and only 2 & 3 zero-scale.
  rangeSpy.mockClear()
  store.setVisibility((id) => id !== 's3' && id !== 's2')
  const uploadedSlots = new Set(rangeSpy.mock.calls.map(([start]) => start / 16))
  expect(root.children[0]).toBe(inst)
  expect(inst.count).toBe(5)
  expect(uploadedSlots).toEqual(new Set([2, 3]))

  rangeSpy.mockRestore()
  store.disposeAll()
  g.dispose()
})

test('shared position edit refreshes all sibling material batches on syncUnchangedNode before release or rejoin', () => {
  const root = new Group()
  const matA = new MeshBasicMaterial()
  const matB = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()
  shared.computeBoundingBox()

  const a = makeCandidate('a', shared, matA, new Matrix4().makeTranslation(0, 0, 0))
  const b = makeCandidate('b', shared, matA, new Matrix4().makeTranslation(1, 0, 0))
  const c = makeCandidate('c', shared, matB, new Matrix4().makeTranslation(0, 4, 0))
  const d = makeCandidate('d', shared, matB, new Matrix4().makeTranslation(1, 4, 0))
  store.join([a, b, c, d], 2)

  const batches = root.children as InstancedMesh[]
  const batchA = batches.find((m) => m.material === matA)!
  const batchB = batches.find((m) => m.material === matB)!

  const pos = shared.getAttribute('position') as BufferAttribute
  for (let i = 0; i < pos.count; i++) pos.setX(i, pos.getX(i) + 100)
  pos.needsUpdate = true

  // Checking one member immediately refits EVERY InstancedBatch sharing `shared` before release/rejoin.
  expect(store.syncUnchangedNode('a', a)).toBe('changed')
  expect(batchA.boundingBox!.min.x).toBeGreaterThan(99)
  expect(batchA.boundingSphere!.center.x).toBeGreaterThan(99)
  expect(batchA.userData.batchPositionVersion).toBe(pos.version)
  expect(batchB.boundingBox!.min.x).toBeGreaterThan(99)
  expect(batchB.boundingSphere!.center.x).toBeGreaterThan(99)
  expect(batchB.userData.batchPositionVersion).toBe(pos.version)
  // Sibling batch still reports 'changed' so its node stamps stay accurate on sync.
  expect(store.syncUnchangedNode('c', c)).toBe('changed')

  store.disposeAll()
  shared.dispose()
})

test('unmoved tail slot with fractional Float64 matrix avoids GPU uploads and swaps on rejoin and visibility toggle', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const g = heavyGeometry()
  const fractionalMatrix = new Matrix4().makeRotationY(0.37).setPosition(1.1, 0, -2.3)

  const candidates = [
    makeCandidate('s0', g, material, new Matrix4().makeTranslation(0, 0, 0)),
    makeCandidate('s1', g, material, new Matrix4().makeTranslation(2, 0, 0)),
    makeCandidate('s2', g, material, fractionalMatrix),
  ]
  store.join(candidates, 2)

  const inst = root.children[0] as InstancedMesh
  const rangeSpy = spyOn(inst.instanceMatrix, 'addUpdateRange')

  // Tail release + rejoin with the exact same fractional matrix stays on the same InstancedMesh with 0 GPU uploads.
  store.release('s2')
  store.flushReleases()
  expect(inst.count).toBe(2)
  store.join([candidates[2]!], 2)
  expect(root.children[0]).toBe(inst)
  expect(inst.count).toBe(3)
  expect(rangeSpy).toHaveBeenCalledTimes(0)

  // Tail visibility hide + show with the exact same fractional matrix also avoids swaps and GPU uploads.
  store.setVisibility((id) => id !== 's2')
  expect(inst.count).toBe(2)
  store.setVisibility(() => true)
  expect(root.children[0]).toBe(inst)
  expect(inst.count).toBe(3)
  expect(rangeSpy).toHaveBeenCalledTimes(0)

  // A real 1 cm move on the tail slot uploads exactly that matrix.
  store.release('s2')
  store.flushReleases()
  const movedMatrix = fractionalMatrix.clone()
  movedMatrix.elements[12] += 0.01
  store.join([makeCandidate('s2', g, material, movedMatrix)], 2)
  expect(root.children[0]).toBe(inst)
  expect(rangeSpy).toHaveBeenCalledTimes(1)
  expect(rangeSpy).toHaveBeenCalledWith(32, 16)
  expect(inst.instanceMatrix.array[44]).toBe(Math.fround(movedMatrix.elements[12]!))
  rangeSpy.mockRestore()

  store.disposeAll()
  g.dispose()
})

test('large-coordinate 1.5625 cm tail move updates the same InstancedMesh across visible and hidden rejoin', () => {
  for (const hiddenJoin of [false, true]) {
    const root = new Group()
    const material = new MeshBasicMaterial()
    const store = new NodeBatchStore(() => root)
    const g = heavyGeometry()
    const base = 100_000
    const delta = 0.015625
    const expectedX = Math.fround(base + delta)

    const c0 = makeCandidate('s0', g, material, new Matrix4().makeTranslation(0, 0, 0))
    const c1 = makeCandidate('s1', g, material, new Matrix4().makeTranslation(2, 0, 0))
    const c2 = makeCandidate('s2', g, material, new Matrix4().makeTranslation(base, 0, 0))
    store.join([c0, c1, c2], 2)

    const beforeMesh = root.children[0] as InstancedMesh
    store.release('s2')
    store.flushReleases()
    if (hiddenJoin) store.setVisibility((id) => id !== 's2')
    store.join(
      [makeCandidate('s2', g, material, new Matrix4().makeTranslation(base + delta, 0, 0))],
      2,
    )
    if (hiddenJoin) store.setVisibility(() => true)

    const afterMesh = root.children[0] as InstancedMesh
    expect(afterMesh).toBe(beforeMesh)
    expect(afterMesh.instanceMatrix.array[2 * 16 + 12]).toBe(expectedX)

    store.disposeAll()
    g.dispose()
  }
})

test('replacing interleaved position.data in place invalidates syncUnchangedNode and refits bounds', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const g = heavyGeometry()
  const raw = (g.getAttribute('position') as BufferAttribute).array as Float32Array
  const makeBuffer = (offset: number) =>
    new InterleavedBuffer(
      Float32Array.from(raw, (v, i) => v + (i % 3 === 0 ? offset : 0)),
      3,
    )
  const pos = new InterleavedBufferAttribute(makeBuffer(0), 3, 0)
  g.setAttribute('position', pos)

  const a = makeCandidate('a', g, material, new Matrix4().makeTranslation(0, 0, 0))
  const b = makeCandidate('b', g, material, new Matrix4().makeTranslation(1, 0, 0))
  store.join([a, b], 2)

  const inst = root.children[0] as InstancedMesh
  expect(store.syncUnchangedNode('a', a)).toBe('same')

  const nextData = makeBuffer(100)
  pos.data = nextData
  expect(pos.data.version).toBe(0)
  expect(store.syncUnchangedNode('a', a)).toBe('changed')
  expect(inst.boundingBox!.min.x).toBeGreaterThan(99)
  expect(inst.userData.batchPositionData).toBe(nextData)

  store.disposeAll()
  g.dispose()
})

test('instanced bounds and syncUnchangedNode reflect Float32 rounding boundaries and normalized flag toggles', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)

  // 1) Bounds reflect Float32 quantized slot transform (100000.004 -> 100000.0078125) plus rounding margin.
  const g = heavyGeometry()
  const mid = 100_000.00390625
  const c0 = makeCandidate('a', g, material, new Matrix4().makeTranslation(0, 0, 0))
  const c1 = makeCandidate('b', g, material, new Matrix4().makeTranslation(100_000.004, 0, 0))
  store.join([c0, c1], 2)

  const inst = root.children[0] as InstancedMesh
  expect(inst.instanceMatrix.array[1 * 16 + 12]).toBe(Math.fround(100_000.004))
  // Local radius is 0.5 -> quantized center + radius = 100000.5078125 plus margin > 100000.508.
  expect(inst.boundingBox!.max.x).toBeGreaterThan(100_000.508)

  // 2) syncUnchangedNode detects a sub-1e-10 edit that crosses a Float32 rounding boundary.
  const boundaryRoot = new Group()
  const boundaryStore = new NodeBatchStore(() => boundaryRoot)
  const boundaryA = makeCandidate('ba', g, material, new Matrix4().makeTranslation(0, 0, 0))
  const boundaryB = makeCandidate(
    'bb',
    g,
    material,
    new Matrix4().makeTranslation(mid - 3e-11, 0, 0),
  )
  boundaryStore.join([boundaryA, boundaryB], 2)
  boundaryB.entries[0]!.matrixInLevel.elements[12] = mid + 3e-11
  expect(boundaryStore.syncUnchangedNode('bb', boundaryB)).toBe('changed')

  // 3) Toggling position.normalized invalidates syncUnchangedNode and updates userData stamp + bounds.
  const normRoot = new Group()
  const normStore = new NodeBatchStore(() => normRoot)
  const ng = heavyGeometry()
  const raw = (ng.getAttribute('position') as BufferAttribute).array as Float32Array
  const packed = new Int16Array((raw.length / 3) * 4)
  for (let i = 0; i < raw.length / 3; i++) {
    packed[4 * i] = Math.round(32767 * (0.6 + raw[i * 3]! * 0.2))
    packed[4 * i + 1] = Math.round(32767 * raw[i * 3 + 1]! * 0.2)
    packed[4 * i + 2] = Math.round(32767 * raw[i * 3 + 2]! * 0.2)
  }
  const nPos = new InterleavedBufferAttribute(new InterleavedBuffer(packed, 4), 3, 0, false)
  ng.setAttribute('position', nPos)
  const na = makeCandidate('na', ng, material, new Matrix4().makeTranslation(0, 0, 0))
  const nb = makeCandidate('nb', ng, material, new Matrix4().makeTranslation(-10, 0, 0))
  normStore.join([na, nb], 2)
  const normMesh = normRoot.children[0] as InstancedMesh
  expect(normMesh.boundingBox!.max.x).toBeGreaterThan(10_000)

  nPos.normalized = true
  expect(normStore.syncUnchangedNode('na', na)).toBe('changed')
  expect(normMesh.userData.batchPositionNormalized).toBe(true)
  expect(normMesh.boundingBox!.max.x).toBeLessThan(2)

  store.disposeAll()
  boundaryStore.disposeAll()
  normStore.disposeAll()
  g.dispose()
  ng.dispose()
})

test('instanced slot bounds cover Float32 cancellation error when rotation cancels large local coordinates', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const g = new PlaneGeometry(0.0625, 0.0625, 20, 20)
  g.rotateX(Math.PI / 2)
  g.translate(100_004, 100_004, 0)

  const rotation = new Matrix4()
    .makeRotationX(Math.PI / 2)
    .multiply(new Matrix4().makeRotationZ(Math.PI / 4))
  store.join(
    [
      makeCandidate('r0', g, material, rotation.clone()),
      makeCandidate('r1', g, material, rotation.clone()),
    ],
    2,
  )

  const inst = root.children[0] as InstancedMesh
  expect(inst.boundingBox!.max.x).toBeGreaterThan(0.02625)

  store.disposeAll()
  g.dispose()
})

test('hidden tail slot with sub-1e-10 rotation updates the GPU matrix in place on rejoin and show', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const g = new PlaneGeometry(0.03125, 0.0625, 20, 20)
  g.translate(0, 0, 100_004)

  const c0 = makeCandidate('t0', g, material, new Matrix4().makeTranslation(-10, 0, 0))
  const c1 = makeCandidate('t1', g, material, new Matrix4())
  store.join([c0, c1], 2)

  const meshBefore = root.children[0] as InstancedMesh
  store.release('t1')
  store.flushReleases()
  store.setVisibility((id) => id !== 't1')

  const rotated = new Matrix4().makeRotationY(-8e-11)
  store.join([makeCandidate('t1', g, material, rotated)], 2)
  store.setVisibility(() => true)

  const meshAfter = root.children[0] as InstancedMesh
  expect(meshAfter).toBe(meshBefore)
  expect(meshAfter.instanceMatrix.array[16 + 8]).toBe(Math.fround(rotated.elements[8]!))
  expect(meshAfter.instanceMatrix.array[16 + 8]).not.toBe(0)

  store.disposeAll()
  g.dispose()
})

test('disposed instanced batch stays hidden and unreplaced through release and setVisibility before pruneDetached', () => {
  const root = new Group()
  const material = new MeshBasicMaterial()
  const store = new NodeBatchStore(() => root)
  const shared = heavyGeometry()

  store.join(
    [
      makeCandidate('a', shared, material, new Matrix4().makeTranslation(0, 0, 0)),
      makeCandidate('b', shared, material, new Matrix4().makeTranslation(2, 0, 0)),
      makeCandidate('c', shared, material, new Matrix4().makeTranslation(4, 0, 0)),
    ],
    2,
  )
  const activeBatch = root.children[0] as InstancedMesh
  store.setVisibility((id) => id !== 'a')
  expect(activeBatch.visible).toBe(true)

  shared.dispose()
  expect(activeBatch.visible).toBe(false)

  store.release('b')
  store.flushReleases()
  expect(activeBatch.visible).toBe(false)
  expect(root.children).toEqual([activeBatch])

  store.setVisibility(() => true)
  expect(activeBatch.visible).toBe(false)
  expect(root.children).toEqual([activeBatch])

  expect(store.pruneDetached()).toEqual(new Set(['a', 'c']))
  expect(root.children).toHaveLength(0)

  store.disposeAll()
})
