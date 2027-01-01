import { expect, test } from 'bun:test'
import {
  type BufferAttribute,
  type BufferGeometry,
  Group,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Scene,
} from 'three'
import { attachGeometryUploads, geometryUploads } from '../geometry-uploads'
import { RenderCompiler } from './render-compiler'
import type { CompilerPrimitive } from './types'

const MB = 1024 ** 2
const PAGES = 6
const revision = { epoch: 'test', sequence: 1 }

/** About 1.5 MB, in a page of its own because of its material. */
function primitive(index: number): CompilerPrimitive {
  const vertices = Math.floor(MB / 16 / 3) * 3
  const normals = new Float32Array(vertices * 3)
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1
  return {
    key: `item_${index}/body`,
    address: `item_${index}/body`,
    nodeId: `item_${index}`,
    storeyId: 'level_a',
    part: {
      partId: 'soup',
      materialSlot: 'body',
      positions: new Float32Array(vertices * 3).map((_, i) => ((i * 7) % 11) / 11),
      normals,
      bounds: [0, 0, 0, 1, 1, 1],
    },
    geometryHash: `shape_${index}`,
    material: new MeshStandardMaterial(),
    matrix: new Matrix4(),
    visualLevel: 0,
  }
}

function setup() {
  const resident = new Set<BufferAttribute>()
  const known = new Set<BufferGeometry>()
  let copied = 0
  const scene = new Scene()
  const root = new Group()
  scene.add(root)
  attachGeometryUploads(scene, {
    _attributes: {
      has: (attribute: BufferAttribute) => resident.has(attribute),
      update(attribute: BufferAttribute) {
        resident.add(attribute)
        copied += attribute.array.byteLength
      },
    },
    _geometries: {
      has: (geometry: BufferGeometry) => known.has(geometry),
      initGeometry(geometry: BufferGeometry) {
        known.add(geometry)
        geometry.addEventListener('dispose', () => {
          for (const attribute of [geometry.index, ...Object.values(geometry.attributes)])
            resident.delete(attribute as BufferAttribute)
        })
      },
    },
  })
  const compiler = new RenderCompiler(root)
  compiler.workers = { ready: false, run: () => new Promise(() => {}) }
  compiler.expectRevision(revision)
  const frames: number[] = []
  const nextFrame = async () => {
    frames.push(copied)
    copied = 0
  }
  const pages = () => {
    const meshes: Mesh[] = []
    root.traverse((object) => {
      if (object instanceof Mesh && object.userData.compilerPage) meshes.push(object)
    })
    return meshes
  }
  const upsert = Array.from({ length: PAGES }, (_, i) => primitive(i))
  return { scene, compiler, resident, frames, nextFrame, pages, upsert }
}

test('a large publication copies its pages while it builds them, not in the frame that shows them', async () => {
  const { compiler, resident, frames, nextFrame, pages, upsert } = setup()
  const applied = await compiler.applyAsync({ revision, upsert }, nextFrame)
  expect(applied).toBe(true)
  await nextFrame()
  expect(pages()).toHaveLength(PAGES)
  for (const { geometry } of pages())
    for (const name of ['position', 'normal'])
      expect(resident.has(geometry.attributes[name] as BufferAttribute)).toBe(true)
  expect(frames.filter(Boolean).length).toBeGreaterThan(1)
  expect(Math.max(...frames)).toBeLessThanOrEqual(4 * MB)
  compiler.clear()
  expect(resident.size).toBe(0)
})

test('a publication given up halfway leaves no buffer behind', async () => {
  const { compiler, resident, pages, upsert } = setup()
  let go = true
  const applied = await compiler.applyAsync(
    { revision, upsert },
    async () => {
      expect(resident.size).toBeGreaterThan(0)
      go = false
    },
    () => go,
  )
  expect(applied).toBe(false)
  expect(pages()).toHaveLength(0)
  expect(resident.size).toBe(0)
})

test('the pages of a loading scene wait for the frames after it', async () => {
  const { scene, compiler, resident, nextFrame, upsert } = setup()
  await compiler.applyAsync({ revision, upsert }, nextFrame, undefined, {
    coldFrame: true,
    remainingMs: 100,
  })
  expect(resident.size).toBe(0)
  expect(geometryUploads(scene)!.pending).toBe(PAGES)
  compiler.clear()
  expect(geometryUploads(scene)!.pending).toBe(0)
})
