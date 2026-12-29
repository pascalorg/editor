import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  type CompressedTexture,
  type CompressedTextureMipmap,
  ImageLoader,
  RGBA_ASTC_4x4_Format,
  Texture,
  TextureLoader,
  UnsignedByteType,
} from 'three'
import { WorkerPool } from 'three/examples/jsm/utils/WorkerPool.js'
import { createRecordedRenderer } from '../engine/__tests__/gpu-recorder'
import {
  ArtifactTextureLoader,
  adoptKtx2Image,
  ensureKtx2Support,
  isKtx2File,
  ktx2Loader,
  resetKtx2SupportForTests,
  withKtx2Levels,
} from './ktx2-loader'

const SIGNATURE = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0])
const ADDRESS = `https://app.test/api/projects/p1/artifacts/${'a1'.repeat(32)}`

/** The header of a 8 × 8 UASTC file, with `pascalMean` and one level that nothing decodes here. */
function ktx2File(width = 8): Uint8Array<ArrayBuffer> {
  const entry = new TextEncoder().encode('pascalMean\x000.250000 0.500000 0.750000\x00')
  const bytes = new Uint8Array(132 + 40 + 16)
  const view = new DataView(bytes.buffer)
  bytes.set(SIGNATURE)
  const words = [0, 1, width, 8, 0, 0, 1, 1, 0, 104, 28, 132, 4 + entry.length]
  for (const [index, word] of words.entries()) view.setUint32(12 + index * 4, word, true)
  for (const [offset, value] of [
    [80, 172],
    [88, 16],
    [96, 16],
  ] as const)
    view.setBigUint64(offset, BigInt(value), true)
  view.setUint32(104, 28, true)
  view.setUint16(112, 2, true)
  view.setUint16(114, 24, true)
  view.setUint32(132, entry.length, true)
  bytes.set(entry, 136)
  return bytes
}

/** 8, 4, 2 and 1 pixels: 4, 1, 1 and 1 blocks. The last block is the mean colour. */
const transcodedLevels = () =>
  [8, 4, 2, 1].map((size, index) => ({
    data: new Uint8Array(size === 8 ? 64 : 16).fill(index + 1),
    width: size,
    height: size,
  }))

const levelsOf = (texture: Texture) => texture.mipmaps as CompressedTextureMipmap[]
const firstBytes = (texture: Texture) => levelsOf(texture).map(({ data }) => data[0])
const settle = async () => {
  for (let i = 0; i < 12; i++) await Bun.sleep(0)
}

let answer: () => Response
let requests: string[]
let spies: { mockRestore(): void; mockClear(): void }[]

beforeEach(() => {
  resetKtx2SupportForTests()
  ensureKtx2Support({ isWebGPURenderer: true, hasFeature: () => true })
  answer = () => new Response(ktx2File())
  requests = []
  globalThis.ProgressEvent ??= Event as unknown as typeof ProgressEvent
  spies = [
    spyOn(globalThis, 'fetch').mockImplementation((async (request: Request) => {
      requests.push(request.url)
      return answer()
    }) as unknown as typeof fetch),
    spyOn(ktx2Loader, 'init').mockImplementation(async () => {}),
    spyOn(WorkerPool.prototype, 'postMessage').mockImplementation(
      async () =>
        ({
          data: {
            type: 'transcode',
            data: {
              faces: [{ mipmaps: transcodedLevels() }],
              width: 8,
              height: 8,
              format: RGBA_ASTC_4x4_Format,
              type: UnsignedByteType,
              dfdFlags: 0,
            },
          },
        }) as never,
    ),
  ]
})

afterEach(() => {
  for (const spy of spies) spy.mockRestore()
  resetKtx2SupportForTests()
})

const load = (address = ADDRESS) => {
  let texture!: Texture
  const landed = new Promise<Texture>((resolve, reject) => {
    texture = new ArtifactTextureLoader().load(address, resolve, undefined, reject)
  })
  return { texture, landed }
}

/** Three's WebGPU renderer, with the first byte of each compressed level that it uploads. */
async function createUploader() {
  const { gpu, renderer } = await createRecordedRenderer()
  const { writeTexture } = gpu.device.queue
  let written: number[] = []
  gpu.device.queue.writeTexture = (target: never, data: Uint8Array, ...rest: never[]) => {
    written.push(data[0]!)
    writeTexture(target, data, ...rest)
  }
  return (texture: Texture) => {
    written = []
    renderer.initTexture(texture)
    return written
  }
}

