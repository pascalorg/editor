import { expect, test } from 'bun:test'
import { sceneRegistry } from '@pascal-app/core'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  ArrayCamera,
  BatchedMesh,
  BoxGeometry,
  BufferGeometry,
  DirectionalLight,
  Group,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  MeshStandardMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector3,
} from 'three'
import {
  getShadowSceneRevision,
  registerSunSweep,
  renderWithSceneMatrices,
} from '../../lib/scene-matrices'
import {
  readShadowCacheStats,
  requestShadowUpdate,
  SHADOW_SETTLE_FRAMES,
} from '../../lib/shadow-cache'
import { COMPILER_CELL_SIZE } from './cell-grid'
import { buildPageWorkerResult } from './page-worker'
import { RenderCompiler } from './render-compiler'
import { createTemplateBatch, geometryUploadBytes } from './template-batch'
import { buildDrawLists, compileTemplateParts, createTemplateDrawGate } from './template-pool'
import type { CompilerPrimitive } from './types'

const revision = { epoch: 'test', sequence: 1 }
const material = new MeshStandardMaterial()
const box = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: box.attributes.position!.array as Float32Array,
  normals: box.attributes.normal!.array as Float32Array,
  indices: box.index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
  castShadow: true,
}
function entry(index: number, x = index * 2): CompilerPrimitive {
  const address = `element_table#row_${index}/body`
  return {
    key: address,
    address,
    nodeId: 'element_table',
    storeyId: 'level_a',
    part,
    geometryHash: 'box',
    material,
    matrix: new Matrix4().makeTranslation(x, 0, 0),
  }
}
function compiler() {
  const compiler = new RenderCompiler(new Group())
  compiler.onShadowsChanged = requestShadowUpdate
  compiler.connectRegistry(sceneRegistry)
  compiler.expectRevision(revision)
  return compiler
}

test('compacting a page keeps picking and outline proxies for both fixed and shifted slots', () => {
  const c = compiler()
  try {
    const first = entry(0),
      middle = entry(1),
      last = entry(2)
    c.apply({ revision, upsert: [first, middle, last] })
    const pageId = c.identity.slots.get(first.key)!.pageId
    const firstProxy = c.outline(first.address)[0]!
    const lastProxy = c.outline(last.address)[0]!
    c.apply({ revision, remove: [middle.key], upsert: [] })
    expect(c.identity.fromGpu(pageId, 0)?.proxy).toBe(firstProxy)
    expect(c.identity.fromGpu(pageId, 1)?.proxy).toBe(lastProxy)
    expect(c.identity.fromGpu(pageId, 2)).toBeUndefined()
    expect(c.identity.addresses.has(middle.address)).toBe(false)
    expect(c.outline(last.address)).toEqual([lastProxy])
  } finally {
    c.clear()
  }
})

test('custom layer picking follows the visible node even when its page stays on layer zero', () => {
  const c = compiler()
  try {
    const first = entry(0)
    const second = { ...entry(1), geometryHash: 'other', nodeId: 'other' }
    c.apply({ revision, upsert: [first, second] })
    c.setVisibility('node', first.nodeId, { mask: 1 << 5 })
    const ray = new Raycaster(new Vector3(0, 0, 5), new Vector3(0, 0, -1))
    expect(c.pick(ray)).toHaveLength(0)
    ray.layers.set(5)
    expect(c.pick(ray)[0]?.object.userData.subId).toBe(first.address)
    ray.ray.origin.x = 2
    expect(c.pick(ray)).toHaveLength(0)
    ray.layers.enable(0)
    expect(c.pick(ray)[0]?.object.userData.subId).toBe(second.address)
  } finally {
    c.clear()
  }
})

test('merged slots hide with no preview and restore their original indices through layer changes', () => {
  const c = compiler()
  try {
    const first = entry(0)
    const second = { ...entry(1), geometryHash: 'other', nodeId: 'other' }
    c.apply({ revision, upsert: [first, second] })
    const page = [...c.pages.values()][0]!
    const index = page.mesh.geometry.index!
    const original = index.array.slice()
    const { start, count } = page.ranges!.get(second.key)!
    const children = page.cell.group.children
    c.setVisibility('node', second.nodeId, { visible: false })
    expect(children).toHaveLength(1)
    expect(index.array.slice(0, start)).toEqual(original.slice(0, start))
    expect(index.array.slice(start, start + count).every((n) => n === 0)).toBe(true)
    c.setVisibility('node', second.nodeId, { mask: 1 << 5 })
    expect(children).toHaveLength(1)
    c.setVisibility('node', second.nodeId, { visible: true })
    expect(children).toHaveLength(2)
    expect(children[1]!.layers.mask).toBe(1 << 5)
    c.setVisibility('node', second.nodeId, { visible: false })
    expect(children).toHaveLength(1)
    c.setVisibility('node', second.nodeId, { visible: true, mask: 0 })
    expect(children).toHaveLength(1)
    expect(index.array.slice(start, start + count).every((n) => n === 0)).toBe(true)
    c.setVisibility('node', second.nodeId, { mask: 1 })
    expect(children).toHaveLength(1)
    expect(index.array).toEqual(original)
  } finally {
    c.clear()
  }
})

