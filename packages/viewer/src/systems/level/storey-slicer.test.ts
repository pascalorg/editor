import { expect, test } from 'bun:test'
import {
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Matrix4,
  Mesh,
  Uint8BufferAttribute,
  Vector3,
} from 'three'
import {
  StoreyDisplay,
  StoreyJobs,
  type StoreyWorkerFactory,
  sliceTransversalByLevels,
  storeyBands,
} from './storey-slicer'
import { clipStoreyBands, type SliceRequest, sliceTransfers } from './storey-slicer.worker'

const levels = [0, 1, 2].map((ordinal) => ({
  id: `s${ordinal}`,
  ordinal,
  baseY: ordinal,
  height: 1,
  roof: false,
}))
const plan = storeyBands(levels)!
const identity = new Matrix4()

function facade() {
  const g = new BufferGeometry()
  g.setAttribute('position', new Float32BufferAttribute([0, -1, 0, 4, 3, 0, 0, 3, 0, 4, -1, 0], 3))
  g.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 1, 0, 1, 1, 0], 2))
  g.setAttribute('normal', new Float32BufferAttribute([0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 1], 3))
  g.setAttribute('tangent', new Float32BufferAttribute(Array(4).fill([1, 0, 0, -1]).flat(), 4))
  g.setIndex([0, 1, 2, 0, 3, 1, 0, 0, 1])
  g.addGroup(0, 3, 5)
  g.addGroup(3, 6, 2)
  return g
}

for (const indexed of [true, false]) {
  test(`exact multi-plane cuts preserve area, face runs, UVs and tangent frames (indexed=${indexed})`, () => {
    const source = indexed ? facade() : facade().toNonIndexed()
    const slices = sliceTransversalByLevels(source, identity, plan, true, true)
    expect(slices.map((s) => s.band.owner.ordinal)).toEqual([0, 0, 1, 2])
    let area = 0
    for (const { band, geometry: g } of slices) {
      expect(g.groups.map((group) => group.materialIndex)).toEqual([5, 2])
      const p = g.getAttribute('position')
      const uv = g.getAttribute('uv')
      const t = g.getAttribute('tangent')
      const n = g.getAttribute('normal')
      const ix = g.index!.array
      expect(new Set(ix).size).toBe(p.count)
      expect(g.userData.storeySourceFaces.length).toBe(ix.length / 3)
      for (let i = 0; i < p.count; i++) {
        const y = p.getY(i)
        expect(y).toBeGreaterThanOrEqual(band.lo)
        expect(y).toBeLessThanOrEqual(band.hi)
        expect(uv.getY(i)).toBe((y + 1) / 4)
        expect(uv.getX(i)).toBe(p.getX(i) / 4)
        expect(t.getW(i)).toBe(-1)
        const normal = new Vector3().fromBufferAttribute(n, i)
        expect(normal.length()).toBeCloseTo(1, 6)
        expect(normal.dot(new Vector3().fromBufferAttribute(t, i))).toBeCloseTo(0, 6)
      }
      const vertex = (i: number) => new Vector3().fromBufferAttribute(p, ix[i]!)
      for (let i = 0; i < ix.length; i += 3) {
        const a = vertex(i)
        const signed =
          vertex(i + 1)
            .sub(a)
            .cross(vertex(i + 2).sub(a)).z / 2
        expect(signed).toBeGreaterThan(0)
        area += signed
      }
    }
    expect(area).toBe(16)
    source.setDrawRange(3, 3)
    for (const { geometry } of sliceTransversalByLevels(source, identity, plan))
      expect(geometry.groups.map((group) => group.materialIndex)).toEqual([2])
  })
}

test('overlapping roof, gaps, underground tail and coplanar faces have unique motion owners', () => {
  const bands = storeyBands([
    levels[0]!,
    levels[2]!,
    { id: 'roof', ordinal: 3, baseY: 1.999, height: 1, roof: true },
  ])!
  expect(bands.cuts).toEqual([0, 1, 1.999, 2, 3])
  expect(bands.bands.map((band) => band.owner.id)).toEqual(['s0', 's0', 's0', 's0', 's2', 'roof'])
  const plane = new BufferGeometry()
  plane.setAttribute('position', new Float32BufferAttribute([0, 2, 0, 1, 2, 0, 0, 2, 1], 3))
  expect(sliceTransversalByLevels(plane, identity, bands).map((s) => s.band.owner.id)).toEqual([
    's2',
  ])
})

