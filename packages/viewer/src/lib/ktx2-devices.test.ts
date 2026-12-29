import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  Cache,
  type CompressedTexture,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBAFormat,
  type Texture,
  UnsignedByteType,
} from 'three'
import { createRecordedRenderer } from '../engine/__tests__/gpu-recorder'
import {
  ensureKtx2Support,
  ktx2Loader,
  resetKtx2SupportForTests,
  withKtx2Levels,
} from './ktx2-loader'

type Any = Record<string, any>
type Config = Record<string, boolean>

const URL_OF = (name: string) => `https://app.test/material/${name}.ktx2`

/** The header of a UASTC file of one level that the worker below stands in for. */
function ktx2File(side: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(148)
  const view = new DataView(bytes.buffer)
  bytes.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a])
  for (const [index, word] of [0, 1, side, side, 0, 0, 1, 1, 0, 104, 28, 0, 0].entries())
    view.setUint32(12 + index * 4, word, true)
  for (const [offset, value] of [
    [80, 132],
    [88, 16],
    [96, 16],
  ] as const)
    view.setBigUint64(offset, BigInt(value), true)
  view.setUint32(104, 28, true)
  view.setUint16(112, 2, true)
  view.setUint16(114, 24, true)
  return bytes
}

/** What the file shows, in the one form whose bytes are its pixels. */
const OAK = [181, 136, 84, 255]
const oak = () => new Uint8Array(8 * 8 * 4).map((_, i) => OAK[i % 4]!)

/** Three's worker as seen from outside: it transcodes for the device it was started for. */
class Transcoder {
  static started: Config[] = []
  static onTranscode: (() => void) | undefined
  private config!: Config
  private answer: (event: unknown) => void = () => {}
  addEventListener(_type: string, answer: (event: unknown) => void) {
    this.answer = answer
  }
  terminate() {}
  postMessage(message: Any, transfer: ArrayBuffer[]) {
    const { type, config } = structuredClone(message, { transfer })
    if (type === 'init') {
      this.config = config
      Transcoder.started.push(config)
      return
    }
    const { astcSupported, bptcSupported, etc2Supported } = this.config
    const format = astcSupported
      ? RGBA_ASTC_4x4_Format
      : bptcSupported
        ? RGBA_BPTC_Format
        : etc2Supported
          ? RGBA_ETC2_EAC_Format
          : RGBAFormat
    const mipmap = {
      data: format === RGBAFormat ? oak() : new Uint8Array(64).fill(1),
      width: 8,
      height: 8,
    }
    const data = { format, type: UnsignedByteType, width: 8, height: 8, dfdFlags: 0 }
    setTimeout(() => {
      Transcoder.onTranscode?.()
      this.answer({
        data: { type: 'transcode', data: { ...data, faces: [{ mipmaps: [mipmap] }] } },
      })
    }, 0)
  }
}

const saved = [globalThis.fetch, globalThis.Worker] as const
let missing: boolean
let requests: string[]
let side: number

beforeEach(() => {
  missing = false
  requests = []
  side = 8
  Transcoder.started = []
  Transcoder.onTranscode = undefined
  globalThis.ProgressEvent ??= Event as unknown as typeof ProgressEvent
  globalThis.Worker = Transcoder as never
  globalThis.fetch = (async (request: Request) => {
    const { url } = request
    requests.push(url)
    if (!url.includes('basis_transcoder')) return new Response(ktx2File(side))
    return missing ? new Response(null, { status: 404 }) : new Response('/* transcoder */')
  }) as unknown as typeof fetch
  resetKtx2SupportForTests()
})
afterEach(() => {
  ;[globalThis.fetch, globalThis.Worker] = saved
  Cache.enabled = false
  Cache.clear()
  // A page starts with a loader that has not looked for its transcoder yet.
  Object.assign(ktx2Loader.dispose(), { transcoderPending: null })
})

/** A renderer on a device that can read `features`, and the size of each texture it creates. */
async function device(...features: string[]) {
  const { gpu, renderer } = await createRecordedRenderer()
  const { createTexture, queue } = gpu.device
  const uploaded: string[] = []
  const { writeTexture } = queue
  gpu.device.createTexture = (descriptor: Any) => {
    const compressed = /^(astc|bc|etc2)/.exec(descriptor.format)?.[1]
    if (compressed && !features.includes(`texture-compression-${compressed}`))
      throw new Error(`This device cannot read ${descriptor.format}`)
    return createTexture(descriptor)
  }
  queue.writeTexture = ({ texture, ...place }: Any, ...rest: never[]) => {
    uploaded.push(`${texture.format} ${texture.width}x${texture.height}`)
    writeTexture({ texture, ...place }, ...rest)
  }
  renderer.hasFeature = ((name: string) => features.includes(name)) as never
  ensureKtx2Support(renderer)
  return {
    renderer,
    use: () => ensureKtx2Support(renderer),
    show(texture: Texture) {
      uploaded.length = 0
      renderer.initTexture(texture)
      return [...uploaded]
    },
  }
}