test('cullCellsForCamera hides off-frustum cells, restoreCells restores them, and BatchedMesh gets local boundingBox', () => {
  const c = compiler()
  try {
    c.apply({
      revision,
      upsert: [
        entry(0, 2),
        {
          ...entry(1, 2 + COMPILER_CELL_SIZE * 2),
          key: 'element_table#far_1/body',
          address: 'element_table#far_1/body',
        },
      ],
    })
    for (const page of c.pages.values()) {
      if (page.mesh instanceof BatchedMesh) {
        expect(page.mesh.boundingBox).not.toBeNull()
        expect(page.mesh.boundingBox!.isEmpty()).toBe(false)
      }
    }
    const cam = new OrthographicCamera(-20, 20, 20, -20, 0.1, 100)
    cam.position.set(2, 0, 20)
    cam.lookAt(2, 0, 0)
    cam.updateMatrixWorld()

    const hidden = c.cullCellsForCamera(cam)
    expect(hidden.length).toBe(1)
    expect(hidden[0]!.visible).toBe(false)
    const visibleCells = [...c.cells.values()].filter((cell) => cell.group.visible)
    expect(visibleCells.length).toBe(1)

    c.restoreCells(hidden)
    for (const cell of c.cells.values()) expect(cell.group.visible).toBe(true)
  } finally {
    c.clear()
  }
})

test('opaque repeated BatchedMesh pages disable sortObjects, cull only large pages, and group by geometryHash', () => {
  const c = compiler()
  const boxBGeo = new BoxGeometry(2, 1, 1)
  const partB: PlainMeshPart = {
    partId: 'box-b',
    materialSlot: 'body',
    positions: boxBGeo.attributes.position!.array as Float32Array,
    normals: boxBGeo.attributes.normal!.array as Float32Array,
    indices: boxBGeo.index!.array as Uint16Array,
    bounds: [-1, -0.5, -0.5, 1, 0.5, 0.5],
    castShadow: true,
  }
  const makeRepeated = (index: number, storeyId: string, shape: 'a' | 'b'): CompilerPrimitive => ({
    key: `${storeyId}#${index}/body`,
    address: `${storeyId}#${index}/body`,
    nodeId: `${storeyId}_${index}`,
    storeyId,
    part: shape === 'a' ? part : partB,
    geometryHash: shape === 'a' ? 'geo-a' : 'geo-b',
    material,
    repeated: true,
    matrix: new Matrix4().makeTranslation(index * 2, 0, 0),
  })

  try {
    c.apply({
      revision,
      upsert: [
        // 4 instances (interleaved shapes): perObjectFrustumCulled must be false
        makeRepeated(0, 'small', 'a'),
        makeRepeated(1, 'small', 'b'),
        makeRepeated(2, 'small', 'a'),
        makeRepeated(3, 'small', 'b'),
        // 32 instances (interleaved shapes): perObjectFrustumCulled must be true
        makeRepeated(0, 'large', 'a'),
        makeRepeated(1, 'large', 'b'),
        makeRepeated(2, 'large', 'a'),
        makeRepeated(3, 'large', 'b'),
        ...Array.from({ length: 28 }, (_, i) => makeRepeated(i + 4, 'large', 'a')),
      ],
    })

    const pagesByStorey = new Map<string, BatchedMesh>()
    for (const page of c.pages.values()) {
      expect(page.mesh).toBeInstanceOf(BatchedMesh)
      const first = page.entries.values().next().value!
      pagesByStorey.set(first.storeyId, page.mesh as BatchedMesh)
    }

    const smallBatch = pagesByStorey.get('small')!
    const largeBatch = pagesByStorey.get('large')!
    expect(smallBatch.sortObjects).toBe(false)
    expect(smallBatch.perObjectFrustumCulled).toBe(false)
    expect(largeBatch.sortObjects).toBe(false)
    expect(largeBatch.perObjectFrustumCulled).toBe(true)

    // Interleaved geo-a / geo-b entries must be grouped contiguously so slot IDs match GPU order.
    expect(smallBatch.userData.subIds).toEqual([
      'small#0/body',
      'small#2/body',
      'small#1/body',
      'small#3/body',
    ])
    expect(largeBatch.userData.subIds).toEqual([
      'large#0/body',
      'large#2/body',
      ...Array.from({ length: 28 }, (_, i) => `large#${i + 4}/body`),
      'large#1/body',
      'large#3/body',
    ])

    const expectedX: Record<string, number> = {
      'large#0/body': 0,
      'large#1/body': 2,
      'large#2/body': 4,
      'large#3/body': 6,
      'large#4/body': 8,
    }
    const probeMatrix = new Matrix4()
    for (const [address, x] of Object.entries(expectedX)) {
      const slot = c.identity.slots.get(address)!
      expect(largeBatch.userData.subIds[slot.instanceId]).toBe(address)
      expect(largeBatch.userData.nodeIds[slot.instanceId]).toBe(slot.primitive.nodeId)
      largeBatch.getMatrixAt(slot.instanceId, probeMatrix)
      expect(probeMatrix.elements[12]).toBeCloseTo(x, 5)
    }

    c.setVisibility('node', 'large_2', { visible: false })
    c.syncFrames(new Set(['large']))
    const hiddenSlot = c.identity.slots.get('large#2/body')!
    expect(largeBatch.getVisibleAt(hiddenSlot.instanceId)).toBe(false)
    expect(largeBatch.getVisibleAt(c.identity.slots.get('large#1/body')!.instanceId)).toBe(true)
  } finally {
    boxBGeo.dispose()
    c.clear()
  }
})

