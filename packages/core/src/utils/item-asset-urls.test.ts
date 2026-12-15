import { describe, expect, test } from 'bun:test'
import { normalizeScene } from '../ingress/normalize-scene'
import { itemFloorPlanUrl, itemThumbnailUrl } from '../lib/item-images'
import { ItemNode } from '../schema/nodes/item'
import { sanitizeItemAssetUrls } from './item-asset-urls'

const BAD_THUMB = 'http://203.0.113.11/thumb.png'
const BAD_PLAN = 'http://169.254.169.254/latest/meta-data/'

function legacyItem(asset: Record<string, unknown> = {}) {
  return {
    object: 'node',
    id: 'item_legacy',
    type: 'item',
    parentId: null,
    visible: true,
    metadata: {},
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    children: [],
    asset: {
      id: 'chair',
      category: 'furniture',
      name: 'Chair',
      thumbnail: BAD_THUMB,
      floorPlanUrl: BAD_PLAN,
      src: '/items/chair/model.glb',
      dimensions: [1, 1, 1],
      ...asset,
    },
  }
}

describe('item asset URLs outside the allowlist', () => {
  test('ItemNode drops them instead of rejecting the node', () => {
    const parsed = ItemNode.safeParse(legacyItem())
    expect(parsed.success).toBe(true)
    expect(parsed.data?.asset.thumbnail).toBe('')
    expect(parsed.data?.asset.floorPlanUrl).toBeUndefined()
    expect(parsed.data?.asset.src).toBe('/items/chair/model.glb')
  })

  test('ItemNode keeps allowlisted values and still rejects a bad model source', () => {
    const parsed = ItemNode.parse(
      legacyItem({ thumbnail: '/t.webp', floorPlanUrl: 'https://cdn.example.com/p.png' }),
    )
    expect(parsed.asset.thumbnail).toBe('/t.webp')
    expect(parsed.asset.floorPlanUrl).toBe('https://cdn.example.com/p.png')
    expect(ItemNode.safeParse(legacyItem({ src: BAD_THUMB })).success).toBe(false)
  })

  test('sanitizeItemAssetUrls clears them and leaves everything else alone', () => {
    const node = legacyItem()
    const sanitized = sanitizeItemAssetUrls(node)
    const { floorPlanUrl: _, ...asset } = node.asset
    expect(sanitized).toEqual({ ...node, asset: { ...asset, thumbnail: '' } })
    expect('floorPlanUrl' in sanitized.asset).toBe(false)
    expect(node.asset.thumbnail).toBe(BAD_THUMB)

    const clean = legacyItem({ thumbnail: '', floorPlanUrl: '/p.png' })
    expect(sanitizeItemAssetUrls(clean)).toBe(clean)
    const plugin = {
      type: 'acme:poster',
      asset: { thumbnail: { url: '/thumb.webp', width: 64 }, floorPlanUrl: BAD_PLAN },
    }
    expect(sanitizeItemAssetUrls(plugin)).toBe(plugin)
    const untyped = { asset: { thumbnail: BAD_THUMB } }
    expect(sanitizeItemAssetUrls(untyped)).toBe(untyped)
  })

  test('a stored scene with them loads with the values cleared', () => {
    const level = {
      object: 'node',
      id: 'level_1',
      type: 'level',
      parentId: null,
      visible: true,
      metadata: {},
      level: 0,
      children: ['item_legacy'],
    }
    const item = { ...legacyItem(), parentId: 'level_1' }
    const { scene } = normalizeScene({
      nodes: { level_1: level, item_legacy: item },
      rootNodeIds: ['level_1'],
    })
    const loaded = scene.nodes.item_legacy as unknown as ItemNode
    expect(loaded.asset.thumbnail).toBe('')
    expect(loaded.asset.floorPlanUrl).toBeUndefined()
    expect(ItemNode.safeParse(loaded).success).toBe(true)
  })

  test('the image resolvers re-check an unparsed node', () => {
    const node = legacyItem() as unknown as ItemNode
    expect(itemThumbnailUrl(node)).toBe('/icons/item.webp')
    expect(itemFloorPlanUrl(node)).toBeUndefined()
    const good = legacyItem({
      thumbnail: 'https://cdn.example.com/t.png',
      floorPlanUrl: '/items/chair/floor-plan.png',
    }) as unknown as ItemNode
    expect(itemThumbnailUrl(good)).toBe('https://cdn.example.com/t.png')
    expect(itemFloorPlanUrl(good)).toBe('/items/chair/floor-plan.png')
  })
})
