import { afterAll, afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import {
  clearMaterialCache,
  drainTexturePrewarmQueue,
  hasPendingTexturePrewarm,
} from '@pascal-app/viewer'
import {
  BufferGeometry,
  Cache,
  DefaultLoadingManager,
  Group,
  ImageBitmapLoader,
  LoadingManager,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Texture,
} from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import {
  cancelItemModelLoad,
  classifyItemModelLoadFailure,
  createUnavailableItemGltf,
  getItemResourceFailures,
  getPendingItemModelLoadCount,
  getUnavailableItemAsset,
  ItemGLTFLoader,
} from './model-loader'

const originalFetch = globalThis.fetch
const originalProgressEvent = globalThis.ProgressEvent

if (typeof globalThis.ProgressEvent === 'undefined') {
  globalThis.ProgressEvent = class TestProgressEvent extends Event {} as typeof ProgressEvent
}

afterAll(() => {
  globalThis.ProgressEvent = originalProgressEvent
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

const load = (loader: ItemGLTFLoader, url: string) =>
  new Promise<
    | { kind: 'loaded'; unavailable: ReturnType<typeof getUnavailableItemAsset> }
    | { error: unknown; kind: 'error' }
  >((resolve) => {
    loader.load(
      url,
      (gltf) => resolve({ kind: 'loaded', unavailable: getUnavailableItemAsset(gltf) }),
      undefined,
      (error) => resolve({ error, kind: 'error' }),
    )
  })

const validGltf = JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{}] })

describe('classifyItemModelLoadFailure', () => {
  test('distinguishes unavailable, retryable, and unexpected failures', () => {
    expect(
      classifyItemModelLoadFailure(
        Object.assign(new Error('missing'), { response: { status: 404 } }),
      ),
    ).toBe('unavailable')
    expect(
      classifyItemModelLoadFailure(
        Object.assign(new Error('temporary'), { response: { status: 503 } }),
      ),
    ).toBe('retryable')
    expect(
      classifyItemModelLoadFailure(
        Object.assign(new Error('forbidden'), { response: { status: 403 } }),
      ),
    ).toBe('unavailable')
    expect(classifyItemModelLoadFailure(new TypeError('Failed to fetch'))).toBe('retryable')
    expect(classifyItemModelLoadFailure(new Error('Malformed glTF'))).toBe('unexpected')
  })
})

