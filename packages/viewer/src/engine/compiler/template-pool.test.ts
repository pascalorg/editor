import { expect, test } from 'bun:test'
import {
  Box3,
  BoxGeometry,
  Frustum,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  OrthographicCamera,
  Raycaster,
  StaticDrawUsage,
  Vector3,
} from 'three'
import { classifyStaticPart } from './part-policy'
import { createTemplateBatch, rebindTemplateBatch } from './template-batch'
import {
  buildDrawLists,
  compileTemplateParts,
  createTemplateDrawGate,
  resolveHit,
} from './template-pool'
import type { TemplateOccurrence, TemplatePart } from './types'

const part: TemplatePart = {
  key: 'frame',
  shapeKey: 'box',
  materialKey: 'paint',
  localMatrix: new Matrix4().makeTranslation(1, 0, 0).elements,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
  ranges: [
    { start: 0, count: 18, nodeId: 'a', address: 'a/panel', partId: 'panel' },
    { start: 18, count: 18, nodeId: 'b', address: 'b/trim', partId: 'trim' },
  ],
  passMask: 3,
  layerMask: 1,
  receiveShadow: true,
  renderOrder: 0,
  tier: 0,
}
const view = { key: 'eye', passMask: 1 }
const plan = { epoch: 1, viewKey: 'eye' }
const placement = (i: number): TemplateOccurrence => ({
  levelId: `physical-${i}`,
  worldMatrix: new Matrix4().makeTranslation(0, i * 3, 0).elements,
})
const snapshot = (occurrences: readonly TemplateOccurrence[]) => ({
  buildingId: 'building',
  prototypeId: 'prototype',
  parts: [part],
  occurrences,
})
// The packet is a single draw. Check the actual transformed instance bounds
// against each camera, including clipped placements in the same GPU packet.
function visibleInstances(mesh: InstancedMesh, camera: OrthographicCamera) {
  mesh.updateMatrixWorld()
  camera.updateMatrixWorld()
  const frustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  )
  if (!frustum.intersectsObject(mesh)) return []
  const visible: number[] = []
  const world = new Matrix4()
  const box = new Box3()
  for (let i = 0; i < mesh.count; i++) {
    mesh.getMatrixAt(i, world).premultiply(mesh.matrixWorld)
    if (frustum.intersectsBox(box.copy(mesh.geometry.boundingBox!).applyMatrix4(world)))
      visible.push(i)
  }
  return visible
}

test.each([1, 2, 9, 18, 21, 22])(
  '%i placements use one WebGPU run and one vertex payload with independent camera culling',
  (count) => {
    const source = new BoxGeometry()
    const material = new MeshBasicMaterial()
    const patch = compileTemplateParts(
      snapshot(Array.from({ length: count }, (_, i) => placement(i))),
      1,
    )
    const list = buildDrawLists(view, plan, patch)
    expect(list.pools).toHaveLength(1)
    const pool = list.pools[0]!
    expect(pool.slots.every((record) => record.part === patch.parts[0])).toBe(true)
    const mesh = createTemplateBatch(pool, source, material, new Matrix4())
    try {
      expect(mesh.geometry.attributes.position!.count).toBe(source.attributes.position!.count)
      expect(mesh.geometry.index!.count).toBe(source.index!.count)
      const all = new OrthographicCamera(-3, 3, 80, -3, 0.1, 50)
      const near = new OrthographicCamera(-3, 3, 1, -1, 0.1, 50)
      all.position.z = near.position.z = 5
      expect(mesh).toBeInstanceOf(InstancedMesh)
      expect(mesh.frustumCulled).toBe(true)
      expect(mesh.instanceMatrix.usage).toBe(StaticDrawUsage)
      const version = mesh.instanceMatrix.version
      const every = Array.from({ length: count }, (_, i) => i)
      expect(visibleInstances(mesh, all)).toEqual(every)
      expect(visibleInstances(mesh, near)).toEqual([0])
      expect(visibleInstances(mesh, all)).toEqual(every)
      expect(mesh.count).toBe(count)
      expect(mesh.instanceMatrix.version).toBe(version)
      const hit = new Raycaster(
        new Vector3(1, (count - 1) * 3, 5),
        new Vector3(0, 0, -1),
      ).intersectObject(mesh)[0]!
      expect(hit).toMatchObject({
        instanceId: count - 1,
        semantic: { levelId: `physical-${count - 1}`, nodeId: 'b', partId: 'trim' },
      })
      expect(resolveHit(2, pool, count - 1, hit.faceIndex!)).toBeUndefined()
    } finally {
      mesh.dispose()
      source.dispose()
      material.dispose()
    }
  },
)