test('compiled cells in either eye survive both render paths, and pass visibility is restored', () => {
  const c = compiler()
  const x = COMPILER_CELL_SIZE + 10
  c.apply({ revision, upsert: [entry(0, x), entry(1, x + 2 * COMPILER_CELL_SIZE)] })
  c.root.updateMatrixWorld(true)
  const eye = new PerspectiveCamera(50, 1, 0.1, 100)
  eye.position.set(x, 0, 10)
  const other = eye.clone()
  other.position.x = -x
  eye.updateMatrixWorld()
  other.updateMatrixWorld()
  const camera = new ArrayCamera([other, eye])
  const cells = [...c.cells.values()].map((cell) => cell.group)
  const hidden = c.cullCellsForCamera(camera)
  expect(cells.map((cell) => cell.visible)).toEqual([true, false])
  c.restoreCells(hidden)
  c.renderCulled(camera, [], () => expect(cells.map((cell) => cell.visible)).toEqual([true, false]))
  expect(cells.every((cell) => cell.visible)).toBe(true)
  c.clear()
})

test('moving and restoring a batch slot updates its page-local box and sphere', () => {
  const c = compiler()
  const x = COMPILER_CELL_SIZE + 5
  c.apply({ revision, upsert: [entry(0, x), entry(1, x + 1)] })
  const mesh = [...c.pages.values()][0]!.mesh as BatchedMesh
  const original = mesh.boundingBox!.clone()
  c.preview(entry(0).key, new Matrix4().makeTranslation(x + 30, 0, 0))
  const corner = new Vector3(35.5, 0.5, 0.5)
  expect(mesh.boundingBox!.containsPoint(corner)).toBe(true)
  expect(mesh.boundingSphere!.distanceToPoint(corner)).toBeLessThan(1e-12)
  c.preview(entry(0).key, null)
  expect(mesh.boundingBox!.equals(original)).toBe(true)
  c.clear()
})

test('glass merges only consecutive co-material slots at equal sort depth and render order', () => {
  const c = compiler()
  const glass = material.clone()
  glass.transparent = true
  const pane = (i: number, x: number, order: number) => ({
    ...entry(i, x),
    material: glass,
    part: { ...part, renderOrder: order },
  })
  const transmission = Object.assign(material.clone(), { transmissionNode: { isNode: true } })
  c.apply({
    revision,
    upsert: [
      pane(0, 1, 3),
      pane(1, 1, 3),
      pane(2, 2, 3),
      pane(3, 1, 5),
      { ...entry(4, 1), material: transmission },
      { ...entry(5, 1), material: transmission },
    ],
  })
  const pages = [...c.pages.values()]
  expect(pages.map((page) => page.entries.size)).toEqual([2, 1, 1, 1, 1])
  expect(pages[0]!.mesh.geometry.boundingSphere!.center.x).toBe(1)
  expect(pages[0]!.mesh.renderOrder).toBe(3)
  expect(pages[4]!.mesh.userData.compilerMerged).toBe(false)
  c.clear()
  glass.dispose()
  transmission.dispose()
})

