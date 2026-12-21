import 'fake-indexeddb/auto'
import { describe, expect, test } from 'bun:test'
import { deleteAsset, loadAssetUrl, saveAsset } from '@pascal-app/core'
import { runLocalAssetGc } from './local-asset-gc'

type FetchHandler = (url: string) => Response | Promise<Response>

function mockFetch(handler: FetchHandler): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    return handler(url)
  }) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('runLocalAssetGc safety', () => {
  test('skips GC when the scene list is truncated at the API limit', async () => {
    const scenes = Array.from({ length: 500 }, (_, i) => ({ id: `scene-${i}` }))
    const restore = mockFetch((url) => {
      if (url.includes('/api/scenes?')) return json({ scenes })
      return json({ graph: { nodes: {} } })
    })
    try {
      const result = await runLocalAssetGc(() => ({ nodes: {} }), [])
      expect(result).toBeNull()
    } finally {
      restore()
    }
  })

  test('skips GC when listing scenes fails', async () => {
    const restore = mockFetch(() => json({ error: 'no' }, 500))
    try {
      expect(await runLocalAssetGc(() => ({ nodes: {} }), [])).toBeNull()
    } finally {
      restore()
    }
  })

  test('skips GC when the scene inventory is malformed', async () => {
    for (const body of [{}, { scenes: [{ id: null }] }]) {
      const restore = mockFetch(() => json(body))
      try {
        expect(await runLocalAssetGc(() => ({ nodes: {} }), [])).toBeNull()
      } finally {
        restore()
      }
    }
  })

  test('skips GC when a listed scene has no graph', async () => {
    const restore = mockFetch((url) =>
      url.includes('/api/scenes?') ? json({ scenes: [{ id: 'scene-1' }] }) : json({}),
    )
    try {
      expect(await runLocalAssetGc(() => ({ nodes: {} }), [])).toBeNull()
    } finally {
      restore()
    }
  })

  test('skips a graph with a missing or malformed node map', async () => {
    const asset = await saveAsset(new File(['keep'], 'keep.txt'))
    try {
      for (const graph of [{}, { nodes: null }, { nodes: [] }]) {
        const restore = mockFetch((url) =>
          url.includes('/api/scenes?') ? json({ scenes: [{ id: 'scene-1' }] }) : json({ graph }),
        )
        try {
          expect(await runLocalAssetGc(() => ({ nodes: {} }), [])).toBeNull()
          expect(await loadAssetUrl(asset)).not.toBeNull()
        } finally {
          restore()
        }
      }
    } finally {
      await deleteAsset(asset)
    }
  })

  test('keeps deeply nested references and references outside nodes and materials', async () => {
    const deepAsset = await saveAsset(new File(['deep'], 'deep.txt'))
    const collectionAsset = await saveAsset(new File(['collection'], 'collection.txt'))
    let nested: unknown = deepAsset
    for (let depth = 0; depth < 12; depth++) nested = { nested }
    const graph = { nodes: { plugin: { nested } }, collections: { preview: collectionAsset } }
    const restore = mockFetch((url) =>
      url.includes('/api/scenes?') ? json({ scenes: [{ id: 'scene-1' }] }) : json({ graph }),
    )
    try {
      await runLocalAssetGc(() => ({ nodes: {} }), [])
      expect(await loadAssetUrl(deepAsset)).not.toBeNull()
      expect(await loadAssetUrl(collectionAsset)).not.toBeNull()
    } finally {
      restore()
      await deleteAsset(deepAsset)
      await deleteAsset(collectionAsset)
    }
  })

  test('skips GC when the local scene cannot be parsed', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => '{not-json' },
    })
    const restore = mockFetch(() => json({ scenes: [] }))
    try {
      expect(await runLocalAssetGc(() => ({ nodes: {} }), [])).toBeNull()
    } finally {
      restore()
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })

  test('keeps a draft saved while a second project is loading and skips an unreadable replacement', async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    let raw: string | null = null
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => raw },
    })
    const saved = await saveAsset(new File(['draft'], 'draft.obj'))
    const orphan = await saveAsset(new File(['unused'], 'unused.obj'))
    let replacement = '{broken'
    const restore = mockFetch((url) => {
      if (url.includes('/api/scenes?')) return json({ scenes: [{ id: 'other' }] })
      raw = replacement
      return json({ graph: { nodes: {} } })
    })
    try {
      expect(await runLocalAssetGc(() => ({ nodes: {} }), [])).toBeNull()
      expect(await loadAssetUrl(orphan)).not.toBeNull()
      raw = null
      replacement = JSON.stringify({ nodes: { scan: { src: saved } } })
      await runLocalAssetGc(() => ({ nodes: {} }), [])
      expect(await loadAssetUrl(saved)).not.toBeNull()
      expect(await loadAssetUrl(orphan)).toBeNull()
    } finally {
      restore()
      if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
      else Reflect.deleteProperty(globalThis, 'localStorage')
      await deleteAsset(saved)
      await deleteAsset(orphan)
    }
  })

  test('keeps uploads that arrived after inventory started, even before a node references them', async () => {
    let upload = ''
    const restore = mockFetch(async () => {
      upload = await saveAsset(new File(['pending'], 'pending.png'))
      return json({ scenes: [] })
    })
    try {
      await runLocalAssetGc(() => ({ nodes: {} }), [])
      expect(await loadAssetUrl(upload)).not.toBeNull()
    } finally {
      restore()
      await deleteAsset(upload)
    }
  })

  test('preserves a shared project asset and an undo-only asset while removing an orphan', async () => {
    const shared = await saveAsset(new File(['shared'], 'scan.obj'))
    const history = await saveAsset(new File(['history'], 'old.obj'))
    const orphan = await saveAsset(new File(['unused'], 'unused.obj'))
    const restore = mockFetch((url) =>
      url.includes('/api/scenes?')
        ? json({ scenes: [{ id: 'original' }, { id: 'copy' }] })
        : json({ graph: { nodes: { scan: { src: shared } } } }),
    )
    try {
      await runLocalAssetGc(() => ({ nodes: {} }), [history])
      expect(await loadAssetUrl(shared)).not.toBeNull()
      expect(await loadAssetUrl(history)).not.toBeNull()
      expect(await loadAssetUrl(orphan)).toBeNull()
    } finally {
      restore()
      for (const url of [shared, history, orphan]) await deleteAsset(url)
    }
  })

  test('keeps a material texture added to the live graph during inventory', async () => {
    const assetUrl = await saveAsset(new File(['texture'], 'texture.png'))
    let materials: unknown = {}
    const restore = mockFetch((url) => {
      if (url.includes('/api/scenes?')) {
        materials = { floor: { texture: { url: assetUrl } } }
        return json({ scenes: [] })
      }
      return json({ graph: { nodes: {} } })
    })
    try {
      await runLocalAssetGc(() => ({ nodes: {}, materials }), [])
      expect(await loadAssetUrl(assetUrl)).not.toBeNull()
    } finally {
      restore()
      await deleteAsset(assetUrl)
    }
  })
})