test('a reflected placement uses a flipped draw object with positive instance matrices and front-face picks', () => {
  const parent = new Matrix4().makeTranslation(4, 3, -2)
  const mirror = new Matrix4().makeScale(-2, 1, 1).premultiply(parent)
  const patch = compileTemplateParts(
    snapshot([{ levelId: 'm', worldMatrix: mirror.elements }, placement(1)]),
    1,
  )
  const list = buildDrawLists(view, plan, patch)
  expect(list.pools).toHaveLength(2)
  const source = new BoxGeometry()
  const material = new MeshBasicMaterial()
  const mesh = createTemplateBatch(list.pools[0]!, source, material, parent)
  try {
    mesh.matrixWorld.multiplyMatrices(parent, mesh.matrix)
    const matrix = mesh.getMatrixAt(0, new Matrix4())
    expect(matrix.determinant()).toBeGreaterThan(0)
    expect(mesh.matrixWorld.determinant()).toBeLessThan(0)
    expect(patch.records[0]!.bounds).toEqual([1, 2.5, -2.5, 3, 3.5, -1.5])
    const hit = new Raycaster(new Vector3(2, 3, 1), new Vector3(0, 0, -1)).intersectObject(mesh)[0]!
    expect(hit.distance).toBeCloseTo(2.5)
    expect(hit).toMatchObject({ semantic: { levelId: 'm', nodeId: 'b' } })
  } finally {
    mesh.dispose()
    source.dispose()
    material.dispose()
  }
})

test('capacity, clips, reordered slots, private overrides and failed publication keep independent pick maps', () => {
  const base = snapshot([placement(0), placement(1), placement(2)])
  const first = compileTemplateParts(base, 1)
  const all = buildDrawLists(view, plan, first, 2)
  expect(all.pools.map((pool) => pool.slots.length)).toEqual([2, 1])
  const clipped = buildDrawLists(
    { ...view, planes: [[0, 1, 0, -1]] },
    { ...plan, visible: new Set([0, 2]) },
    first,
  )
  expect(resolveHit(1, clipped.pools[0]!, 0, 6)).toMatchObject({
    levelId: 'physical-2',
    nodeId: 'b',
    faceIndex: 0,
  })
  expect(resolveHit(1, all.pools[0]!, 0, 5)).toMatchObject({
    levelId: 'physical-0',
    nodeId: 'a',
    faceIndex: 5,
  })
  const next = compileTemplateParts(
    snapshot([
      placement(2),
      { ...placement(1), overrides: { frame: { ...part, materialKey: 'private' } } },
      { ...placement(0), overrides: { frame: null } },
    ]),
    2,
  )
  expect(
    buildDrawLists(view, { ...plan, epoch: 2 }, next).pools.map(
      (pool) => pool.slots[0]!.part.materialKey,
    ),
  ).toEqual(['paint', 'private'])
  expect(() => buildDrawLists(view, plan, next)).toThrow('Stale')
  expect(() => compileTemplateParts(snapshot([placement(0), placement(0)]), 3)).toThrow('Duplicate')
  expect(resolveHit(1, all.pools[0]!, 1, 0)?.levelId).toBe('physical-1')
  const stamp = { epoch: 'doc', sequence: 1, generation: 2 }
  const scoped = compileTemplateParts(base, stamp)
  expect(() => buildDrawLists(view, { ...plan, document: 'doc', generation: 1 }, scoped)).toThrow(
    'Stale',
  )
  expect(
    buildDrawLists(view, { ...plan, document: 'doc', generation: 2 }, scoped).pools,
  ).toHaveLength(1)
})

