import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { configureArtifactStore } from '@pascal-app/core'
import { type Line, type Material, type Mesh, MeshPhongMaterial, MeshStandardMaterial } from 'three'
import { RobotAssetRefused } from './descriptions'
import { ROBOT_MESH_MAX_BYTES } from './limits'
import { loadRobotMesh } from './object'
import { RobotReadFailed, readRobotAsset } from './transport'

/**
 * Every read a robot makes goes through `readRobotAsset`: the asset policy on the URL as written
 * and as the resolver answers it, no redirect followed, a deadline, and the caller's abort. A mesh
 * file is parsed from the bytes read, and what it would pull in is never requested. The network is
 * a stand-in `fetch` that records what it is asked.
 */

const ORIGINS = 'PASCAL_ALLOWED_ASSET_ORIGINS'
const CDN = 'https://cdn.example.com'
const ARTIFACT = `artifact://${'a'.repeat(64)}`

type Answer = (url: string, init: RequestInit | undefined) => Response | Promise<Response>

/** A stand-in network: each request is recorded with its options, then answered. */
function network(answer: Answer) {
  const requests: Array<{ url: string; init: RequestInit | undefined }> = []
  const spy = spyOn(globalThis, 'fetch').mockImplementation((async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = input instanceof Request ? input.url : String(input)
    requests.push({ url, init })
    return answer(url, init)
  }) as typeof fetch)
  return { requests, restore: () => spy.mockRestore() }
}

/** A server that redirects `from` to `to`, as fetch would see it for the redirect mode asked. */
const redirecting =
  (from: string, to: string, body: string): Answer =>
  (url, init) => {
    if (url !== from) return new Response(body)
    if (init?.redirect === 'error') throw new TypeError('unexpected redirect')
    return fetch(to)
  }

let previous: string | undefined
let restore: () => void = () => {}
beforeEach(() => {
  previous = process.env[ORIGINS]
  process.env[ORIGINS] = CDN
})
afterEach(() => {
  restore()
  restore = () => {}
  if (previous === undefined) delete process.env[ORIGINS]
  else process.env[ORIGINS] = previous
  configureArtifactStore(null)
})

describe('a read', () => {
  test('that is redirected fails, and the redirect target is never requested', async () => {
    const net = network(
      redirecting(`${CDN}/arm.urdf`, 'https://elsewhere.example/arm.urdf', '<robot/>'),
    )
    restore = net.restore
    const read = readRobotAsset(`${CDN}/arm.urdf`)
    await expect(read).rejects.toBeInstanceOf(RobotReadFailed)
    expect(net.requests.map(({ url }) => url)).toEqual([`${CDN}/arm.urdf`])
    expect(net.requests[0]?.init?.redirect).toBe('error')
  })

  test('whose resolver answers with a disallowed origin is refused, and nothing is fetched', async () => {
    const net = network(() => new Response('<robot/>'))
    restore = net.restore
    configureArtifactStore({
      url: () => 'https://elsewhere.example/stored/arm.urdf?token=secret',
      put: async (sha256) => sha256,
      text: async () => null,
    })
    const refused = await readRobotAsset(ARTIFACT).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(RobotAssetRefused)
    expect((refused as RobotAssetRefused).url).toBe(
      'https://elsewhere.example/stored/arm.urdf?token=secret',
    )
    // Diagnostics never carry the query string.
    expect((refused as Error).message).not.toContain('secret')
    expect(net.requests).toEqual([])
  })

  test('of a resolved artifact on an allowed origin fetches the answer', async () => {
    const net = network(() => new Response('bytes'))
    restore = net.restore
    configureArtifactStore({
      url: () => `${CDN}/stored/arm.urdf`,
      put: async (sha256) => sha256,
      text: async () => null,
    })
    expect(new TextDecoder().decode(await readRobotAsset(ARTIFACT))).toBe('bytes')
    expect(net.requests.map(({ url }) => url)).toEqual([`${CDN}/stored/arm.urdf`])
  })

  test('answered with an error status fails, and its body is not downloaded', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true
      },
    })
    const net = network(() => new Response(body, { status: 500 }))
    restore = net.restore
    const failure = await readRobotAsset(`${CDN}/arm.urdf`).catch((error: unknown) => error)
    expect((failure as RobotReadFailed).reason).toBe('it answered 500')
    expect(cancelled).toBe(true)
  })

  test('past its byte limit fails as it streams, and the rest is never read', async () => {
    const chunk = new Uint8Array(64 * 1024)
    let pulled = 0
    let cancelled = false
    // A body that never ends: only a read that counts as it goes can refuse it.
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++
          controller.enqueue(chunk)
        },
        cancel() {
          cancelled = true
        },
      })
    const net = network(() => new Response(endless()))
    restore = net.restore
    const failure = await readRobotAsset(`${CDN}/huge.stl`, undefined, 256 * 1024).catch(
      (error: unknown) => error,
    )
    expect((failure as RobotReadFailed).reason).toBe('it is larger than 0.25 MB')
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThanOrEqual(6)
  })

  test('that says it is past the limit is refused before its body is read', async () => {
    let pulled = 0
    // No read ahead: a pull is a read of ours.
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled++
        },
      },
      { highWaterMark: 0 },
    )
    const net = network(
      () => new Response(body, { headers: { 'content-length': String(ROBOT_MESH_MAX_BYTES + 1) } }),
    )
    restore = net.restore
    const failure = await loadRobotMesh(`${CDN}/huge.stl`, 'stl').catch((error: unknown) => error)
    expect((failure as RobotReadFailed).reason).toBe('it is larger than 64 MB')
    expect(pulled).toBe(0)
  })

  test("aborted by its caller stops the request and rejects with the caller's reason", async () => {
    let asked!: () => void
    const requested = new Promise<void>((resolve) => (asked = resolve))
    const net = network(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          asked()
        }),
    )
    restore = net.restore
    const caller = new AbortController()
    const read = readRobotAsset(`${CDN}/arm.urdf`, caller.signal).catch((error: unknown) => error)
    await requested
    caller.abort(new Error('replaced'))
    expect(await read).toEqual(new Error('replaced'))
    expect(net.requests[0]?.init?.signal?.aborted).toBe(true)
  })
})