test('tilted mirrored primitives stay within 10 micrometres and translate along building Y only', () => {
  const root = new Group()
  const source = new Mesh(facade())
  source.rotation.z = Math.PI / 5
  source.scale.set(-1.3, 1.9, 0.9)
  source.position.y = 1.2
  root.add(source)
  const display = new StoreyDisplay()
  const poses = new Map(
    levels.map((l) => [l.id, { visible: true, offset: l.ordinal * 5, revealing: false }]),
  )
  expect(display.update(root, { plan, poses, minY: -Infinity, maxY: Infinity, originY: 0 })).toBe(
    true,
  )
  root.updateMatrixWorld(true)
  expect(source.children.length).toBeGreaterThan(2)
  for (const child of source.children) {
    const mesh = child as Mesh
    const l = levels.find((l) => l.id === mesh.userData.storeyId)!
    const p = mesh.geometry.getAttribute('position')
    for (let i = 0; i < p.count; i++) {
      const v = new Vector3().fromBufferAttribute(p, i)
      const before = v.clone().applyMatrix4(source.matrixWorld)
      const after = v.applyMatrix4(mesh.matrixWorld)
      expect(after.x).toBeCloseTo(before.x, 8)
      expect(after.y - before.y).toBeCloseTo(l.ordinal * 5, 8)
      if (l.ordinal > 0) expect(before.y).toBeGreaterThanOrEqual(l.baseY - 1e-5)
      if (l.ordinal < 2) expect(before.y).toBeLessThanOrEqual(l.baseY + 1 + 1e-5)
    }
  }
  display.dispose()
  expect(source.children).toHaveLength(0)
  expect(source.layers.mask).toBe(1)
})

test('cache survives horizontal edits and invalidates on buffer, pose, level and tier changes', () => {
  const mesh = new Mesh(new BoxGeometry(1, 3, 1).translate(0, 1.5, 0))
  const display = new StoreyDisplay()
  const poses = new Map(levels.map((l) => [l.id, { visible: true, offset: 0, revealing: false }]))
  const view = { plan, poses, minY: 0, maxY: 1, originY: 0 }
  const first = () => {
    expect(display.update(mesh, view)).toBe(true)
    return (mesh.children[0] as Mesh).geometry
  }
  let previous = first()
  mesh.position.x = 42
  mesh.rotation.y = 1
  expect(first()).toBe(previous)
  for (const change of [
    () => {
      mesh.geometry.getAttribute('position').needsUpdate = true
    },
    () => {
      mesh.position.y = 0.25
    },
    () => {
      view.plan = storeyBands(levels.map((l) => ({ ...l, height: 1.2 })))!
    },
    () => {
      mesh.geometry = mesh.geometry.clone()
    },
  ]) {
    let disposed = 0
    previous.addEventListener('dispose', () => disposed++)
    change()
    const current = first()
    expect(current).not.toBe(previous)
    expect(disposed).toBe(1)
    previous = current
  }
  display.dispose()
  expect(first()).toBe(previous)
  display.dispose()
})

test('mirrored placements share a cut and its last user releases the buffers', () => {
  const geometry = new BoxGeometry(1, 3, 1).translate(0, 1.5, 0)
  const left = new Mesh(geometry)
  const right = new Mesh(geometry)
  left.scale.x = -1
  const root = new Group().add(left, right)
  const poses = new Map(levels.map((l) => [l.id, { visible: true, offset: 0, revealing: false }]))
  const view = { plan, poses, minY: 0, maxY: 1, originY: 0 }
  const display = new StoreyDisplay()
  display.update(root, view)
  const shared = (left.children[0] as Mesh).geometry
  expect((right.children[0] as Mesh).geometry).toBe(shared)
  let disposed = 0
  shared.addEventListener('dispose', () => disposed++)
  root.remove(left)
  display.update(root, view)
  expect(disposed).toBe(0)
  expect(left.layers.mask).toBe(1)
  display.dispose()
  expect(disposed).toBe(1)
})