test('a tier-only publication compares caster geometry before suppressing a shadow update', () => {
  const c = compiler()
  const original = entry(0)
  c.apply({ revision, upsert: [original] })
  c.takeShadowChange()
  c.apply({ revision, tierOnly: true, upsert: [{ ...original, visualLevel: 1 }] })
  expect(c.takeShadowChange()).toBe(false)
  c.apply({
    revision,
    tierOnly: true,
    upsert: [{ ...original, visualLevel: 2, geometryHash: 'coarse' }],
  })
  expect(c.takeShadowChange()).toBe(true)
  c.clear()
})

test('removing the first repeated instance keeps every shifted GPU pick mapped to its own address', () => {
  const c = compiler()
  const entries = [entry(0), entry(1), entry(2), entry(3)]
  c.apply({ revision, upsert: entries })
  const page = c.identity.slots.get(entries[0]!.key)!.pageId
  c.apply({ revision, remove: [entries[0]!.key], upsert: [] })
  for (const [i, e] of entries.slice(1).entries())
    expect(c.identity.fromGpu(page, i)?.primitive.address).toBe(e.address)
  c.clear()
})

test('padded authored bounds cannot group transparent slots whose actual sort centers differ', () => {
  const c = compiler()
  const glass = material.clone()
  glass.transparent = true
  const shifted = part.positions.slice()
  for (let i = 0; i < shifted.length; i += 3) shifted[i] = shifted[i]! + 2
  const padded = { ...part, bounds: [-10, -10, -10, 10, 10, 10] as typeof part.bounds }
  c.apply({
    revision,
    upsert: [
      { ...entry(0, 0), material: glass, part: padded },
      {
        ...entry(1, 0),
        material: glass,
        part: { ...padded, positions: shifted },
        geometryHash: 'offset',
      },
    ],
  })
  expect(c.pages.size).toBe(2)
  c.clear()
  glass.dispose()
})

