import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import {
  __resetAllowedOriginsCacheForTests,
  ALLOWED_ORIGINS_ENV,
  ItemNode,
  loadAssetUrl,
  ScanNode,
} from '@pascal-app/core'
import { resolveCdnUrl } from '@pascal-app/viewer'
import { Cache } from 'three'
import { GLTFLoader as DreiGLTFLoader } from 'three-stdlib'
import { ItemGLTFLoader } from './model-loader'

const originalFetch = globalThis.fetch
const originalProgressEvent = globalThis.ProgressEvent
const originalCreateElementNS = globalThis.document?.createElementNS?.bind(globalThis.document)

if (typeof globalThis.ProgressEvent === 'undefined') {
  globalThis.ProgressEvent = class TestProgressEvent extends Event {} as typeof ProgressEvent
}

const MODEL_ORIGIN = 'https://models.example.test'
const MODEL_URL = `${MODEL_ORIGIN}/items/chair.gltf`
const GLB_URL = `${MODEL_ORIGIN}/items/chair.glb`
const RELATIVE_BUFFER = `${MODEL_ORIGIN}/items/positions.bin`
const RELATIVE_IMAGE = `${MODEL_ORIGIN}/items/tex.png`
const PRIVATE_BUFFER = 'http://192.168.1.50/mesh.bin'
const PRIVATE_IMAGE = 'http://10.0.0.8/tex.png'
const LINK_LOCAL_BUFFER = 'http://169.254.169.254/latest/meta-data/'
const OTHER_ORIGIN_BUFFER = 'https://other.example.test/mesh.bin'
const LOOKALIKE_ORIGIN_BUFFER = 'https://models.example.test.evil.test/mesh.bin'
const LOCALHOST_SUFFIX_BUFFER = 'http://127.0.0.1.example.test/mesh.bin'

const TRIANGLE = new Uint8Array(36)

type Loadable = {
  load: (
    url: string,
    onLoad: (gltf: unknown) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (error: unknown) => void,
  ) => void
}

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalCreateElementNS) globalThis.document.createElementNS = originalCreateElementNS
  else delete (globalThis as { document?: Document }).document
  Cache.clear()
  delete process.env[ALLOWED_ORIGINS_ENV]
  __resetAllowedOriginsCacheForTests()
})

afterAll(() => {
  globalThis.ProgressEvent = originalProgressEvent
})

function gltfDocument(bufferUri: string, imageUri: string) {
  return {
    asset: { version: '2.0' },
    buffers: [{ uri: bufferUri, byteLength: TRIANGLE.byteLength }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: TRIANGLE.byteLength }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [0, 0, 0],
      },
    ],
    images: [{ uri: imageUri }],
    samplers: [{}],
    textures: [{ sampler: 0, source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  }
}

