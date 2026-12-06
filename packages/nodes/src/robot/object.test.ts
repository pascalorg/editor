import { describe, expect, test } from 'bun:test'
import {
  BoxGeometry,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  Points,
} from 'three'
import { createRobotDisposer } from './dispose'
import { buildRobotObject, drawnParts } from './object'
import { parseUrdf } from './urdf'

/**
 * A description with many mesh files reads a few at a time; a robot abandoned (its description
 * replaced, or taken down) starts no further read, aborts the ones under way and frees what still
 * arrives; a file is handed on only once it is in the tree.
 */

const meshes = (count: number) =>
  parseUrdf(
    `<robot name="many"><link name="base">${Array.from(
      { length: count },
      (_, index) =>
        `<visual><geometry><mesh filename="https://cdn.example.com/part-${index}.stl"/></geometry></visual>`,
    ).join('')}</link></robot>`,
  )

/** A loader whose reads stay open until released, one by one, or until their signal aborts. */
function heldLoader(arrival: () => Object3D = () => new Mesh(new BoxGeometry())) {
  const open: Array<() => void> = []
  const reads: Promise<Object3D>[] = []
  const signals: AbortSignal[] = []
  const waiting: Array<{ count: number; resolve: () => void }> = []
  let started = 0
  let peak = 0
  return {
    open,
    signals,
    started: () => started,
    peak: () => peak,
    /** Settles once every read has, and what was waiting on each has run. */
    settledAll: () => Promise.allSettled(reads),
    /** Settles once `count` reads have started. */
    untilStarted: (count: number) =>
      new Promise<void>((resolve) => {
        if (started >= count) resolve()
        else waiting.push({ count, resolve })
      }),
    loadMesh: (_url: string, _format: string, _material: unknown, signal?: AbortSignal) => {
      started++
      peak = Math.max(peak, open.length + 1)
      if (signal) signals.push(signal)
      const read = new Promise<Object3D>((resolve, reject) => {
        open.push(() => resolve(arrival()))
        signal?.addEventListener('abort', () => reject(signal.reason))
      })
      reads.push(read)
      for (const waiter of waiting.splice(0))
        if (started >= waiter.count) waiter.resolve()
        else waiting.push(waiter)
      return read
    },
  }
}