test('negative-determinant instances preserve outward CCW winding in BatchedMesh, override previews, and placement updates', () => {
  const c = compiler()
  const paint = material.clone()
  try {
    const positive = entry(0, 0)
    const mirrored = {
      ...entry(1, 4),
      matrix: new Matrix4().makeTranslation(4, 0, 0).multiply(new Matrix4().makeScale(-1, 1, 1)),
    }

    c.apply({ revision, upsert: [positive, mirrored] })
    expect(c.pages.size).toBe(1)

    const slotPos = c.identity.slots.get(positive.key)!
    const slotMir = c.identity.slots.get(mirrored.key)!
    const batch = c.pages.get(slotPos.pageId)!.mesh as BatchedMesh
    expect(batch).toBeInstanceOf(BatchedMesh)

    const assertOutwardWinding = (
      geometry: BatchedMesh['geometry'],
      start: number,
      count: number,
      instanceMatrix: Matrix4,
      expectedPositive: boolean,
    ) => {
      const posAttr = geometry.getAttribute('position')
      const idx = geometry.getIndex()!
      const detSign = instanceMatrix.determinant() < 0 ? -1 : 1
      const v0 = new Vector3()
      const v1 = new Vector3()
      const v2 = new Vector3()
      const center = new Vector3()
      const e1 = new Vector3()
      const e2 = new Vector3()
      const faceNormal = new Vector3()
      const origin = new Vector3().setFromMatrixPosition(instanceMatrix)
      for (let i = start; i + 2 < start + count; i += 3) {
        const a = idx.getX(i)
        const b = idx.getX(i + 1)
        const cIdx = idx.getX(i + 2)
        v0.fromBufferAttribute(posAttr, a).applyMatrix4(instanceMatrix)
        v1.fromBufferAttribute(posAttr, b).applyMatrix4(instanceMatrix)
        v2.fromBufferAttribute(posAttr, cIdx).applyMatrix4(instanceMatrix)
        center
          .copy(v0)
          .add(v1)
          .add(v2)
          .multiplyScalar(1 / 3)
          .sub(origin)
        e1.subVectors(v1, v0)
        e2.subVectors(v2, v0)
        faceNormal.crossVectors(e1, e2)
        expect(detSign).toBe(expectedPositive ? 1 : -1)
        expect(faceNormal.dot(center)).toBeGreaterThan(0)
      }
    }

    const posRange = batch.getGeometryRangeAt(
      (batch as unknown as { _instanceInfo: Array<{ geometryIndex: number }> })._instanceInfo[
        slotPos.instanceId
      ]!.geometryIndex,
    )
    const mirRange = batch.getGeometryRangeAt(
      (batch as unknown as { _instanceInfo: Array<{ geometryIndex: number }> })._instanceInfo[
        slotMir.instanceId
      ]!.geometryIndex,
    )
    expect(posRange.start).not.toBe(mirRange.start)

    const posMat = new Matrix4()
    const mirMat = new Matrix4()
    batch.getMatrixAt(slotPos.instanceId, posMat)
    batch.getMatrixAt(slotMir.instanceId, mirMat)
    assertOutwardWinding(batch.geometry, posRange.start, posRange.count, posMat, true)
    assertOutwardWinding(batch.geometry, mirRange.start, mirRange.count, mirMat, false)

    // Override preview on a mirrored slot uses a plain Mesh whose own matrix carries the
    // negative determinant, so its geometry stays unmirrored (Three flips winding once).
    c.setOverride(mirrored.address, paint)
    const previewMesh = c.pages
      .get(slotMir.pageId)!
      .cell.group.children.find((child) => child !== batch)
    expect(previewMesh).toBeDefined()
    expect(previewMesh).not.toBeInstanceOf(InstancedMesh)
    expect(previewMesh!.matrix.determinant()).toBeLessThan(0)
    expect(previewMesh!.matrixWorld.determinant()).toBeLessThan(0)
    assertOutwardWinding(
      (previewMesh as BatchedMesh).geometry,
      0,
      (previewMesh as BatchedMesh).geometry.getIndex()!.count,
      new Matrix4(),
      true,
    )
    c.setOverride(mirrored.address, null)

    // Flipping placement from det > 0 to det < 0 must rebuild rather than fast-patching wrong winding
    const flipped = {
      ...positive,
      matrix: new Matrix4().makeTranslation(0, 0, 0).multiply(new Matrix4().makeScale(-1, 1, 1)),
    }
    c.apply({ revision, upsert: [flipped] })
    const flippedSlot = c.identity.slots.get(positive.key)!
    const flippedMesh = c.pages.get(flippedSlot.pageId)!.mesh
    const flippedMat = new Matrix4()
    if (flippedMesh instanceof InstancedMesh) {
      expect(flippedMesh.matrix.determinant()).toBeLessThan(0)
      flippedMesh.getMatrixAt(flippedSlot.instanceId, flippedMat)
      assertOutwardWinding(
        flippedMesh.geometry,
        0,
        flippedMesh.geometry.getIndex()!.count,
        flippedMat,
        true,
      )
      expect(
        new Matrix4().multiplyMatrices(flippedMesh.matrix, flippedMat).determinant(),
      ).toBeLessThan(0)
    } else {
      const flippedBatch = flippedMesh as BatchedMesh
      const flippedGeoId = (
        flippedBatch as unknown as { _instanceInfo: Array<{ geometryIndex: number }> }
      )._instanceInfo[flippedSlot.instanceId]!.geometryIndex
      const flippedRange = flippedBatch.getGeometryRangeAt(flippedGeoId)
      flippedBatch.getMatrixAt(flippedSlot.instanceId, flippedMat)
      assertOutwardWinding(
        flippedBatch.geometry,
        flippedRange.start,
        flippedRange.count,
        flippedMat,
        false,
      )
    }
  } finally {
    c.clear()
    paint.dispose()
  }
})