/** Long enough for a file to be fetched and transcoded. */
const settle = () => Bun.sleep(30)

test('another device gets files in a format of its own, from workers of its own', async () => {
  const first = await device('texture-compression-astc')
  expect((await ktx2Loader.loadLevels(URL_OF('oak'))).format).toBe(RGBA_ASTC_4x4_Format)
  await device()
  const plain = await ktx2Loader.loadLevels(URL_OF('oak'))
  expect(plain.format).toBe(RGBAFormat as never)
  await device('texture-compression-bc')
  expect((await ktx2Loader.loadLevels(URL_OF('oak'))).format).toBe(RGBA_BPTC_Format)
  // The workers of the first are still there for it.
  first.use()
  expect((await ktx2Loader.loadLevels(URL_OF('oak'))).format).toBe(RGBA_ASTC_4x4_Format)
  expect(Transcoder.started.map((config) => config.astcSupported)).toEqual([true, false, false])
  // One transcoder does for all of them.
  expect(requests.filter((url) => url.includes('basis_transcoder'))).toHaveLength(2)
})

test('a finish on the GPU of one device is transcoded again for the next', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const first = await device('texture-compression-astc')
    const finish = await ktx2Loader.loadManagedAsync(URL_OF('oak'))
    const placed = [finish, finish.clone()]
    expect(first.show(finish)).toEqual(['astc-4x4-unorm 8x8'])

    const second = await device()
    for (const texture of placed) expect(second.show(texture)).toEqual([])
    await settle()
    for (const texture of placed) expect(second.show(texture)).toEqual(['rgba8unorm 8x8'])
    // Nothing is asked for again.
    await settle()
    expect(requests.filter((url) => url.endsWith('.ktx2'))).toHaveLength(2)
  } finally {
    warn.mockRestore()
  }
})

test('a file that is on its way when the device changes is transcoded again too', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const second = await device()
    await device('texture-compression-astc')
    Transcoder.onTranscode = second.use
    const finish = await ktx2Loader.loadManagedAsync(URL_OF('oak'))
    expect(finish.format).toBe(RGBA_ASTC_4x4_Format)
    expect(second.show(finish)).toEqual([])
    await settle()
    expect(second.show(finish)).toEqual(['rgba8unorm 8x8'])
  } finally {
    warn.mockRestore()
  }
})

test('a transcoder that was not found is asked for again with the next file', async () => {
  await device('texture-compression-astc')
  missing = true
  // The second needs the loader for sides that a compressed texture cannot have.
  for (side of [8, 6]) {
    await expect(ktx2Loader.loadLevels(URL_OF('oak'))).rejects.toThrow('404')
  }
  missing = false
  side = 8
  expect((await ktx2Loader.loadLevels(URL_OF('oak'))).format).toBe(RGBA_ASTC_4x4_Format)
  side = 6
  const misaligned = await ktx2Loader.loadLevels(URL_OF('oak'))
  expect('isDataTexture' in misaligned).toBe(true)
})

test('the same file can be parsed again once the transcoder is there', async () => {
  await device('texture-compression-astc')
  missing = true
  const file = ktx2File(8).buffer
  const parse = () =>
    new Promise<CompressedTexture>((resolve, reject) => ktx2Loader.parse(file, resolve, reject))
  await expect(parse()).rejects.toThrow('404')
  missing = false
  expect((await parse()).format).toBe(RGBA_ASTC_4x4_Format)
})

test('an export after the device changed names the format its levels are in', async () => {
  const first = await device('texture-compression-astc')
  const finish = await ktx2Loader.loadManagedAsync(URL_OF('oak'))
  const [other, exported] = [finish.clone(), finish.clone()]
  first.show(finish)

  const second = await device()
  // Its levels are freed: they are read again, for the device of now.
  const read = await withKtx2Levels(finish)
  expect([read.format, read.type]).toEqual([RGBAFormat, UnsignedByteType])
  expect(read.mipmaps![0]!.data).toHaveLength(8 * 8 * 4)
  expect(finish.format).toBe(RGBA_ASTC_4x4_Format)

  // Another placement has brought the levels back, and this one was not drawn since.
  second.show(other)
  await settle()
  expect(exported.format).toBe(RGBA_ASTC_4x4_Format)
  const shared = await withKtx2Levels(exported)
  expect([shared.format, shared.mipmaps![0]!.data.length]).toEqual([RGBAFormat, 8 * 8 * 4])
})