function glb(json: string): ArrayBuffer {
  const encoded = new TextEncoder().encode(json)
  const chunkLength = Math.ceil(encoded.length / 4) * 4
  const buffer = new ArrayBuffer(20 + chunkLength)
  const header = new DataView(buffer)
  header.setUint32(0, 0x46546c67, true)
  header.setUint32(4, 2, true)
  header.setUint32(8, buffer.byteLength, true)
  header.setUint32(12, chunkLength, true)
  header.setUint32(16, 0x4e4f534a, true)
  const chunk = new Uint8Array(buffer, 20)
  chunk.fill(0x20)
  chunk.set(encoded)
  return buffer
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

type ImgElement = {
  crossOrigin?: string
  fetchPriority?: string
  src: string
  addEventListener: (type: string, listener: (event: Event) => void) => void
  removeEventListener: (type: string, listener: (event: Event) => void) => void
  dispatchEvent: (event: Event) => boolean
}

/**
 * Records every URL the loaders hand to fetch or assign to an image's src.
 * ImageLoader (three's texture path when createImageBitmap is absent) loads by
 * setting img.src. This runtime has no document, so the stand-in is only that
 * assignment. Responses stay in memory.
 */
function recordRequests(bodies: Map<string, BodyInit>): string[] {
  const requested: string[] = []
  const note = (url: string) => {
    requested.push(url)
  }

  const createElementNS = (namespace: string, name: string) => {
    if (originalCreateElementNS && name !== 'img') return originalCreateElementNS(namespace, name)
    const listeners = new Map<string, Set<(event: Event) => void>>()
    let src = ''
    const element = {
      addEventListener(type: string, listener: (event: Event) => void) {
        const bucket = listeners.get(type) ?? new Set()
        bucket.add(listener)
        listeners.set(type, bucket)
      },
      removeEventListener(type: string, listener: (event: Event) => void) {
        listeners.get(type)?.delete(listener)
      },
      dispatchEvent(event: Event) {
        for (const listener of listeners.get(event.type) ?? []) listener.call(element, event)
        return true
      },
    }
    Object.defineProperty(element, 'src', {
      configurable: true,
      get: () => src,
      set: (value: string) => {
        src = String(value)
        note(src)
        queueMicrotask(() => element.dispatchEvent(new Event('error')))
      },
    })
    return element as ImgElement
  }

  globalThis.document = {
    createElementNS,
  } as Document

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input)
    note(url)
    const body = bodies.get(url)
    if (body !== undefined) return new Response(body, { status: 200 })
    return new Response(TRIANGLE, { status: 200 })
  }) as typeof fetch

  return requested
}