test('regular single Mesh pages keep unmirrored geometry so Three does not double-flip winding, and rebuilds ignore transient preview handedness', () => {
  const c = compiler()
  const glass = material.clone()
  glass.transparent = true
  try {
    const mirroredGlass = {
      ...entry(0, 0),
      material: glass,
      matrix: new Matrix4().makeScale(-1, 1, 1),
    }
    const positive = entry(1, 0)
    const mirrored = {
      ...entry(2, 4),
      matrix: new Matrix4().makeTranslation(4, 0, 0).multiply(new Matrix4().makeScale(-1, 1, 1)),
    }
    c.apply({ revision, upsert: [mirroredGlass, positive, mirrored] })

    const glassSlot = c.identity.slots.get(mirroredGlass.key)!
    const glassMesh = c.pages.get(glassSlot.pageId)!.mesh
    expect(glassMesh).not.toBeInstanceOf(BatchedMesh)
    // Single-Mesh pages apply negative-det scale on mesh.matrix, so geometry stays unmirrored.
    const posAttr = glassMesh.geometry.getAttribute('position')
    const idx = glassMesh.geometry.getIndex()!
    const v0 = new Vector3()
    const v1 = new Vector3()
    const v2 = new Vector3()
    const triCenter = new Vector3()
    const face = new Vector3()
    for (let i = 0; i + 2 < idx.count; i += 3) {
      v0.fromBufferAttribute(posAttr, idx.getX(i))
      v1.fromBufferAttribute(posAttr, idx.getX(i + 1))
      v2.fromBufferAttribute(posAttr, idx.getX(i + 2))
      triCenter
        .copy(v0)
        .add(v1)
        .add(v2)
        .multiplyScalar(1 / 3)
      face.crossVectors(v1.clone().sub(v0), v2.clone().sub(v0))
      expect(face.dot(triCenter)).toBeGreaterThan(0)
    }

    // Rebuild BatchedMesh page while an opposite-handed transient preview is active on `positive`,
    // then clear the preview: committed slot must still render with outward CCW winding.
    const positiveSlot = c.identity.slots.get(positive.key)!
    const batchBefore = c.pages.get(positiveSlot.pageId)!.mesh as BatchedMesh
    c.preview(positive.key, new Matrix4().makeScale(-1, 1, 1))
    expect(batchBefore.getVisibleAt(positiveSlot.instanceId)).toBe(false)
    c.apply({
      revision,
      upsert: [
        {
          ...mirrored,
          matrix: new Matrix4()
            .makeTranslation(8, 0, 0)
            .multiply(new Matrix4().makeScale(-1, 1, 1)),
        },
      ],
    })
    const rebuiltSlot = c.identity.slots.get(positive.key)!
    const batchAfter = c.pages.get(rebuiltSlot.pageId)!.mesh as BatchedMesh
    expect(batchAfter.getVisibleAt(rebuiltSlot.instanceId)).toBe(false)
    c.preview(positive.key, null)
    expect(batchAfter.getVisibleAt(rebuiltSlot.instanceId)).toBe(true)
    const geoIdx = (batchAfter as unknown as { _instanceInfo: Array<{ geometryIndex: number }> })
      ._instanceInfo[rebuiltSlot.instanceId]!.geometryIndex
    const range = batchAfter.getGeometryRangeAt(geoIdx)
    const committedMat = new Matrix4()
    batchAfter.getMatrixAt(rebuiltSlot.instanceId, committedMat)
    expect(committedMat.determinant()).toBeGreaterThan(0)
    const bp = batchAfter.geometry.getAttribute('position')
    const bi = batchAfter.geometry.getIndex()!
    for (let i = range.start; i + 2 < range.start + range.count; i += 3) {
      v0.fromBufferAttribute(bp, bi.getX(i)).applyMatrix4(committedMat)
      v1.fromBufferAttribute(bp, bi.getX(i + 1)).applyMatrix4(committedMat)
      v2.fromBufferAttribute(bp, bi.getX(i + 2)).applyMatrix4(committedMat)
      triCenter
        .copy(v0)
        .add(v1)
        .add(v2)
        .multiplyScalar(1 / 3)
      face.crossVectors(v1.clone().sub(v0), v2.clone().sub(v0))
      expect(face.dot(triCenter)).toBeGreaterThan(0)
    }
  } finally {
    c.clear()
    glass.dispose()
  }
})

test('compiled pages separate tiled UV0 and baked UV2 and preserve both attributes', () => {
  const c = compiler()
  const uvs = box.attributes.uv!.array.slice() as Float32Array
  const uvs2 = uvs.map((v) => v * 0.25)
  const tiled = { ...entry(0), part: { ...part, uvs } }
  const baked = { ...entry(1), part: { ...part, uvs, uvs2 }, geometryHash: 'baked' }
  c.apply({ revision, upsert: [tiled, baked] })
  try {
    expect(c.pages.size).toBe(2)
    for (const item of [tiled, baked]) {
      const geometry = c.pages.get(c.identity.slots.get(item.key)!.pageId)!.mesh.geometry
      expect(geometry.getAttribute('uv').array).toEqual(uvs)
      if (item === baked) expect(geometry.getAttribute('uv2').array).toEqual(uvs2)
      else expect(geometry.hasAttribute('uv2')).toBe(false)
    }
  } finally {
    c.clear()
  }
})