test('a KTX2 file is known by its whole signature', () => {
  expect(isKtx2File(ktx2File().buffer)).toBe(true)
  expect(isKtx2File(PNG.buffer)).toBe(false)
  expect(isKtx2File(new ArrayBuffer(0))).toBe(false)
  expect(isKtx2File(new Uint8Array(SIGNATURE.slice(0, 11)).buffer)).toBe(false)
  for (const index of SIGNATURE.keys()) {
    const corrupted = ktx2File()
    corrupted[index]! ^= 1
    expect(isKtx2File(corrupted.buffer)).toBe(false)
  }
})

describe('an address without an extension', () => {
  test('gives the texture of a material the compressed image and leaves its placement', async () => {
    const { texture, landed } = load()
    expect(texture.version).toBe(0)
    texture.repeat.set(3, 5)
    texture.colorSpace = 'srgb'

    expect(await landed).toBe(texture)
    const { format, image, repeat, colorSpace, generateMipmaps } = texture as CompressedTexture
    expect({ format, colorSpace, generateMipmaps }).toEqual({
      format: RGBA_ASTC_4x4_Format,
      colorSpace: 'srgb',
      generateMipmaps: false,
    })
    expect(repeat.toArray()).toEqual([3, 5])
    expect(image).toMatchObject({ width: 8, height: 8 })
    expect(firstBytes(texture)).toEqual([1, 2, 3, 4])
    expect(texture.userData).toEqual({ originalByteSize: 112, meanLinear: [0.25, 0.5, 0.75] })
    expect(texture.version).toBe(1)
    expect(requests).toEqual([ADDRESS])
  })

  test('decodes any other image from the same bytes, as an image element', async () => {
    answer = () => new Response(PNG)
    const element = { width: 2, height: 2 }
    const decode = spyOn(ImageLoader.prototype, 'load').mockImplementation(((
      address: string,
      onLoad: (image: unknown) => void,
    ) => {
      expect(address).toStartWith('blob:')
      onLoad(element)
    }) as never)
    spies.push(decode)
    const { landed } = load()
    const texture = await landed
    expect(Object.getPrototypeOf(texture)).toBe(Texture.prototype)
    expect('isCompressedTexture' in texture).toBe(false)
    expect(texture.image).toBe(element)
    expect(texture.onUpdate).toBeNull()
    expect(requests).toEqual([ADDRESS])
  })

  test('reports a missing file with its status, and a broken one', async () => {
    answer = () => new Response(null, { status: 404 })
    expect(await load().landed.catch((error) => error.response.status)).toBe(404)
    answer = () => new Response(ktx2File().slice(0, 40))
    await expect(load().landed).rejects.toThrow()
  })

  test('refuses sides that a block-compressed GPU texture cannot have', async () => {
    answer = () => new Response(ktx2File(6))
    await expect(load().landed).rejects.toThrow('multiples of 4')
  })
})

test('every other address is left to TextureLoader', () => {
  const theirs = new Texture()
  const plain = spyOn(TextureLoader.prototype, 'load').mockReturnValue(theirs as never)
  spies.push(plain)
  expect(load('/material/oak.webp').texture).toBe(theirs)
  expect(load(`https://cdn.test/artifacts/${'a'.repeat(63)}`).texture).toBe(theirs)
  expect(requests).toEqual([])
})

