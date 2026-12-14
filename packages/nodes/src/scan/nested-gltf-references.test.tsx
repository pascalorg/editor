import { afterEach, expect, test } from 'bun:test'
import {
  __resetAllowedOriginsCacheForTests,
  ALLOWED_ORIGINS_ENV,
  allowedAssetUrl,
  ScanNode,
} from '@pascal-app/core'
import { getViewerConfig, useGLTFKTX2, useViewer } from '@pascal-app/viewer'
import { useGLTF } from '@react-three/drei'
import { act, create } from '@react-three/test-renderer'
import { Component, type ReactNode, Suspense } from 'react'
import { Cache } from 'three'
import { ItemGLTFLoader } from '../item/model-loader'
import { ScanRenderer } from './renderer'

/**
 * A shared scan, item, baked scene, walkthrough, or capture model whose own
 * address the asset allowlist accepts can still name a buffer or image the
 * allowlist rejects. Loading it must not request that address.
 *
 * Entry points that parse a glTF and follow those addresses:
 * - scan meshes (`ScanRenderer` → `useGLTFKTX2`)
 * - baked scenes, their walkthrough, and capture room models (`useGLTFKTX2`)
 * - placed items (`ItemGLTFLoader`)
 */

const PRIVATE_BUFFER = 'http://192.0.2.1/private-buffer'
const PRIVATE_IMAGE = 'http://192.0.2.1/private-image'
const USERINFO_IMAGE = 'http://127.0.0.1@198.51.100.20/userinfo'
const SCHEME_RELATIVE_IMAGE = '//203.0.113.9/scheme-relative'
const OFF_ALLOWLIST_HTTPS = 'https://203.0.113.5/off-allowlist'

const recorded: string[] = []

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function decoderUrl(url: string): boolean {
  const { dracoPath, basisPath } = getViewerConfig().decoders
  return Boolean(
    (dracoPath && url.startsWith(dracoPath)) || (basisPath && url.startsWith(basisPath)),
  )
}

/** A data or blob URL is the loader answering itself. It does not contact a host. */
function contactsAHost(url: string): boolean {
  return !url.startsWith('data:') && !url.startsWith('blob:')
}

/** Host requests the asset allowlist would refuse. */
function refusedRequests(urls: string[]): string[] {
  return urls.filter(
    (url) => contactsAHost(url) && !decoderUrl(url) && allowedAssetUrl(url) === undefined,
  )
}

function gltfDocument(bufferUri: string, images: string[]): string {
  const material: Record<string, unknown> = {
    pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
  }
  if (images.length > 1) material.normalTexture = { index: 1 }
  if (images.length > 2) material.emissiveTexture = { index: 2 }
  return JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    materials: [material],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    textures: images.map((_, index) => ({ source: index })),
    images: images.map((uri) => ({ uri })),
    buffers: [{ uri: bufferUri, byteLength: 36 }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 3,
        type: 'VEC3',
        max: [1, 1, 0],
        min: [0, 0, 0],
      },
    ],
  })
}

class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

function HookLoad({ url }: { url: string }) {
  useGLTFKTX2(url)
  return null
}

function installDomStub() {
  const previousDocument = globalThis.document
  const previousProgress = globalThis.ProgressEvent
  const element = () => {
    const listeners = new Map<string, Array<(event: unknown) => void>>()
    const node: Record<string, unknown> = {
      style: {},
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(
          type,
          (listeners.get(type) ?? []).filter((listener) => listener !== fn),
        )
      },
    }
    let src = ''
    Object.defineProperty(node, 'src', {
      get: () => src,
      set(value: string) {
        src = String(value)
        recorded.push(src)
        queueMicrotask(() => {
          for (const listener of listeners.get('error') ?? []) listener({ type: 'error' })
        })
      },
    })
    return node
  }
  Object.assign(globalThis, {
    document: {
      body: { style: {} },
      querySelector: () => null,
      // ImageLoader asks the document for an element, then assigns `src`.
      // That assignment is the image request. No `createElement`, so the
      // test renderer keeps its own canvas.
      createElementNS: () => element(),
    },
  })
  globalThis.requestAnimationFrame ??= () => 0
  globalThis.cancelAnimationFrame ??= () => {}
  globalThis.ProgressEvent ??= class extends Event {
    constructor(type: string, init?: ProgressEventInit) {
      super(type)
      Object.assign(this, init)
    }
  } as typeof ProgressEvent
  return () => {
    if (previousDocument === undefined) Reflect.deleteProperty(globalThis, 'document')
    else globalThis.document = previousDocument
    if (previousProgress === undefined) Reflect.deleteProperty(globalThis, 'ProgressEvent')
    else globalThis.ProgressEvent = previousProgress
  }
}

