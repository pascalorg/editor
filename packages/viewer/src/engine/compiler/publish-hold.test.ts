import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNodeDefinition,
  elementBaseKind,
  ItemNode,
  nodeRegistry,
  SlabNode,
} from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import type { AnyNodeId } from '@pascal-app/core/schema'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial, PerspectiveCamera } from 'three'
import { drawnBeforeCompile } from '../../lib/compiler-ownership'
import { flushAfterViewerFrame } from '../../lib/frame-demand'
import { resetViewMotion, updateViewMotion, VIEW_SETTLE_FRAMES } from '../view-motion'
import { DocumentCompiler } from './document-compiler'
import { RELEASE_BATCH } from './publish-hold'
import { RenderCompiler } from './render-compiler'
import { MAX_TIER_HOLD_MS } from './tier-hold'
import type { CompilerPrimitive } from './types'

const meta = { origin: 'local', history: 'record' } as const
const material = new MeshStandardMaterial()
const { attributes, index } = new BoxGeometry(1, 1, 1)

function part(nodeId: string, name: string): CompilerPrimitive {
  const address = `${nodeId}/body`
  return {
    key: `${address}@${name}`,
    address,
    nodeId,
    storeyId: 'level_a',
    part: {
      partId: 'box',
      materialSlot: 'body',
      positions: attributes.position!.array as Float32Array,
      normals: attributes.normal!.array as Float32Array,
      indices: index!.array as Uint16Array,
      bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
      castShadow: true,
    },
    geometryHash: `${nodeId}-${name}`,
    material,
    matrix: new Matrix4(),
  }
}

const item = (id: string) =>
  ItemNode.parse({
    id,
    asset: { id: 'a', name: 'A', category: 'misc', thumbnail: '', src: '/a.glb' },
  })
const slab = SlabNode.parse({
  id: 'slab_a',
  polygon: [
    [0, 0],
    [1, 0],
    [1, 1],
  ],
})

let eye: PerspectiveCamera
let cleanups: (() => void)[] = []

beforeEach(() => {
  resetViewMotion()
  eye = new PerspectiveCamera()
  cleanups = [nodeRegistry._snapshot()]
  const base = { schemaVersion: 1, defaults: () => ({}) }
  nodeRegistry._register({
    ...base,
    kind: 'item',
    schema: ItemNode,
    compiledAsset: { eligible: () => true, load: async () => null },
  } as unknown as AnyNodeDefinition)
  nodeRegistry._register({
    ...base,
    kind: 'slab',
    schemaVersion: elementBaseKind('slab')!.version,
    elementBase: true,
    schema: SlabNode,
    compiledAsset: { eligible: () => true, load: async () => null },
    compiledGeometry: { dependencies: () => [], build: () => [] },
  } as unknown as AnyNodeDefinition)
})
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup()
  flushAfterViewerFrame()
  resetViewMotion()
})

/** A frame of the viewer: the compiler works before the draw, and what waited for it runs after. */
async function frame(compiler: DocumentCompiler, moving = true) {
  if (moving) eye.position.x += 1
  if (compiler.pendingCount) await compiler.flush()
  updateViewMotion(eye)
  flushAfterViewerFrame()
}

/** A loaded scene whose assets have not streamed in yet, under a camera that moves. */
async function site({
  admits = () => true,
  slabTier = 'first' as string | null,
  more = [] as string[],
} = {}) {
  const doc = new SceneDocument()
  doc.transact(meta, (tx) =>
    tx.createNodes(
      [item('item_a'), item('item_b'), ...more.map(item), slab].map((node) => ({ node })),
    ),
  )
  const compiler = new RenderCompiler(new Group())
  const tiers = new Map<string, string | null>([['slab_a', slabTier]])
  const tierOnly = new Set<string>()
  const documentCompiler = new DocumentCompiler(compiler, doc, {
    owns: () => true,
    drawnBefore: drawnBeforeCompile,
    preview: () => null,
    changed: () => {},
    wake: () => {},
    frameBudget: () => ({ tryStart: admits, chargeBytes: () => {} }) as never,
    isVisualTierOnly: (ids) => ids.every((id) => tierOnly.has(id)),
    build: ({ id }) => {
      const tier = tiers.get(id)
      return { primitives: tier ? [part(id, tier)] : [], dependencies: [] }
    },
  })
  cleanups.push(() => {
    documentCompiler.dispose()
    doc.dispose()
  })
  await documentCompiler.settle()
  await frame(documentCompiler, false)
  await frame(documentCompiler)
  const commit = spyOn(compiler as unknown as { publishPages: () => boolean }, 'publishPages')
  return {
    doc,
    compiler,
    documentCompiler,
    tierOnly,
    /** Streams a tier in, or culls the node with `null`. */
    stream(id: string, tier: string | null) {
      tiers.set(id, tier)
      documentCompiler.invalidateNode(id as AnyNodeId)
    },
    published: () => [...compiler.identity.slots.keys()].sort(),
    publications: () => commit.mock.calls.length,
    move: async (frames = 1) => {
      for (let i = 0; i < frames; i++) await frame(documentCompiler)
    },
    rest: async () => {
      for (let i = 0; i <= VIEW_SETTLE_FRAMES; i++) await frame(documentCompiler, false)
    },
  }
}