describe('the levels in memory', () => {
  test('are freed by the first upload, for the clones too, and keep their sizes', async () => {
    const { texture, landed } = load()
    const early = texture.clone()
    await landed
    adoptKtx2Image(early)
    const late = texture.clone()
    const real = levelsOf(texture).map(({ data }) => data)

    const upload = await createUploader()
    expect(upload(texture)).toEqual([1, 2, 3, 4])

    for (const placed of [texture, early, late, texture.clone()]) {
      const levels = levelsOf(placed)
      expect(levels.map(({ width, height }) => [width, height])).toEqual([
        [8, 8],
        [4, 4],
        [2, 2],
        [1, 1],
      ])
      expect(levels.map(({ data }) => data.byteLength)).toEqual([64, 16, 16, 16])
      for (const { data } of levels) expect(real).not.toContain(data as never)
      expect(placed.image).toMatchObject({ width: 8, height: 8 })
      expect(placed.userData.meanLinear).toEqual([0.25, 0.5, 0.75])
    }
    expect(requests).toHaveLength(1)
  })

  test('are freed for whoever still holds the decoded file', async () => {
    const parse = spyOn(ktx2Loader, 'parse')
    spies.push(parse)
    const { texture, landed } = load()
    await landed
    const file = parse.mock.calls[0]![0]
    const decoded = await new Promise<CompressedTexture>((resolve, reject) =>
      ktx2Loader.parse(file, resolve, reject),
    )
    const held = [...decoded.mipmaps] as CompressedTextureMipmap[]
    expect(held.map(({ data }) => data[0])).toEqual([1, 2, 3, 4])

    const upload = await createUploader()
    upload(texture)

    for (const level of held) expect(level.data).not.toBe(level.data)
    expect(held.map(({ data }) => data[0])).toEqual([4, 4, 4, 4])
  })

  test('of a catalog finish are freed too, and come back for a second renderer', async () => {
    const finish = await ktx2Loader.loadManagedAsync('https://app.test/material/oak.ktx2')
    const placed = finish.clone()
    const [first, second] = [await createUploader(), await createUploader()]
    expect(first(placed)).toEqual([1, 2, 3, 4])
    expect(firstBytes(finish)).toEqual([4, 4, 4, 4])
    expect(requests).toHaveLength(1)

    expect(second(placed)).toEqual([4, 4, 4, 4])
    await settle()
    expect(second(placed)).toEqual([1, 2, 3, 4])
    expect(requests).toHaveLength(2)
  })

  test('come back for a texture that was given the same decoded file as another', async () => {
    const [one, other] = await Promise.all([load().landed, load().landed])
    expect(requests).toHaveLength(1)
    const upload = await createUploader()
    expect(upload(one)).toEqual([1, 2, 3, 4])
    expect(upload(other)).toEqual([4, 4, 4, 4])
    await settle()
    expect(upload(other)).toEqual([1, 2, 3, 4])
  })

  test('can be collected, whatever the loaders remember of the file', async () => {
    const upload = await createUploader()
    const textures = await Promise.all(Array.from({ length: 20 }, () => load().landed))
    const real = textures.map((texture) => new WeakRef(levelsOf(texture)[0]!.data))
    for (const texture of textures) upload(texture)
    // A spy remembers what it returned, the levels included.
    for (const spy of spies) spy.mockClear()
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(1)
      Bun.gc(true)
    }
    // The collector reads the stack loosely, and may keep one or two that nothing holds.
    expect(real.filter((level) => level.deref()).length).toBeLessThan(5)
    expect(textures).toHaveLength(20)
  })

  test('come back for a second renderer, which shows the mean colour until then', async () => {
    const { texture, landed } = load()
    await landed
    const [first, second] = [await createUploader(), await createUploader()]
    first(texture)

    expect(second(texture)).toEqual([4, 4, 4, 4])
    await settle()
    expect(requests).toHaveLength(2)
    expect(second(texture)).toEqual([1, 2, 3, 4])
    // They stay: freeing them again would make the two renderers take turns.
    expect(first(texture)).toEqual([1, 2, 3, 4])
    await settle()
    expect(requests).toHaveLength(2)
  })

  test('come back once for the placements that a renderer uploads apart', async () => {
    const { texture, landed } = load()
    await landed
    const placed = [texture.clone(), texture.clone()]
    const upload = await createUploader()
    upload(texture)
    for (const other of placed) expect(upload(other)).toEqual([4, 4, 4, 4])
    await settle()
    for (const other of placed) expect(upload(other)).toEqual([1, 2, 3, 4])
    expect(requests).toHaveLength(2)
  })

  test('stay on the mean colour when the file is gone, without a request per frame', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    spies.push(warn)
    const { texture, landed } = load()
    await landed
    const [first, second] = [await createUploader(), await createUploader()]
    first(texture)
    answer = () => new Response(null, { status: 404 })
    second(texture)
    await settle()
    expect(second(texture)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(2)
  })

  test('are read again for an export, on a copy', async () => {
    const { texture, landed } = load()
    await landed
    expect(await withKtx2Levels(texture)).toBe(texture)
    ;(await createUploader())(texture)

    const readable = await withKtx2Levels(texture)
    expect((await createUploader())(readable)).toEqual([1, 2, 3, 4])
    expect(firstBytes(texture)).toEqual([4, 4, 4, 4])
    const plain = new Texture()
    expect(await withKtx2Levels(plain)).toBe(plain)
  })
})
