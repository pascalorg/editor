import 'fake-indexeddb/auto'
import { describe, expect, test } from 'bun:test'
import {
  listLocalAssetUrls,
  loadAssetUrl,
  saveAsset,
  sweepLocalAssetsExcept,
} from './asset-storage'
import { collectLocalAssetUrls } from './local-asset-lifecycle'

function file(contents: string, name = 'test.txt'): File {
  return new File([contents], name, { type: 'text/plain' })
}

describe('collectLocalAssetUrls', () => {
  test('collects url and src asset:// references', () => {
    const urls = [
      ...collectLocalAssetUrls({ id: 'a', type: 'guide', url: 'asset://guide-1' }),
      ...collectLocalAssetUrls({ id: 'b', type: 'item', src: 'asset://model-1' }),
      ...collectLocalAssetUrls({
        id: 'c',
        type: 'item',
        src: 'https://cdn.example.com/x.glb',
      }),
    ]
    expect(urls.sort()).toEqual(['asset://guide-1', 'asset://model-1'])
  })

  test('collects nested item asset URLs', () => {
    const urls = collectLocalAssetUrls({
      id: 'item1',
      type: 'item',
      asset: { src: 'asset://chair.glb', thumbnail: 'asset://chair.png' },
      extra: { nested: { ref: 'asset://deep' } },
    })
    expect(urls.sort()).toEqual(['asset://chair.glb', 'asset://chair.png', 'asset://deep'])
  })

  test('walks url and src across nodes', () => {
    const urls = collectLocalAssetUrls({
      a: { id: 'a', type: 'guide', url: 'asset://g' },
      b: { id: 'b', type: 'item', src: 'asset://s' },
    })
    expect(urls.sort()).toEqual(['asset://g', 'asset://s'])
  })

  test('includes materials texture maps', () => {
    const urls = collectLocalAssetUrls([
      { guide: { id: 'guide', type: 'guide', url: 'asset://g' } },
      {
        mat1: {
          url: 'asset://tex-albedo',
          albedoMap: 'asset://albedo',
          maps: [{ url: 'asset://map-0' }],
        },
      },
    ])
    expect(urls.sort()).toEqual([
      'asset://albedo',
      'asset://g',
      'asset://map-0',
      'asset://tex-albedo',
    ])
  })
})

describe('sweepLocalAssetsExcept', () => {
  test('keeps assets referenced by any persisted scene in the keep-set', async () => {
    const shared = await saveAsset(file('shared-by-two-scenes'))
    const orphan = await saveAsset(file('orphan'))

    // Simulate two persisted scenes sharing `shared`.
    const sceneA = collectLocalAssetUrls({
      guide: { id: 'guide', type: 'guide', url: shared },
    })
    const sceneB = collectLocalAssetUrls({
      scan: { id: 'scan', type: 'scan', url: shared },
    })
    const removed = await sweepLocalAssetsExcept(
      new Set([...sceneA, ...sceneB]),
      await listLocalAssetUrls(),
    )

    expect(removed).toBeGreaterThanOrEqual(1)
    expect(await loadAssetUrl(shared)).not.toBeNull()
    expect(await loadAssetUrl(orphan)).toBeNull()
    expect((await listLocalAssetUrls()).includes(orphan)).toBe(false)
  })

  test('removes unreferenced files', async () => {
    const url = await saveAsset(file('unreferenced'))
    await sweepLocalAssetsExcept(new Set(), await listLocalAssetUrls())
    expect(await loadAssetUrl(url)).toBeNull()
  })
})