test('single-shape cell batches borrow a single set of buffers until the final owner clears', () => {
  const c = compiler()
  c.apply({ revision, upsert: [entry(0), entry(1), entry(2, COMPILER_CELL_SIZE + 1)] })
  const [a, b] = [...c.pages.values()]
  expect(a!.mesh.geometry).toBe(b!.mesh.geometry)
  let disposed = 0
  b!.mesh.geometry.addEventListener('dispose', () => disposed++)
  c.apply({ revision, upsert: [], remove: [entry(2).key] })
  expect(disposed).toBe(0)
  c.clear()
  expect(disposed).toBe(1)
})

test('unique indexed and unindexed triangles share a merged page only inside one storey', () => {
  const c = compiler()
  const flat = box.toNonIndexed()
  const unindexed = {
    ...part,
    positions: flat.attributes.position!.array as Float32Array,
    normals: flat.attributes.normal!.array as Float32Array,
    indices: undefined,
  }
  c.apply({
    revision,
    upsert: [
      entry(0),
      { ...entry(1), part: unindexed, geometryHash: 'flat' },
      { ...entry(2), storeyId: 'level_b', geometryHash: 'other' },
    ],
  })
  expect(c.pages.size).toBe(2)
  const page = c.pages.get(c.identity.slots.get(entry(0).key)!.pageId)!
  expect(page.mesh.geometry.index!.count).toBe(part.indices!.length * 2)
  expect(c.identity.slots.get(entry(1).key)!.pageId).toBe(page.id)
  c.clear()
})

test.each([false, true])(
  'compact storeys spanning both axes merge small repeated shapes, worker=%s',
  async (worker) => {
    const c = compiler()
    const jobs: string[] = []
    const upsert = Array.from({ length: 8 }, (_, i) => {
      const scale = 1 + (i % 4) / 10
      const positions = part.positions.map((value) => value * scale)
      const half = scale / 2
      const p: PlainMeshPart = {
        ...part,
        positions,
        bounds: [-half, -half, -half, half, half, half],
      }
      return {
        ...entry(i),
        part: p,
        geometryHash: String(scale),
        matrix: new Matrix4().makeTranslation((i % 4) * 4 - 6, 0, i < 4 ? -2 : 2),
      }
    })
    try {
      if (worker) {
        c.workers = {
          ready: true,
          run: async (input) => {
            jobs.push(input.kind)
            return buildPageWorkerResult(input)
          },
        }
        await c.applyAsync({ revision, upsert })
        expect(jobs).toContain('merge')
      } else c.apply({ revision, upsert })
      expect(c.cells.size).toBe(1)
      expect(c.pages.size).toBe(1)
      const page = [...c.pages.values()][0]!
      expect(page.mesh.userData.compilerMerged).toBe(true)
      expect(page.mesh.geometry.index!.count).toBe(8 * part.indices!.length)
      for (const p of upsert) {
        const slot = c.identity.slots.get(p.key)!
        expect(c.identity.fromGpu(slot.pageId, slot.instanceId)?.primitive.address).toBe(p.address)
        const position = new Vector3().setFromMatrixPosition(p.matrix)
        expect(c.outline(p.address)[0]!.matrixWorld.elements).toEqual(p.matrix.elements)
        expect(page.bounds.containsPoint(position)).toBe(true)
      }
      c.apply({ revision, upsert: [entry(9, COMPILER_CELL_SIZE)] })
      expect(c.cells.size).toBe(2)
      expect(c.pages.get(page.id)).toBe(page)
      c.apply({ revision, upsert: [upsert[0]!] })
      expect(c.cells.size).toBe(2)
    } finally {
      c.clear()
    }
  },
)

test('geometry upload accounting counts each interleaved buffer once and includes reserved indices', () => {
  const mesh = new BufferGeometry()
  const data = new InterleavedBuffer(new Float32Array(6 * 5), 5)
  mesh.setAttribute('position', new InterleavedBufferAttribute(data, 3, 0))
  mesh.setAttribute('uv', new InterleavedBufferAttribute(data, 2, 3))
  expect(geometryUploadBytes(mesh)).toBe(data.array.byteLength)
  mesh.setIndex([0, 1, 2, 3, 4, 5])
  mesh.setDrawRange(0, 3)
  expect(geometryUploadBytes(mesh)).toBe(data.array.byteLength + mesh.index!.array.byteLength)
  mesh.dispose()
})