test('the effective draw range excludes unused glass and rejects overlapping, unaligned and unresolved groups', () => {
  const descriptor = {
    elements: 12,
    materials: [{ key: 'opaque' }, { key: 'glass', transparent: true }],
    groups: [
      { start: 0, count: 6, materialIndex: 0 },
      { start: 6, count: 6, materialIndex: 1 },
    ],
  }
  expect(classifyStaticPart(descriptor)).toEqual({ owner: 'live', reason: 'sorted' })
  expect(classifyStaticPart({ ...descriptor, drawRange: { start: 3, count: 3 } })).toEqual({
    owner: 'static',
    passMask: 1,
    ranges: [{ start: 3, count: 3, materialIndex: 0 }],
  })
  for (const group of [
    { start: 3, count: 3 },
    { start: 7, count: 3 },
    { start: 9, count: 6 },
    { start: 6, count: 6, materialIndex: 2 },
  ])
    expect(
      classifyStaticPart({ ...descriptor, groups: [descriptor.groups[0]!, group] }).owner,
    ).toBe('live')
  for (const flag of ['animated', 'clipped', 'deforming', 'interactive', 'callbacks'])
    expect(
      classifyStaticPart({ elements: 3, materials: [{ key: 'solid' }], [flag]: true }).owner,
    ).toBe('live')
})

test('world-space room lighting shares a run without losing per-slot identity or pass boundaries', () => {
  const patch = compileTemplateParts(
    {
      ...snapshot([placement(0), placement(1)]),
      parts: [
        { ...part, room: 'north' },
        {
          ...part,
          room: 'south',
          key: 'other',
          ranges: [{ ...part.ranges[0]!, nodeId: 'south-panel' }],
        },
        { ...part, key: 'coarse', tier: 1 },
        { ...part, key: 'eye-only', passMask: 1 },
        { ...part, key: 'glass-order', renderOrder: 1 },
      ],
    },
    1,
  )
  const { pools } = buildDrawLists(view, plan, patch)
  expect(pools).toHaveLength(4)
  const pool = pools.find((p) => p.slots.length === 4)!
  const source = new BoxGeometry()
  const material = new MeshBasicMaterial()
  const mesh = createTemplateBatch(pool, source, material, new Matrix4())
  try {
    const camera = new OrthographicCamera(-3, 3, 8, -3, 0.1, 50)
    camera.position.z = 5
    expect(visibleInstances(mesh, camera)).toEqual([0, 1, 2, 3])
    for (const [i, slot] of pool.slots.entries()) {
      if (slot.part.room === 'north') mesh.setVisibleAt(i, false)
      else
        expect(resolveHit(1, pool, i, 0)).toMatchObject({
          nodeId: 'south-panel',
          levelId: slot.levelId,
        })
    }
    expect(mesh.count).toBe(2)
    expect(visibleInstances(mesh, camera)).toEqual([0, 1])
  } finally {
    mesh.dispose()
    source.dispose()
    material.dispose()
  }
})

test('compatible rooms share runs while geometry, pass, material, layer, tier, order and winding remain separate', () => {
  const variants: Partial<TemplatePart>[] = [
    { room: 'atrium' },
    { room: 'suite' },
    { shapeKey: 'rail' },
    { passMask: 1 },
    { materialKey: 'brass' },
    { layerMask: 2 },
    { tier: 1 },
    { renderOrder: 2 },
    { receiveShadow: false },
  ]
  const parts = variants.map((variant, i) => ({ ...part, key: `part-${i}`, ...variant }))
  const reflected = { ...placement(2), worldMatrix: new Matrix4().makeScale(-1, 1, 1).elements }
  const patch = compileTemplateParts(
    { ...snapshot([placement(0), placement(1), reflected]), parts },
    1,
  )
  const { pools } = buildDrawLists(view, plan, patch)
  expect(pools).toHaveLength(16)
  expect(pools.filter((p) => p.slots.some((r) => r.part.room)).map((p) => p.slots.length)).toEqual([
    4, 2,
  ])
  for (const pool of pools) expect(new Set(pool.slots.map((r) => r.mirrored)).size).toBe(1)
})