test('assets that stream in under a moving camera land in one publication once it rests', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.move(3)
  s.stream('item_b', 'coarse')
  await s.move(3)
  expect(s.publications()).toBe(0)
  // Dynamic resolution stops while work is pending, and must not for as long as the view moves.
  expect(s.documentCompiler.pendingCount).toBe(0)
  expect(s.documentCompiler.isPending('item_a' as AnyNodeId)).toBe(true)
  await s.rest()
  expect(s.publications()).toBe(1)
  expect(s.published()).toEqual(['item_a/body@coarse', 'item_b/body@coarse', 'slab_a/body@first'])
  expect(s.documentCompiler.isPending('item_a' as AnyNodeId)).toBe(false)
})

test('while a scene loads nothing waits for the camera, and what streams in later does', async () => {
  // More than one frame builds, so the first batch is made of assets alone.
  const loading = Array.from({ length: 200 }, (_, i) => `item_load_${i}`)
  const s = await site({ more: loading })
  for (const id of loading) s.stream(id, 'coarse')
  s.doc.load(s.doc.snapshot())
  await s.move()
  expect(s.published().length).toBeGreaterThan(100)
  await s.move(3)
  expect(s.documentCompiler.pendingCount).toBe(0)
  expect(s.published()).toHaveLength(loading.length + 1)
  const publications = s.publications()
  s.stream('item_b', 'coarse')
  await s.move(4)
  expect(s.publications()).toBe(publications)
  expect(s.documentCompiler.isPending('item_b' as AnyNodeId)).toBe(true)
  await s.rest()
  expect(s.published()).toContain('item_b/body@coarse')
})

test('a view that never rests still publishes after the longest hold', async () => {
  let admits = true
  const s = await site({ admits: () => admits })
  let now = Math.ceil(performance.now())
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    s.stream('item_a', 'coarse')
    await s.move()
    now += MAX_TIER_HOLD_MS - 1
    s.stream('item_b', 'coarse')
    await s.move(2)
    expect(s.publications()).toBe(0)
    now += 1
    await s.move()
    // A frame without budget for it delays the publication, and does not start another hold.
    admits = false
    await s.move(3)
    expect(s.publications()).toBe(0)
    admits = true
    await s.move()
    expect(s.publications()).toBe(1)
    expect(s.published()).toContain('item_b/body@coarse')
    s.stream('item_a', 'fine')
    await s.move()
    expect(s.publications()).toBe(2)
  } finally {
    clock.mockRestore()
  }
})

const many = Array.from({ length: RELEASE_BATCH * 2 + 1 }, (_, i) => `item_${i}`)

test('a long hold ends over several frames, so that none draws too many new assets', async () => {
  const s = await site({ more: many })
  for (const id of many) s.stream(id, 'coarse')
  await s.move(2)
  expect(s.publications()).toBe(0)
  await s.rest()
  await s.rest()
  expect(s.publications()).toBe(3)
  expect(s.published()).toHaveLength(many.length + 1)
})

test('batches that wait for frame budget do not pile up', async () => {
  let admits = true
  const s = await site({ more: many, admits: () => admits })
  for (const id of many) s.stream(id, 'coarse')
  await s.move(2)
  admits = false
  await s.rest()
  await s.rest()
  admits = true
  await frame(s.documentCompiler, false)
  expect(s.published()).toHaveLength(RELEASE_BATCH + 1)
  await s.rest()
  expect(s.published()).toHaveLength(many.length + 1)
})

test('a hold that runs out under a moving camera ends whole, with what arrives meanwhile', async () => {
  const s = await site({ more: many })
  let now = Math.ceil(performance.now())
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    for (const id of many) s.stream(id, 'coarse')
    await s.move()
    now += MAX_TIER_HOLD_MS
    await s.move(2)
    expect(s.publications()).toBe(1)
    s.stream('item_a', 'coarse')
    await s.move(3)
    expect(s.published()).toHaveLength(many.length + 2)
    s.stream('item_b', 'coarse')
    await s.move(3)
    expect(s.published()).toHaveLength(many.length + 2)
  } finally {
    clock.mockRestore()
  }
})