describe('a mesh file', () => {
  test('named directly is held to the policy too', async () => {
    const net = network(() => new Response('solid x\nendsolid x\n'))
    restore = net.restore
    await expect(loadRobotMesh('https://elsewhere.example/arm.stl', 'stl')).rejects.toBeInstanceOf(
      RobotAssetRefused,
    )
    await expect(loadRobotMesh('http://example.org/arm.stl', 'stl')).rejects.toBeInstanceOf(
      RobotAssetRefused,
    )
    expect(net.requests).toEqual([])
  })

  test('is parsed from the bytes read: an STL', async () => {
    const triangle =
      'solid t\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid t\n'
    const net = network(() => new Response(triangle))
    restore = net.restore
    const mesh = (await loadRobotMesh(`${CDN}/t.stl`, 'stl')) as Mesh
    expect(mesh.geometry.getAttribute('position').count).toBe(3)
    expect(net.requests.map(({ url }) => url)).toEqual([`${CDN}/t.stl`])
  })

  test("an OBJ's own materials give way to the URDF's: one shared is freed once, one a line draws with is kept", async () => {
    const obj = [
      'v 0 0 0',
      'v 1 0 0',
      'v 0 1 0',
      'o first',
      'usemtl paint',
      'f 1 2 3',
      'o second',
      'usemtl paint',
      'f 1 3 2',
    ].join('\n')
    const net = network(() => new Response(obj))
    restore = net.restore
    const freed: Material[] = []
    const dispose = spyOn(MeshPhongMaterial.prototype, 'dispose').mockImplementation(function (
      this: Material,
    ) {
      freed.push(this)
    })
    try {
      const urdf = new MeshStandardMaterial()
      const group = await loadRobotMesh(`${CDN}/two.obj`, 'obj', urdf)
      const meshes = group.children as Mesh[]
      expect(meshes.map((mesh) => mesh.material)).toEqual([urdf, urdf])
      expect(freed).toHaveLength(1)

      freed.length = 0
      const net2 = network(() => new Response(`${obj}\no edge\nusemtl paint\nl 1 2\n`))
      const withLine = await loadRobotMesh(`${CDN}/line.obj`, 'obj', urdf)
      net2.restore()
      const line = withLine.children.find((child) => (child as Line).isLine) as Line
      expect(line.material).toBeInstanceOf(MeshPhongMaterial)
      expect(freed).toEqual([])
    } finally {
      dispose.mockRestore()
    }
  })

  test('a glTF that names its buffer by URL is refused, and the buffer is never requested', async () => {
    const gltf = {
      asset: { version: '2.0' },
      // On the allowed origin: a glTF reads no file but its own, wherever it is.
      buffers: [{ uri: `${CDN}/arm.bin`, byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteLength: 36 }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    }
    const net = network(() => new Response(JSON.stringify(gltf)))
    restore = net.restore
    const refused = await loadRobotMesh(`${CDN}/arm.gltf`, 'gltf').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(RobotAssetRefused)
    expect((refused as RobotAssetRefused).url).toBe(`${CDN}/arm.bin`)
    expect(net.requests.map(({ url }) => url)).toEqual([`${CDN}/arm.gltf`])
  })

  test("a GLB's image registered after its parse was abandoned is revoked at once", async () => {
    const net = network(() => new Response(glbWithImage()))
    restore = net.restore
    const abandon = new AbortController()
    const made: string[] = []
    const createObjectURL = URL.createObjectURL.bind(URL)
    // The robot is abandoned as the image's object URL is made, before its loader asks for it.
    const created = spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = createObjectURL(blob)
      made.push(url)
      abandon.abort(new Error('replaced'))
      return url
    })
    const revoked = spyOn(URL, 'revokeObjectURL')
    // The abandoned parse goes on and reports its image as not loaded: the last thing it does.
    let finished!: () => void
    const parseEnded = new Promise<void>((resolve) => (finished = resolve))
    let revokedFirst = false
    const errors = spyOn(console, 'error').mockImplementation(() => {
      revokedFirst = revoked.mock.calls.some(([url]) => url === made[0])
      finished()
    })
    try {
      const outcome = await loadRobotMesh(
        `${CDN}/arm.glb`,
        'gltf',
        undefined,
        abandon.signal,
      ).catch((error: unknown) => error)
      expect(outcome).toEqual(new Error('replaced'))
      await parseEnded
      expect(made).toHaveLength(1)
      // Revoked when it was registered, before the parse got as far as loading it.
      expect(revokedFirst).toBe(true)
    } finally {
      created.mockRestore()
      revoked.mockRestore()
      errors.mockRestore()
    }
  })

  test("a GLB's embedded image is read from its own bytes, and its object URL is revoked", async () => {
    const net = network(() => new Response(glbWithImage()))
    restore = net.restore
    const made: string[] = []
    const createObjectURL = URL.createObjectURL.bind(URL)
    const created = spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      const url = createObjectURL(blob)
      made.push(url)
      return url
    })
    const revoked = spyOn(URL, 'revokeObjectURL')
    // The test runtime has no image decoder: the image fails, which three reports and survives.
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const scene = await loadRobotMesh(`${CDN}/arm.glb`, 'gltf')
      let meshes = 0
      scene.traverse((object) => {
        if ((object as Mesh).isMesh) meshes++
      })
      expect(meshes).toBe(1)
      expect(made).toHaveLength(1)
      expect(revoked.mock.calls.map(([url]) => url)).toContain(made[0]!)
      expect(net.requests.map(({ url }) => url)).toEqual([`${CDN}/arm.glb`])
    } finally {
      created.mockRestore()
      revoked.mockRestore()
      errors.mockRestore()
    }
  })
})

/** A GLB holding one triangle and one image, both in its binary chunk. */
function glbWithImage(): ArrayBuffer {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const binary = new Uint8Array(44)
  binary.set(new Uint8Array(positions.buffer), 0)
  binary.set(image, 36)
  const json = new TextEncoder().encode(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: binary.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: image.byteLength },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
      ],
      images: [{ bufferView: 1, mimeType: 'image/png' }],
      textures: [{ source: 0 }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    }),
  )
  const jsonLength = Math.ceil(json.byteLength / 4) * 4
  const total = 12 + 8 + jsonLength + 8 + binary.byteLength
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonLength, true)
  view.setUint32(16, 0x4e4f534a, true)
  out.fill(0x20, 20, 20 + jsonLength)
  out.set(json, 20)
  view.setUint32(20 + jsonLength, binary.byteLength, true)
  view.setUint32(24 + jsonLength, 0x004e4942, true)
  out.set(binary, 28 + jsonLength)
  return out.buffer
}