describe('mesh reads', () => {
  test('are bounded: a few at a time, the rest as earlier ones settle', async () => {
    const loader = heldLoader()
    const built = buildRobotObject(meshes(20), {}, { loadMesh: loader.loadMesh })
    await loader.untilStarted(6)
    expect(loader.started()).toBe(6)
    for (let next = 7; next <= 20; next++) {
      loader.open.shift()!()
      await loader.untilStarted(next)
    }
    for (const release of loader.open.splice(0)) release()
    await built.ready
    expect(loader.started()).toBe(20)
    expect(loader.peak()).toBe(6)
  })

  test('of an abandoned robot: none starts, those under way are aborted, ready settles', async () => {
    const loader = heldLoader()
    const replaced = new AbortController()
    const built = buildRobotObject(
      meshes(20),
      {},
      {
        loadMesh: loader.loadMesh,
        signal: replaced.signal,
      },
    )
    await loader.untilStarted(6)
    replaced.abort()
    await built.ready
    expect(loader.started()).toBe(6)
    expect(loader.signals.every((signal) => signal.aborted)).toBe(true)
    expect(built.failed).toEqual([])
    expect(built.unresolved).toEqual([])
  })

  test('a file that arrives after the robot was abandoned is freed, not added', async () => {
    const arrived: Mesh[] = []
    let disposed = 0
    const loader = heldLoader(() => {
      const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
      mesh.geometry.addEventListener('dispose', () => disposed++)
      arrived.push(mesh)
      return mesh
    })
    const replaced = new AbortController()
    const handed: Object3D[] = []
    const built = buildRobotObject(
      meshes(1),
      {},
      {
        // Ignores the signal: the file arrives anyway.
        loadMesh: (url, format, material) => loader.loadMesh(url, format, material),
        signal: replaced.signal,
        onMesh: (object) => handed.push(object),
      },
    )
    await loader.untilStarted(1)
    replaced.abort()
    // The loader holds nothing up: ready settles while its file is still on the way.
    await built.ready
    expect(arrived).toHaveLength(0)
    loader.open.shift()!()
    await loader.settledAll()
    expect(arrived).toHaveLength(1)
    expect(arrived[0]!.parent).toBeNull()
    expect(disposed).toBe(1)
    expect(handed).toEqual([])
  })

  test('a file named by many visuals is read once; the others share its geometry', async () => {
    const loader = heldLoader()
    const repeated = parseUrdf(
      `<robot name="repeated"><link name="base">${'<visual><geometry><mesh filename="https://cdn.example.com/leg.stl"/></geometry></visual>'.repeat(4)}</link></robot>`,
    )
    const built = buildRobotObject(repeated, {}, { loadMesh: loader.loadMesh })
    await loader.untilStarted(1)
    for (const release of loader.open.splice(0)) release()
    await built.ready
    expect(loader.started()).toBe(1)
    const drawn: Mesh[] = []
    built.root.traverse((object) => {
      if ((object as Mesh).isMesh) drawn.push(object as Mesh)
    })
    expect(drawn).toHaveLength(4)
    expect(new Set(drawn.map((mesh) => mesh.geometry)).size).toBe(1)
  })

  test('past its meshes limit a robot keeps no more of them, and says why', async () => {
    // Each file decodes to 300 MB of positions (counted, not allocated): the second is too many.
    const loader = heldLoader(() => {
      const geometry = new BufferGeometry()
      geometry.setAttribute('position', {
        array: { byteLength: 300 * 1024 * 1024 },
      } as unknown as Float32BufferAttribute)
      return new Mesh(geometry)
    })
    const built = buildRobotObject(meshes(2), {}, { loadMesh: loader.loadMesh })
    await loader.untilStarted(2)
    for (const release of loader.open.splice(0)) release()
    await built.ready
    expect(built.unresolved).toHaveLength(1)
    expect(built.unresolved[0]!.reason).toContain('512 MB')
  })

  test('a file is handed on once it is in the tree', async () => {
    const loader = heldLoader()
    const seen: boolean[] = []
    const built = buildRobotObject(
      meshes(2),
      {},
      {
        loadMesh: loader.loadMesh,
        onMesh: (object) => {
          let inTree = false
          built.root.traverse((child) => {
            inTree ||= child === object
          })
          seen.push(inTree)
        },
      },
    )
    await loader.untilStarted(2)
    for (const release of loader.open.splice(0)) release()
    await built.ready
    expect(seen).toEqual([true, true])
  })
})

describe('a deeply nested file', () => {
  test('is counted and freed without recursion', () => {
    const root = new Group()
    let tip = root
    for (let depth = 0; depth < 100_000; depth++) {
      const next = new Group()
      tip.add(next)
      tip = next
    }
    const leaf = new Mesh(new BoxGeometry(), new MeshBasicMaterial())
    let disposed = 0
    leaf.geometry.addEventListener('dispose', () => disposed++)
    tip.add(leaf)
    expect(drawnParts(root)).toBe(1)
    createRobotDisposer().object(root)
    expect(disposed).toBe(1)
  })
})

describe('what a loaded file draws', () => {
  const geometry = (vertices: number) =>
    new BufferGeometry().setAttribute(
      'position',
      new Float32BufferAttribute(new Array(vertices * 3).fill(0), 3),
    )

  test('a mesh counts with a face, a line with a segment, points with a point, if visible', () => {
    expect(drawnParts(new Mesh(geometry(0)))).toBe(0)
    expect(drawnParts(new Mesh(geometry(3)))).toBe(1)
    expect(drawnParts(new Line(geometry(1), new LineBasicMaterial()))).toBe(0)
    expect(drawnParts(new Line(geometry(2), new LineBasicMaterial()))).toBe(1)
    expect(drawnParts(new Points(geometry(1)))).toBe(1)
    const hidden = new Mesh(geometry(3))
    hidden.visible = false
    expect(drawnParts(hidden)).toBe(0)
    const ranged = new Mesh(geometry(3))
    ranged.geometry.setDrawRange(0, 0)
    expect(drawnParts(ranged)).toBe(0)
    const group = new Group()
    group.add(new Mesh(geometry(3)), new Group().add(new Points(geometry(4))))
    expect(drawnParts(group)).toBe(2)
  })
})