test('an edit or a capture ends a long hold in one publication', async () => {
  const s = await site({ more: many })
  const rest = many.slice(RELEASE_BATCH + 1)
  for (const id of many.slice(0, RELEASE_BATCH + 1)) s.stream(id, 'coarse')
  await s.move(2)
  s.doc.transact(meta, (tx) => tx.updateNode('item_b' as AnyNodeId, { position: [1, 0, 0] }))
  await s.move()
  expect(s.publications()).toBe(1)
  expect(s.published()).toHaveLength(RELEASE_BATCH + 2)
  for (const id of [...rest, 'item_a']) s.stream(id, 'coarse')
  await s.move(2)
  s.compiler.heldTiers.suspended = () => true
  await s.move(2)
  expect(s.publications()).toBe(2)
  expect(s.published()).toHaveLength(many.length + 2)
})

test('an edit publishes at once and takes what is held along', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.move(2)
  s.doc.transact(meta, (tx) => tx.updateNode('item_b' as AnyNodeId, { position: [1, 0, 0] }))
  await s.move()
  expect(s.publications()).toBe(1)
  expect(s.published()).toContain('item_a/body@coarse')
  expect(s.documentCompiler.isPending('item_a' as AnyNodeId)).toBe(false)
})

test('deleting a node drops the build held for it', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.move(2)
  s.doc.transact(meta, (tx) => tx.deleteNodes(['item_a' as AnyNodeId]))
  await s.rest()
  expect(s.published()).toEqual(['slab_a/body@first'])
})

test('a newer build replaces the held one', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.move()
  s.stream('item_a', 'fine')
  await s.move()
  expect(s.publications()).toBe(0)
  await s.rest()
  expect(s.publications()).toBe(1)
  expect(s.published()).toContain('item_a/body@fine')
})

test('a kind that React leaves to the compiler never waits', async () => {
  const s = await site({ slabTier: null })
  s.stream('item_a', 'coarse')
  await s.move()
  s.stream('slab_a', 'second')
  await s.move()
  expect(s.publications()).toBe(1)
  expect(s.published()).toEqual(['item_a/body@coarse', 'slab_a/body@second'])
})

test('an edited asset that is still loading publishes as soon as it draws', async () => {
  const s = await site()
  s.doc.transact(meta, (tx) => tx.updateNode('item_b' as AnyNodeId, { position: [1, 0, 0] }))
  await s.move(2)
  const edited = s.publications()
  s.stream('item_a', 'coarse')
  await s.move(2)
  expect(s.publications()).toBe(edited)
  s.stream('item_b', 'coarse')
  await s.move()
  expect(s.publications()).toBe(edited + 1)
  expect(s.published()).toEqual(['item_a/body@coarse', 'item_b/body@coarse', 'slab_a/body@first'])
  s.stream('item_b', 'fine')
  s.tierOnly.add('item_b')
  await s.move(2)
  expect(s.publications()).toBe(edited + 1)
})

test('a published asset keeps its tier until its removal lands', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.rest()
  s.tierOnly.add('item_a')
  await s.move()
  s.stream('item_a', null)
  await s.move(2)
  expect(s.published()).toContain('item_a/body@coarse')
  expect(s.compiler.emptyNodes.has('item_a')).toBe(false)
  await s.rest()
  expect(s.published()).not.toContain('item_a/body@coarse')
  expect(s.compiler.emptyNodes.has('item_a')).toBe(true)
})

test('a tier swap beside a held arrival waits in the tier hold and leaves the arrival held', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.rest()
  s.tierOnly.add('item_a')
  await s.move()
  s.stream('item_b', 'coarse')
  await s.move()
  s.stream('item_a', 'fine')
  await s.move(2)
  expect(s.publications()).toBe(1)
  expect(s.documentCompiler.isPending('item_a' as AnyNodeId)).toBe(false)
  expect(s.documentCompiler.isPending('item_b' as AnyNodeId)).toBe(true)
  await s.rest()
  expect(s.published()).toEqual(['item_a/body@fine', 'item_b/body@coarse', 'slab_a/body@first'])
})

test('settling publishes what is held under a moving camera, and a presentation drain does not', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.move(2)
  // The interior cull drains on every change of its own, which happens in flight too.
  s.stream('item_b', 'coarse')
  await s.documentCompiler.flush(Number.POSITIVE_INFINITY, true)
  await s.move()
  expect(s.publications()).toBe(0)
  await s.documentCompiler.settle()
  expect(s.published()).toEqual(['item_a/body@coarse', 'item_b/body@coarse', 'slab_a/body@first'])
})

test('a capture that starts under way ends the hold', async () => {
  const s = await site()
  s.stream('item_a', 'coarse')
  await s.move(2)
  s.compiler.heldTiers.suspended = () => true
  await s.move(2)
  expect(s.published()).toContain('item_a/body@coarse')
})

test('nothing waits for a view that nobody records', async () => {
  const s = await site()
  resetViewMotion()
  s.stream('item_a', 'coarse')
  await s.documentCompiler.flush()
  expect(s.published()).toContain('item_a/body@coarse')
})