const texturedGltf = (texture: string) =>
  JSON.stringify({
    ...JSON.parse(validGltf),
    images: [{ uri: texture }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    buffers: [
      {
        byteLength: 36,
        uri: `data:application/octet-stream;base64,${Buffer.alloc(36).toString('base64')}`,
      },
    ],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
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
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  })

describe('ItemGLTFLoader', () => {
  test('preserves imported unlit lighting without changing native basic materials', async () => {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
    const gltf = await new ItemGLTFLoader().parseAsync(
      JSON.stringify({
        asset: { version: '2.0' },
        extensionsUsed: ['KHR_materials_unlit'],
        buffers: [
          {
            byteLength: positions.byteLength,
            uri: `data:application/octet-stream;base64,${Buffer.from(positions.buffer).toString('base64')}`,
          },
        ],
        bufferViews: [{ buffer: 0, byteLength: positions.byteLength }],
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
        materials: [{ extensions: { KHR_materials_unlit: {} } }, {}],
        meshes: [0, 1].map((material) => ({
          primitives: [{ attributes: { POSITION: 0 }, material }],
        })),
        nodes: [{ mesh: 0 }, { mesh: 1 }],
        scene: 0,
        scenes: [{ nodes: [0, 1] }],
      }),
      '',
    )
    const imported = (gltf.scene.children[0] as Mesh).material as MeshBasicMaterial
    const lit = (gltf.scene.children[1] as Mesh).material as MeshBasicMaterial
    expect(imported.userData.pascalImportedUnlit).toBe(true)
    expect(imported.clone().userData.pascalImportedUnlit).toBe(true)
    expect(lit.userData.pascalImportedUnlit).toBeUndefined()
    expect(new MeshBasicMaterial().userData.pascalImportedUnlit).toBeUndefined()
  })

  test('resolves missing responses as an unavailable item instead of rejecting', async () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      globalThis.fetch = mock(async () => new Response(null, { status: 404 })) as typeof fetch

      const result = await load(
        new ItemGLTFLoader(undefined, []),
        'https://example.test/missing.glb',
      )

      expect(result.kind).toBe('loaded')
      if (result.kind !== 'loaded') return
      expect(result.unavailable).toMatchObject({ url: 'https://example.test/missing.glb' })
      expect(getPendingItemModelLoadCount()).toBe(0)
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  test('resolves exhausted network failures as an unavailable item', async () => {
    const consoleError = spyOn(console, 'error').mockImplementation(() => {})
    try {
      globalThis.fetch = mock(async () => {
        throw new TypeError('Failed to fetch')
      }) as typeof fetch

      const result = await load(
        new ItemGLTFLoader(undefined, []),
        'https://example.test/offline.glb',
      )

      expect(result.kind).toBe('loaded')
      if (result.kind !== 'loaded') return
      expect(result.unavailable?.message).toBe('Failed to fetch')
      expect(getPendingItemModelLoadCount()).toBe(0)
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })

  test('keeps malformed model data on the unexpected error path', async () => {
    globalThis.fetch = mock(
      async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    ) as typeof fetch

    const result = await load(new ItemGLTFLoader(undefined, []), 'https://example.test/broken.glb')

    expect(result.kind).toBe('error')
    expect(getPendingItemModelLoadCount()).toBe(0)
  })

  test('retries a transient response and can recover', async () => {
    let attempt = 0
    globalThis.fetch = mock(async () => {
      attempt += 1
      return attempt === 1
        ? new Response(null, { status: 503 })
        : new Response(validGltf, { status: 200 })
    }) as typeof fetch

    const manager = new LoadingManager()
    let hostErrors = 0
    let hostLoads = 0
    manager.onError = () => {
      hostErrors += 1
    }
    manager.onLoad = () => {
      hostLoads += 1
    }

    const result = await load(new ItemGLTFLoader(manager, [0]), 'https://example.test/retry.glb')

    expect(result).toEqual({ kind: 'loaded', unavailable: null })
    expect(attempt).toBe(2)
    expect(hostErrors).toBe(0)
    expect(hostLoads).toBe(1)
    expect(getPendingItemModelLoadCount(manager)).toBe(0)
  })

  test('does not retry after the last consumer cancels a missing asset', async () => {
    const url = 'https://example.test/cancelled.glb'
    const request = mock(async () => {
      throw new TypeError('Failed to fetch')
    })
    globalThis.fetch = request as typeof fetch
    const manager = new LoadingManager()
    let hostLoads = 0
    manager.onLoad = () => {
      hostLoads += 1
    }

    new ItemGLTFLoader(manager, [10]).load(url, () => {
      throw new Error('cancelled load must not resolve')
    })
    await Bun.sleep(0)
    expect(getPendingItemModelLoadCount(manager)).toBe(1)
    cancelItemModelLoad(url)
    await Bun.sleep(20)

    expect(request).toHaveBeenCalledTimes(1)
    expect(hostLoads).toBe(1)
    expect(getPendingItemModelLoadCount(manager)).toBe(0)
  })

  describe('models that load at the same time', () => {
    const site = 'https://example.test/'
    /** Serves `files`, 404 for the rest, and names the failures each model is told about. */
    const failuresOf = async (files: Record<string, string>, models: string[]) => {
      const scope = globalThis as Record<string, unknown>
      const before = { bitmap: scope.createImageBitmap, self: scope.self }
      scope.createImageBitmap = async (blob: Blob) => {
        if (!blob.size) throw new Error('not a picture')
        return { width: 1, height: 1, close: () => {} }
      }
      scope.self = globalThis
      const consoleError = spyOn(console, 'error').mockImplementation(() => {})
      const asked: string[] = []
      globalThis.fetch = mock(async (request: Request | string) => {
        const url = typeof request === 'string' ? request : request.url
        if (url.startsWith('data:')) return originalFetch(url)
        asked.push(url)
        const file = files[url.slice(site.length)]
        return new Response(file ?? null, { status: file === undefined ? 404 : 200 })
      }) as unknown as typeof fetch
      try {
        const loader = new ItemGLTFLoader(undefined, [])
        const told = await Promise.all(
          models.map(
            (model) =>
              new Promise<string[]>((resolve, reject) =>
                loader.load(
                  site + model,
                  (gltf) =>
                    resolve(getItemResourceFailures(gltf).map((url) => url.slice(site.length))),
                  undefined,
                  reject,
                ),
              ),
          ),
        )
        return { told, asked: asked.map((url) => url.slice(site.length)) }
      } finally {
        consoleError.mockRestore()
        scope.createImageBitmap = before.bitmap
        scope.self = before.self
      }
    }

    test('a missing model does not mark the good ones beside it', async () => {
      const { told } = await failuresOf({ 'a.gltf': validGltf, 'c.gltf': validGltf }, [
        'a.gltf',
        'missing.gltf',
        'c.gltf',
      ])
      expect(told).toEqual([[], [], []])
    })

    test('a missing texture marks every model that uses it, fetched once, and no other', async () => {
      Cache.enabled = true
      try {
        const { told, asked } = await failuresOf(
          {
            'a.gltf': texturedGltf('lost.png'),
            'b.gltf': texturedGltf('good.png'),
            'c.gltf': texturedGltf('lost.png'),
            'good.png': 'png',
          },
          ['a.gltf', 'b.gltf', 'c.gltf'],
        )
        expect(told).toEqual([['lost.png'], [], ['lost.png']])
        expect(asked.filter((url) => url === 'lost.png')).toHaveLength(1)
      } finally {
        Cache.enabled = false
        Cache.clear()
      }
    })
  })

  test('a texture handler made on the loader’s own manager still reports a missing file', async () => {
    const scope = globalThis as Record<string, unknown>
    const before = { bitmap: scope.createImageBitmap, self: scope.self }
    scope.createImageBitmap = async () => {
      throw new Error('not a picture')
    }
    scope.self = globalThis
    const quiet = spyOn(console, 'error').mockImplementation(() => {})
    globalThis.fetch = mock(async (request: Request | string) => {
      const url = typeof request === 'string' ? request : request.url
      if (url.startsWith('data:')) return originalFetch(url)
      return url.endsWith('.gltf')
        ? new Response(texturedGltf('lost.png'), { status: 200 })
        : new Response(null, { status: 404 })
    }) as unknown as typeof fetch
    try {
      const loader = new ItemGLTFLoader(undefined, [])
      loader.manager.addHandler(/\.png$/, new ImageBitmapLoader(loader.manager))
      const failures = () =>
        new Promise<readonly string[]>((resolve, reject) =>
          loader.load(
            'https://example.test/a.gltf',
            (gltf) => resolve(getItemResourceFailures(gltf)),
            undefined,
            reject,
          ),
        )
      expect(await failures()).toEqual(['https://example.test/lost.png'])
    } finally {
      quiet.mockRestore()
      scope.createImageBitmap = before.bitmap
      scope.self = before.self
    }
  })

  test('counts concurrent transactions separately from shared URLs and other host loads', async () => {
    const request = Promise.withResolvers<Response>()
    globalThis.fetch = mock(() => request.promise) as typeof fetch
    const url = 'https://example.test/shared.glb'
    DefaultLoadingManager.itemStart(url)
    try {
      const first = load(new ItemGLTFLoader(), url)
      const second = load(new ItemGLTFLoader(), url)
      expect(getPendingItemModelLoadCount()).toBe(2)
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
      request.resolve(new Response(validGltf, { status: 200 }))
      await Promise.all([first, second])
      expect(getPendingItemModelLoadCount()).toBe(0)
    } finally {
      DefaultLoadingManager.itemEnd(url)
    }
  })

  test('keeps custom loading managers separate from the default manager', async () => {
    const firstRequest = Promise.withResolvers<Response>()
    const secondRequest = Promise.withResolvers<Response>()
    let index = 0
    globalThis.fetch = mock(() =>
      index++ === 0 ? firstRequest.promise : secondRequest.promise,
    ) as typeof fetch
    const manager = new LoadingManager()
    const ordinary = load(new ItemGLTFLoader(), 'https://example.test/default.glb')
    const custom = load(new ItemGLTFLoader(manager), 'https://example.test/custom.glb')
    expect(getPendingItemModelLoadCount()).toBe(1)
    expect(getPendingItemModelLoadCount(manager)).toBe(1)
    firstRequest.resolve(new Response(validGltf, { status: 200 }))
    await ordinary
    expect(getPendingItemModelLoadCount()).toBe(0)
    expect(getPendingItemModelLoadCount(manager)).toBe(1)
    secondRequest.resolve(new Response(validGltf, { status: 200 }))
    await custom
    expect(getPendingItemModelLoadCount(manager)).toBe(0)
  })

  test('retains one owned transaction throughout a retry and clears it on success', async () => {
    const retryStarted = Promise.withResolvers<void>()
    const retry = Promise.withResolvers<Response>()
    let attempt = 0
    globalThis.fetch = mock(async () => {
      attempt += 1
      if (attempt === 1) return new Response(null, { status: 503 })
      retryStarted.resolve()
      return retry.promise
    }) as typeof fetch
    const result = load(new ItemGLTFLoader(undefined, [0]), 'https://example.test/retry-count.glb')
    expect(getPendingItemModelLoadCount()).toBe(1)
    await retryStarted.promise
    expect(getPendingItemModelLoadCount()).toBe(1)
    retry.resolve(new Response(validGltf, { status: 200 }))
    await result
    expect(getPendingItemModelLoadCount()).toBe(0)
  })

  test('cancellation balances the count once without delivering the completed asset', async () => {
    const request = Promise.withResolvers<Response>()
    globalThis.fetch = mock(() => request.promise) as typeof fetch
    const manager = new LoadingManager()
    const ended = Promise.withResolvers<void>()
    manager.onLoad = () => ended.resolve()
    const onLoad = mock(() => {})
    const onError = mock(() => {})
    const url = 'https://example.test/cancel-in-flight.glb'
    new ItemGLTFLoader(manager).load(url, onLoad, undefined, onError)
    expect(getPendingItemModelLoadCount(manager)).toBe(1)
    cancelItemModelLoad(url)
    request.resolve(new Response(validGltf, { status: 200 }))
    await ended.promise
    expect(getPendingItemModelLoadCount(manager)).toBe(0)
    expect(onLoad).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  test('balances a synchronous loader failure', () => {
    const error = new Error('cannot start request')
    const start = spyOn(GLTFLoader.prototype, 'load').mockImplementation(() => {
      throw error
    })
    try {
      const manager = new LoadingManager()
      const onError = mock(() => {})
      const itemEnd = spyOn(manager, 'itemEnd')
      new ItemGLTFLoader(manager).load('invalid', () => {}, undefined, onError)
      expect(onError).toHaveBeenCalledWith(error)
      expect(itemEnd).toHaveBeenCalledTimes(1)
      expect(getPendingItemModelLoadCount(manager)).toBe(0)
    } finally {
      start.mockRestore()
    }
  })

  test('balances throwing consumer and manager callbacks without ending twice', () => {
    for (const failure of ['onLoad', 'onError', 'managerError', 'managerStart'] as const) {
      const error = new Error(failure)
      const manager = new LoadingManager()
      const itemEnd = spyOn(manager, 'itemEnd')
      if (failure === 'managerError')
        manager.onError = () => {
          throw error
        }
      if (failure === 'managerStart')
        manager.onStart = () => {
          throw error
        }
      const start = spyOn(GLTFLoader.prototype, 'load').mockImplementation(
        (url, complete, _, fail) => {
          if (failure === 'onLoad') complete(createUnavailableItemGltf(url, 'unavailable'))
          else fail?.(new Error('invalid model'))
        },
      )
      try {
        expect(() =>
          new ItemGLTFLoader(manager).load(
            'https://example.test/callback.glb',
            () => {
              throw error
            },
            undefined,
            () => {
              if (failure === 'onError') throw error
            },
          ),
        ).toThrow(error)
        expect(getPendingItemModelLoadCount(manager)).toBe(0)
        expect(itemEnd).toHaveBeenCalledTimes(1)
      } finally {
        start.mockRestore()
      }
    }
  })
})

test('ItemGLTFLoader decodes required meshopt data without renderer configuration', async () => {
  const encoded =
    'oAAAATwAAAD//wE8AAAAfn0AAAEMAAAA/wEMAAAAfgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
  const json = {
    asset: { version: '2.0' },
    extensionsUsed: ['EXT_meshopt_compression'],
    extensionsRequired: ['EXT_meshopt_compression'],
    buffers: [
      { uri: `data:application/octet-stream;base64,${encoded}`, byteLength: 67 },
      { byteLength: 36, extensions: { EXT_meshopt_compression: { fallback: true } } },
    ],
    bufferViews: [
      {
        buffer: 1,
        byteLength: 36,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteLength: 67,
            byteStride: 12,
            count: 3,
            mode: 'ATTRIBUTES',
          },
        },
      },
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
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ name: 'part_panel', mesh: 0, extras: { anchor: 'top' } }],
    scenes: [{ nodes: [0] }],
    scene: 0,
  }
  const gltf = await new ItemGLTFLoader().parseAsync(JSON.stringify(json), '')
  const panel = gltf.scene.getObjectByName('part_panel') as import('three').Mesh
  expect(Array.from(panel.geometry.getAttribute('position').array)).toEqual([
    0, 0, 0, 1, 0, 0, 0, 1, 0,
  ])
  expect(panel.userData.anchor).toBe('top')
})

test('ItemGLTFLoader enqueues decoded GLB mesh textures into the viewer prewarm queue', async () => {
  clearMaterialCache()
  const texA = new Texture({ complete: true, naturalWidth: 32, naturalHeight: 32 } as never)
  texA.needsUpdate = true
  const texB = new Texture({ complete: true, naturalWidth: 32, naturalHeight: 32 } as never)
  texB.needsUpdate = true
  const scene = new Group()
  scene.add(
    new Mesh(new BufferGeometry(), new MeshStandardMaterial({ map: texA, normalMap: texB })),
  )
  const loadSpy = spyOn(GLTFLoader.prototype, 'load').mockImplementation((_url, onLoad) => {
    onLoad({
      animations: [],
      asset: { version: '2.0' },
      cameras: [],
      parser: null as never,
      scene,
      scenes: [scene],
      userData: {},
    })
  })
  try {
    expect(hasPendingTexturePrewarm()).toBe(false)
    await load(new ItemGLTFLoader(undefined, []), 'https://example.test/textured-item.glb')
    expect(hasPendingTexturePrewarm()).toBe(true)

    const initialized: Texture[] = []
    drainTexturePrewarmQueue(
      { _initialized: true, initTexture: (tex: Texture) => initialized.push(tex) },
      8,
    )
    expect(initialized).toEqual([texA, texB])
    expect(hasPendingTexturePrewarm()).toBe(false)
  } finally {
    loadSpy.mockRestore()
    clearMaterialCache()
  }
})