test('a file that three keeps in its cache is transcoded again for the next device', async () => {
  Cache.enabled = true
  const first = await device('texture-compression-astc')
  // The second goes through the loader for sides that a compressed texture cannot have.
  for (side of [8, 6]) {
    const url = URL_OF(`oak-${side}`)
    first.use()
    const decoded = await ktx2Loader.loadLevels(url)
    expect(decoded.format).toBe(side === 8 ? RGBA_ASTC_4x4_Format : (RGBAFormat as never))
    await device('texture-compression-bc')
    const again = await ktx2Loader.loadLevels(url)
    expect(again.format).toBe(side === 8 ? RGBA_BPTC_Format : (RGBAFormat as never))
    expect(requests.filter((request) => request === url)).toHaveLength(1)
  }
})

test('levels freed after an upload come back from a file in the cache of three', async () => {
  Cache.enabled = true
  const { show } = await device('texture-compression-astc')
  const finish = await ktx2Loader.loadManagedAsync(URL_OF('oak'))
  show(finish)
  const read = await withKtx2Levels(finish)
  expect(read).not.toBe(finish)
  expect(read.mipmaps![0]).not.toBe(finish.mipmaps![0])
  expect(Object.getOwnPropertyDescriptor(read.mipmaps![0]!, 'data')).toHaveProperty('value')
})

const pixelOf = ({ mipmaps }: Texture) =>
  Array.from((mipmaps![0] as { data: Uint8Array }).data.subarray(0, 4))

/** An export has a renderer of its own, which the shared loader has never been given. */
async function reader(viewer: { use: () => boolean }, ...features: string[]) {
  const own = await device(...features)
  viewer.use()
  return own
}

for (const uploaded of [false, true]) {
  const when = uploaded ? 'after' : 'before'
  test(`BC to ETC2 to uncompressed: every reader gets pixels ${when} the first upload`, async () => {
    const bc = await device('texture-compression-bc')
    const finish = await ktx2Loader.loadManagedAsync(URL_OF('oak'))
    expect(finish.format).toBe(RGBA_BPTC_Format)
    if (uploaded) expect(bc.show(finish)).toEqual(['bc7-rgba-unorm 8x8'])

    // The levels in memory, or those that were freed, are of a device that is gone.
    const etc2 = await device('texture-compression-etc2')
    const second = await withKtx2Levels(finish)
    expect(second.format).toBe(RGBA_ETC2_EAC_Format)
    expect(etc2.show(second)).toEqual(['etc2-rgba8unorm 8x8'])

    const plain = await device()
    const third = await withKtx2Levels(finish)
    expect(third.format).toBe(RGBAFormat as never)
    expect(pixelOf(third)).toEqual(OAK)
    expect(plain.show(third)).toEqual(['rgba8unorm 8x8'])
    // The texture of the scene is left to the viewer.
    expect(finish.format).toBe(RGBA_BPTC_Format)
  })

  test(`an export on a lesser device than the viewer gets pixels ${when} the first upload`, async () => {
    const viewer = await device('texture-compression-bc')
    const finish = await ktx2Loader.loadManagedAsync(URL_OF('oak'))
    if (uploaded) viewer.show(finish)
    const own = await reader(viewer)
    const read = await withKtx2Levels(finish, own.renderer)
    expect(read.format).toBe(RGBAFormat as never)
    expect(pixelOf(read)).toEqual(OAK)
    expect(own.show(read)).toEqual(['rgba8unorm 8x8'])
    // The loader still transcodes for the viewer.
    expect((await ktx2Loader.loadLevels(URL_OF('ash'))).format).toBe(RGBA_BPTC_Format)
  })
}

test('an export that reads the levels in memory takes them as they are', async () => {
  const viewer = await device('texture-compression-bc')
  const finish = await ktx2Loader.loadManagedAsync(URL_OF('oak'))
  const own = await reader(viewer, 'texture-compression-bc')
  expect(await withKtx2Levels(finish, own.renderer)).toBe(finish)
  expect(requests.filter((url) => url.endsWith('.ktx2'))).toHaveLength(1)
})

test('a texture from inside a model fails an export that cannot read it, and is never black', async () => {
  const viewer = await device('texture-compression-bc')
  const embedded = await new Promise<CompressedTexture>((resolve, reject) =>
    ktx2Loader.parse(ktx2File(8).buffer, resolve, reject),
  )
  embedded.name = 'sofa'
  const same = await reader(viewer, 'texture-compression-bc')
  expect(await withKtx2Levels(embedded, same.renderer)).toBe(embedded)
  const lesser = await reader(viewer)
  await expect(withKtx2Levels(embedded, lesser.renderer)).rejects.toThrow('"sofa"')
})
