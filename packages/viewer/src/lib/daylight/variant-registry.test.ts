// @ts-expect-error — bun:test is provided by the test runtime.
import { expect, test } from 'bun:test'
import { MeshPhysicalMaterial, Plane, RepeatWrapping, Texture } from 'three'
import { MeshPhysicalNodeMaterial } from 'three/webgpu'
import {
  describeMaterial,
  invalidateDeviceVariants,
  prepareVariant,
  rendererResidency,
} from './variant-registry'

const pass = { samples: 1, mrt: ['color', 'velocity'], scope: { clip: 1, lights: 2 } }
const equivalent = { scope: { lights: 2, clip: 1 }, mrt: ['color', 'velocity'], samples: 1 }

test('material and pass descriptors separate structural changes from uniform values and resource ids', () => {
  const material = new MeshPhysicalMaterial({ map: new Texture(), roughness: 0.2 })
  const key = () => describeMaterial(material, pass).key
  const first = key()
  material.color.set('red')
  material.roughness = 0.9
  material.map = new Texture()
  expect(describeMaterial(material, equivalent).key).toBe(first)
  expect(describeMaterial(material, { ...pass, mrt: ['velocity', 'color'] }).key).not.toBe(first)
  expect(describeMaterial(material, { ...pass, samples: 4 }).key).not.toBe(first)
  const keys = [first]
  material.map.wrapS = RepeatWrapping
  keys.push(key())
  material.clearcoat = 0.1
  keys.push(key())
  material.clearcoat = 1
  expect(key()).toBe(keys.at(-1))
  material.clippingPlanes = [new Plane()]
  keys.push(key())
  material.transparent = true
  keys.push(key())
  material.alphaTest = 0.1
  keys.push(key())
  material.userData.isOpeningGlass = true
  keys.push(key())
  expect(new Set(keys).size).toBe(keys.length)
})

test('in-flight, ready and renderer scopes use the same structural pass identity', async () => {
  let runs = 0
  const draw = {
    renderer: {},
    material: new MeshPhysicalMaterial(),
    compile: async () => {
      runs++
    },
  }
  const task = prepareVariant(1, pass, draw)
  expect(prepareVariant(1, equivalent, draw)).toBe(task)
  await task
  expect(prepareVariant(1, pass, draw)).toBe(task)
  expect(runs).toBe(1)
  await prepareVariant(1, pass, { ...draw, renderer: {} })
  draw.material.transparent = true
  await prepareVariant(1, pass, draw)
  expect(runs).toBe(3)
})

test('a detached consumer leaves other subscribers alive, last cancellation permits retry', async () => {
  let runs = 0
  const draw = {
    renderer: {},
    compile: async (signal: AbortSignal) => {
      runs++
      signal.throwIfAborted()
    },
  }
  const first = new AbortController()
  const second = new AbortController()
  const detached = prepareVariant(1, pass, draw, first.signal)
  const remaining = prepareVariant(1, pass, draw, second.signal)
  first.abort()
  await expect(detached).rejects.toHaveProperty('name', 'AbortError')
  expect((await remaining).deviceGeneration).toBe(1)
  const stopped = prepareVariant(2, pass, draw, second.signal)
  second.abort()
  await expect(stopped).rejects.toHaveProperty('name', 'AbortError')
  await expect(prepareVariant(2, pass, draw, first.signal)).rejects.toHaveProperty(
    'name',
    'AbortError',
  )
  await prepareVariant(2, pass, draw)
  expect(runs).toBe(2)
})

test('device loss settles pending work even when the driver hangs and invalidates residency', async () => {
  let lose!: () => void
  const renderer = {
    backend: {
      device: {
        lost: new Promise<void>((resolve) => {
          lose = resolve
        }),
      },
    },
  }
  const job = prepareVariant(3, pass, { renderer, compile: () => new Promise<void>(() => {}) })
  const owner = rendererResidency(renderer)
  await Promise.resolve()
  lose()
  await expect(job).rejects.toHaveProperty('name', 'AbortError')
  expect(owner?.lost).toBe(true)
  expect(rendererResidency(renderer)).toBeNull()
  const draw = { renderer, compile: async () => {} }
  await expect(prepareVariant(3, pass, draw)).rejects.toHaveProperty('name', 'AbortError')
  renderer.backend.device = { lost: new Promise<void>(() => {}) }
  expect((await prepareVariant(4, pass, draw)).deviceGeneration).toBe(4)
  await expect(prepareVariant(3, pass, draw)).rejects.toHaveProperty('name', 'AbortError')
  invalidateDeviceVariants(renderer)
  expect(rendererResidency(renderer)).toBeNull()
})

test('a failed compile is retryable, and a retired device cannot publish a late receipt', async () => {
  const renderer = {}
  const draw = { renderer, compile: async () => {} }
  await expect(
    prepareVariant(2, pass, {
      renderer,
      compile: async () => {
        throw new Error('compile')
      },
    }),
  ).rejects.toThrow('compile')
  let finish!: () => void
  const late = prepareVariant(2, pass, {
    renderer,
    compile: () =>
      new Promise<void>((resolve) => {
        finish = resolve
      }),
  })
  await Promise.resolve()
  const live = prepareVariant(3, pass, draw)
  finish()
  await expect(late).rejects.toHaveProperty('name', 'AbortError')
  await live
  expect(prepareVariant(3, pass, draw)).toBe(live)
})

test('first warmup adopts live residency and structural edits during compilation never report ready', async () => {
  const renderer = {}
  const owner = rendererResidency(renderer)
  const material = new MeshPhysicalMaterial()
  let calls = 0
  const draw = {
    renderer,
    material,
    compile: async () => {
      if (++calls === 1) material.transmission = 0.8
    },
  }
  await expect(prepareVariant(12, pass, draw)).rejects.toHaveProperty('name', 'AbortError')
  expect(rendererResidency(renderer)).toBe(owner)
  material.transmission = 0
  await prepareVariant(12, pass, draw)
  expect(calls).toBe(2)
  await prepareVariant(13, pass, draw)
  expect(owner?.lost).toBe(true)
  expect(rendererResidency(renderer)).not.toBe(owner)
})

test('the AO unwrap participates in the material variant', () => {
  const aoMap = new Texture()
  const material = new MeshPhysicalMaterial({ aoMap })
  const tiled = describeMaterial(material, pass).key
  aoMap.channel = 2
  expect(describeMaterial(material, pass).key).not.toBe(tiled)
})

test('physical lobes and map presence change the variant while scalar tuning shares it', () => {
  const material = new MeshPhysicalNodeMaterial()
  const key = () => describeMaterial(material, pass).key
  const keys = [key()]
  material.iridescence = 0.6
  keys.push(key())
  material.iridescenceThicknessMaximum = 620
  material.iridescence = 0.9
  expect(key()).toBe(keys.at(-1))
  material.iridescenceThicknessMap = new Texture()
  keys.push(key())
  material.anisotropy = 0.7
  keys.push(key())
  material.sheen = 1
  keys.push(key())
  expect(new Set(keys).size).toBe(keys.length)
})