test('worker snapshots preserve normalized and interleaved fields, face maps and exact sync cuts', () => {
  const g = facade()
  const color = new Uint8BufferAttribute([255, 0, 0, 0, 128, 255, 0, 0, 255, 0, 255, 0], 3, true)
  g.setAttribute('color', color)
  const extra = new InterleavedBuffer(new Float32Array([10, 0, 11, 1, 12, 2, 13, 3]), 2)
  g.setAttribute('custom', new InterleavedBufferAttribute(extra, 1, 1))
  const mesh = new Mesh(g, [])
  mesh.userData.elevatorButtonBatch = true
  mesh.rotation.z = Math.PI / 5
  mesh.scale.set(-1.3, 1.9, 0.9)
  mesh.position.y = 1.2
  mesh.updateMatrix()
  const expected = sliceTransversalByLevels(g, mesh.matrix, plan, true, true)
  let request: SliceRequest | undefined
  const worker = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(data: SliceRequest) {
      request = data
    },
    terminate() {},
  } as ReturnType<StoreyWorkerFactory>
  const jobs = new StoreyJobs(() => worker)
  const display = new StoreyDisplay()
  const poses = new Map(levels.map((l) => [l.id, { visible: true, offset: 0, revealing: false }]))
  const view = { plan, poses, minY: -Infinity, maxY: Infinity, originY: 0 }
  expect(display.update(mesh, view, jobs)).toBe('pending')
  jobs.finishFrame()
  const { id, input } = request!
  for (const field of input.fields)
    expect(field.data.buffer).not.toBe(g.getAttribute(field.name).array.buffer)
  expect(input.index).not.toBe(g.index!.array)
  expect(input.fields.find((field) => field.name === 'custom')!.data).toEqual(
    new Float32Array([0, 1, 2, 3]),
  )
  expect(input.fields.find((field) => field.name === 'color')!.data[4]).toBeCloseTo(128 / 255, 7)
  const slices = clipStoreyBands(structuredClone(input))
  const transfer = sliceTransfers(slices)
  const data = structuredClone({ id, slices }, { transfer })
  expect(transfer.every((buffer) => (buffer as ArrayBuffer).byteLength === 0)).toBe(true)
  worker.onmessage?.call(worker as Worker, new MessageEvent('message', { data }))
  expect(mesh.children).toHaveLength(0)
  expect(display.update(mesh, view, jobs)).toBe(true)
  jobs.finishFrame()
  expect(mesh.children).toHaveLength(expected.length)
  for (const [i, { geometry, band }] of expected.entries()) {
    const actual = (mesh.children[i] as Mesh).geometry
    expect(actual.groups).toEqual(geometry.groups)
    expect(actual.index!.array).toEqual(geometry.index!.array)
    expect(actual.userData.storeySourceFaces).toEqual(geometry.userData.storeySourceFaces)
    expect(actual.boundingBox).toEqual(geometry.boundingBox)
    expect(actual.boundingSphere).toEqual(geometry.boundingSphere)
    for (const name in geometry.attributes)
      expect(actual.getAttribute(name).array).toEqual(geometry.getAttribute(name).array)
    const p = actual.getAttribute('position')
    for (let j = 0; j < p.count; j++) {
      const y = new Vector3().fromBufferAttribute(p, j).applyMatrix4(mesh.matrix).y
      expect(Math.max(band.lo - y, y - band.hi)).toBeLessThanOrEqual(7.08e-6)
    }
    geometry.dispose()
  }
  expect(g.index!.array.length).toBe(9)
  expect(g.getAttribute('position').array.length).toBe(12)
  display.dispose()
  jobs.dispose()
})

test('no Worker or an explicitly synchronous job queue leaves slicing deterministic', () => {
  const original = globalThis.Worker
  try {
    Reflect.deleteProperty(globalThis, 'Worker')
    for (const jobs of [new StoreyJobs(), new StoreyJobs(null)]) {
      const mesh = new Mesh(facade())
      const display = new StoreyDisplay()
      const poses = new Map(
        levels.map((l) => [l.id, { visible: true, offset: 0, revealing: false }]),
      )
      expect(display.update(mesh, { plan, poses, minY: 0, maxY: 1, originY: 0 }, jobs)).toBe(true)
      expect(mesh.children).toHaveLength(4)
      display.dispose()
      jobs.dispose()
    }
  } finally {
    globalThis.Worker = original
  }
})