test('linked instance eye masks neither invalidate cached shadows nor leak into a nested shadow pass', () => {
  const scene = new Scene()
  const sun = new DirectionalLight()
  sun.castShadow = true
  sun.shadow.autoUpdate = false
  sun.position.z = 40
  const level = new Group()
  const proxy = new Group()
  proxy.userData.linkedLevelProxy = true
  level.add(proxy)
  const patch = compileTemplateParts(
    {
      buildingId: 'tower',
      prototypeId: 'typical',
      parts: [
        {
          key: 'seat',
          shapeKey: 'box',
          materialKey: 'paint',
          localMatrix: new Matrix4().elements,
          bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
          ranges: [{ start: 0, count: 36, nodeId: 'chair', address: 'seat', partId: 'panel' }],
          passMask: 3,
          layerMask: 1,
          receiveShadow: true,
          renderOrder: 0,
          tier: 0,
          furniture: true,
        },
      ],
      occurrences: Array.from({ length: 21 }, (_, i) => ({
        levelId: `level${i}`,
        worldMatrix: new Matrix4().makeTranslation(0, 3 * i, 0).elements,
      })),
    },
    1,
  )
  const pool = buildDrawLists(
    { key: 'resident', passMask: -1 },
    { epoch: 1, viewKey: 'resident' },
    patch,
  ).pools[0]!
  const batch = createTemplateBatch(pool, box, material, new Matrix4(), true)
  batch.userData.linkedFurnitureProxy = true
  scene.add(level, batch, sun, sun.target)
  const gate = createTemplateDrawGate(batch, (shown) => {
    batch.visible = shown
  })
  const gates = new WeakMap<Group, (open: boolean) => void>()
  const unregister = registerSunSweep(scene, sun, { isCulled: () => false }, gates)
  const draw = (check?: () => void) =>
    renderWithSceneMatrices(scene, () => {
      check?.()
      const dirty = sun.shadow.needsUpdate
      sun.shadow.needsUpdate = false
      return dirty
    })
  const pass = [null, scene, sun.shadow.camera] as unknown as Parameters<
    typeof scene.onBeforeRender
  >
  try {
    gate(20, false) // Hidden by a source edit, independent of the distance gate.
    expect(draw()).toBe(true)
    for (let i = 0; i <= SHADOW_SETTLE_FRAMES; i++) draw()
    const revision = getShadowSceneRevision(scene)
    const previous = readShadowCacheStats().invalidations
    let eye = 0
    const toggle = (open: boolean) => {
      for (let id = 0; id < 20; id++) gate(id, open || id === eye)
    }
    gates.set(level, toggle)
    for (eye = 0; eye < 20; eye++) {
      toggle(false)
      expect(batch.count).toBe(1)
      expect(batch.getMatrixAt(0, new Matrix4()).elements[13]).toBe(3 * eye)
      expect(draw()).toBe(false)
    }
    toggle(false)
    expect(batch.visible).toBe(false)
    expect(draw()).toBe(false)
    expect(getShadowSceneRevision(scene)).toBe(revision)
    expect(readShadowCacheStats().invalidations).toBe(previous)
    requestShadowUpdate()
    expect(
      draw(() => {
        scene.onBeforeRender(...pass)
        expect(batch.visible).toBe(true)
        expect(batch.count).toBe(20)
        expect(batch.getVisibleAt(20)).toBe(false)
        scene.onAfterRender(...pass)
        expect(batch.count).toBe(0)
      }),
    ).toBe(true)
    expect(batch.visible).toBe(false)
    eye = 6
    toggle(false)
    const eyeMatrix = batch.getMatrixAt(0, new Matrix4())
    expect(eyeMatrix.elements[13]).toBe(18)
    requestShadowUpdate()
    expect(() =>
      draw(() => {
        scene.onBeforeRender(...pass)
        expect(batch.count).toBe(20)
        expect(batch.getMatrixAt(0, new Matrix4())).toEqual(eyeMatrix)
        throw new Error('aborted depth pass')
      }),
    ).toThrow('aborted depth pass')
    expect(batch.count).toBe(1)
    expect(batch.getMatrixAt(0, new Matrix4()).elements[13]).toBe(18)
  } finally {
    unregister()
    batch.dispose()
  }
})