async function loadModel(loader: Loadable, url: string) {
  await new Promise<void>((resolve) => {
    const finish = () => resolve()
    try {
      loader.load(url, finish, undefined, finish)
    } catch {
      finish()
    }
    setTimeout(finish, 2_000)
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
}

function expectAbsent(requested: readonly string[], forbidden: readonly string[]) {
  const hits = requested.filter((url) => forbidden.some((blocked) => url === blocked))
  expect(hits).toEqual([])
}

const placedItem = () => new ItemGLTFLoader(undefined, [])

describe('placed item models do not fetch nested URLs the asset allowlist rejects', () => {
  test('an allowlisted model URL still names a private-network buffer and image', async () => {
    const node = ItemNode.parse({
      id: 'item_chair',
      type: 'item',
      asset: {
        id: 'chair',
        category: 'seating',
        name: 'Chair',
        thumbnail: '',
        src: MODEL_URL,
        dimensions: [1, 1, 1],
      },
    })
    const resolved = resolveCdnUrl(node.asset.src)
    expect(resolved).toBe(MODEL_URL)

    const document = JSON.stringify(gltfDocument(PRIVATE_BUFFER, PRIVATE_IMAGE))
    const requested = recordRequests(new Map([[MODEL_URL, document]]))
    await loadModel(placedItem(), resolved!)

    expect(requested).toContain(MODEL_URL)
    expectAbsent(requested, [PRIVATE_BUFFER, PRIVATE_IMAGE])
  })

  test('a glTF binary with the same nested addresses is not fetched either', async () => {
    const bytes = glb(JSON.stringify(gltfDocument(LINK_LOCAL_BUFFER, PRIVATE_IMAGE)))
    const requested = recordRequests(new Map([[GLB_URL, bytes]]))
    await loadModel(placedItem(), GLB_URL)

    expect(requested).toContain(GLB_URL)
    expectAbsent(requested, [LINK_LOCAL_BUFFER, PRIVATE_IMAGE])
  })

  test('an http name that only looks like loopback is not requested', async () => {
    const url = `${MODEL_ORIGIN}/items/loopback-lookalike.gltf`
    const requested = recordRequests(
      new Map([[url, JSON.stringify(gltfDocument(LOCALHOST_SUFFIX_BUFFER, PRIVATE_IMAGE))]]),
    )
    await loadModel(placedItem(), url)
    expect(requested).toContain(url)
    expectAbsent(requested, [LOCALHOST_SUFFIX_BUFFER, PRIVATE_IMAGE])
  })

  test('a nested https URL outside the configured origin allowlist is not requested', async () => {
    process.env[ALLOWED_ORIGINS_ENV] = MODEL_ORIGIN
    __resetAllowedOriginsCacheForTests()

    const document = JSON.stringify(gltfDocument(OTHER_ORIGIN_BUFFER, 'tex.png'))
    const requested = recordRequests(new Map([[MODEL_URL, document]]))
    await loadModel(placedItem(), MODEL_URL)

    expect(requested).toContain(MODEL_URL)
    expect(requested).toContain(RELATIVE_IMAGE)
    expectAbsent(requested, [OTHER_ORIGIN_BUFFER, LOOKALIKE_ORIGIN_BUFFER])
  })

  test('a lookalike https origin is not requested when the model origin is allowlisted', async () => {
    process.env[ALLOWED_ORIGINS_ENV] = MODEL_ORIGIN
    __resetAllowedOriginsCacheForTests()

    const document = JSON.stringify(gltfDocument('positions.bin', LOOKALIKE_ORIGIN_BUFFER))
    const requested = recordRequests(new Map([[MODEL_URL, document]]))
    await loadModel(placedItem(), MODEL_URL)

    expect(requested).toContain(MODEL_URL)
    expect(requested).toContain(RELATIVE_BUFFER)
    expectAbsent(requested, [LOOKALIKE_ORIGIN_BUFFER])
  })

  test('relative buffer and image URIs stay on the model origin and are still requested', async () => {
    const document = JSON.stringify(gltfDocument('positions.bin', 'tex.png'))
    const requested = recordRequests(new Map([[MODEL_URL, document]]))
    await loadModel(placedItem(), MODEL_URL)

    expect(requested).toContain(MODEL_URL)
    expect(requested).toContain(RELATIVE_BUFFER)
    expect(requested).toContain(RELATIVE_IMAGE)
  })
})

describe('scan and capture glTF loads do not fetch nested URLs the asset allowlist rejects', () => {
  test('a shared scan whose model URL is allowlisted still requests nested private-network URLs', async () => {
    const node = ScanNode.parse({
      id: 'scan_room',
      type: 'scan',
      url: MODEL_URL,
    })
    const resolved = await loadAssetUrl(node.url!)
    expect(resolved).toBe(MODEL_URL)

    const document = JSON.stringify(gltfDocument(PRIVATE_BUFFER, PRIVATE_IMAGE))
    const requested = recordRequests(new Map([[MODEL_URL, document]]))
    // useGLTF (scans, capture room models, baked scenes) loads with three-stdlib's GLTFLoader.
    await loadModel(new DreiGLTFLoader(), resolved!)

    expect(requested).toContain(MODEL_URL)
    expectAbsent(requested, [PRIVATE_BUFFER, PRIVATE_IMAGE])
  })

  test('relative resources on the model origin are still requested', async () => {
    const document = JSON.stringify(gltfDocument('positions.bin', 'tex.png'))
    const requested = recordRequests(new Map([[MODEL_URL, document]]))
    await loadModel(new DreiGLTFLoader(), MODEL_URL)

    expect(requested).toContain(RELATIVE_BUFFER)
    expect(requested).toContain(RELATIVE_IMAGE)
  })

  test('a nested https URL outside the configured origin allowlist is not requested', async () => {
    process.env[ALLOWED_ORIGINS_ENV] = MODEL_ORIGIN
    __resetAllowedOriginsCacheForTests()

    const document = JSON.stringify(gltfDocument(OTHER_ORIGIN_BUFFER, 'tex.png'))
    const requested = recordRequests(new Map([[MODEL_URL, document]]))
    await loadModel(new DreiGLTFLoader(), MODEL_URL)

    expect(requested).toContain(RELATIVE_IMAGE)
    expectAbsent(requested, [OTHER_ORIGIN_BUFFER])
  })
})