test('dense gates keep logical ids stable through arbitrary compaction, picks and a hidden rebind', () => {
  const shape = new BoxGeometry()
  const paint = new MeshBasicMaterial()
  const build = (epoch: number, offset: number) => {
    const patch = compileTemplateParts(
      {
        ...snapshot([placement(0)]),
        parts: Array.from({ length: 21 }, (_, id) => ({
          ...part,
          key: String(id),
          localMatrix: new Matrix4().makeTranslation(id * 2, offset, 0).elements,
          ranges: [
            { start: 0, count: 36, nodeId: `chair${id}`, address: `suite/${id}`, partId: 'seat' },
          ],
        })),
      },
      epoch,
    )
    return buildDrawLists(view, { ...plan, epoch }, patch).pools[0]!
  }
  const mesh = createTemplateBatch(build(1, 0), shape, paint, new Matrix4(), true)
  const buffer = mesh.instanceMatrix
  const shown = new Set(Array.from({ length: 21 }, (_, i) => i))
  const changes: boolean[] = []
  const gate = createTemplateDrawGate(mesh, (visible) => changes.push(visible))
  const matrix = new Matrix4()
  let y = 0
  const check = (id: number, visible: boolean) => {
    expect(gate(id, visible)).toBe(shown.has(id) !== visible)
    if (visible) shown.add(id)
    else shown.delete(id)
    expect(mesh.count).toBe(shown.size)
    expect(mesh.instanceMatrix).toBe(buffer)
    expect(mesh.instanceMatrix.array).toBe(buffer.array)
    const seen = new Set<number>()
    for (let i = 0; i < 21; i++) {
      mesh.getMatrixAt(i, matrix)
      expect(matrix.determinant()).toBeGreaterThan(0)
      const owner = matrix.elements[12] / 2
      expect(matrix.elements[13]).toBe(y)
      expect(mesh.getVisibleAt(owner)).toBe(i < mesh.count)
      expect(mesh.userData.nodeIds[i]).toBe(`chair${owner}`)
      expect(mesh.userData.subIds[i]).toBe(`suite/${owner}`)
      if (i < mesh.count) seen.add(owner)
    }
    expect(seen).toEqual(shown)
    const hit = new Raycaster(new Vector3(id * 2, y, 3), new Vector3(0, 0, -1)).intersectObject(
      mesh,
    )[0]
    if (visible) {
      expect(hit).toMatchObject({ semantic: { nodeId: `chair${id}`, address: `suite/${id}` } })
      expect(mesh.userData.subIds[hit!.instanceId!]).toBe(`suite/${id}`)
    } else expect(hit).toBeUndefined()
  }
  try {
    mesh.updateMatrixWorld()
    for (let i = 0; i < 21; i++) check((i * 11) % 21, false)
    check(0, false)
    y = 4
    rebindTemplateBatch(mesh, build(2, y), new Matrix4())
    for (let i = 0; i < 21; i++) check((i * 5) % 21, true)
    expect(changes).toEqual([true, false, true])
    expect(mesh.userData.nodeIds).toEqual(Array.from({ length: 21 }, (_, i) => `chair${i}`))
    // Simulate the frozen scene used by renderWithSceneMatrices for a nested pass.
    mesh.matrixWorldAutoUpdate = false
    for (let i = 0; i < 13; i++) check(i, false)
    const prefix = buffer.array.slice(0, mesh.count * 16)
    for (let i = 0; i < 13; i++) {
      check(i, true)
      expect(buffer.array.slice(0, prefix.length)).toEqual(prefix)
    }
  } finally {
    mesh.dispose()
    shape.dispose()
    paint.dispose()
  }
})