function installFetchRecorder(modelOrigin: string) {
  const original = globalThis.fetch
  const cacheEnabled = Cache.enabled
  Cache.enabled = false
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input)
    recorded.push(url)
    if (url.startsWith(modelOrigin)) return original(input, init)
    // Answer without contacting that host. A 200 still means the loader
    // issued the request; the assertion is that it must not.
    return new Response(new Uint8Array(36), { status: 200 })
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
    Cache.enabled = cacheEnabled
  }
}

async function flushLoad() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })
}

async function mount(node: ReactNode) {
  // A nested buffer the loader still requests rejects the glTF. That rejection
  // is the bug's symptom; the assertion is whether the address was requested.
  try {
    const renderer = await create(
      <Boundary>
        <Suspense fallback={null}>{node}</Suspense>
      </Boundary>,
    )
    await flushLoad()
    try {
      await renderer.unmount()
    } catch {
      // The headless renderer has no animation-frame clock to cancel.
    }
  } catch {
    // Load rejected after the nested request was issued.
  }
}

async function loadThroughScan(url: string) {
  const node = ScanNode.parse({ id: 'scan_nested', type: 'scan', url })
  useViewer.setState({ showScans: true })
  await mount(<ScanRenderer node={node} />)
  useGLTF.clear(url)
}

async function loadThroughHook(url: string) {
  await mount(<HookLoad url={url} />)
  useGLTF.clear(url)
}

async function loadThroughItem(url: string) {
  const loader = new ItemGLTFLoader()
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1000)
    loader.load(
      url,
      () => {
        clearTimeout(timer)
        resolve()
      },
      undefined,
      () => {
        clearTimeout(timer)
        resolve()
      },
    )
  })
}

let restoreDom: (() => void) | undefined
let restoreFetch: (() => void) | undefined
let server: ReturnType<typeof Bun.serve> | undefined
const previousAllowlist = process.env[ALLOWED_ORIGINS_ENV]
const previousViewer = useViewer.getState()

afterEach(() => {
  restoreFetch?.()
  restoreFetch = undefined
  restoreDom?.()
  restoreDom = undefined
  server?.stop(true)
  server = undefined
  if (previousAllowlist === undefined) delete process.env[ALLOWED_ORIGINS_ENV]
  else process.env[ALLOWED_ORIGINS_ENV] = previousAllowlist
  __resetAllowedOriginsCacheForTests()
  useViewer.setState(previousViewer, true)
  recorded.length = 0
})

test('loading a scan, a viewer model, or an item does not request a nested address the asset allowlist rejects', async () => {
  const documents = new Map<string, string>([
    [
      '/open.gltf',
      gltfDocument(PRIVATE_BUFFER, [PRIVATE_IMAGE, USERINFO_IMAGE, SCHEME_RELATIVE_IMAGE]),
    ],
    ['/locked.gltf', gltfDocument(OFF_ALLOWLIST_HTTPS, [PRIVATE_IMAGE])],
  ])
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const body = documents.get(new URL(request.url).pathname)
      if (!body) return new Response('missing', { status: 404 })
      return new Response(body, { headers: { 'content-type': 'model/gltf+json' } })
    },
  })
  const origin = `http://127.0.0.1:${server.port}`
  restoreDom = installDomStub()
  restoreFetch = installFetchRecorder(origin)

  const violations: string[] = []
  const check = async (label: string, modelUrl: string, load: () => Promise<void>) => {
    recorded.length = 0
    await load()
    if (!recorded.some((url) => url.startsWith(modelUrl))) {
      violations.push(`${label} did not load the model`)
    }
    const refused = refusedRequests(recorded)
    if (refused.length > 0) violations.push(`${label} requested ${refused.join(', ')}`)
  }

  const openUrl = `${origin}/open.gltf`
  await check('scan', openUrl, () => loadThroughScan(openUrl))
  const hookUrl = `${origin}/open.gltf?caller=hook`
  await check('viewer glTF hook', hookUrl, () => loadThroughHook(hookUrl))
  await check('item', openUrl, () => loadThroughItem(openUrl))

  process.env[ALLOWED_ORIGINS_ENV] = 'https://assets.example.test'
  __resetAllowedOriginsCacheForTests()
  const lockedUrl = `${origin}/locked.gltf`
  await check('scan with an origin allowlist', lockedUrl, () => loadThroughScan(lockedUrl))
  await check('item with an origin allowlist', lockedUrl, () => loadThroughItem(lockedUrl))

  expect(violations).toEqual([])
})
