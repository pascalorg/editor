import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { ItemNode } from '@pascal-app/core'
import { SceneDocument } from '@pascal-app/core/document'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import { BoxGeometry, Group, Matrix4, MeshStandardMaterial, PerspectiveCamera } from 'three'
import { flushAfterViewerFrame } from '../../lib/frame-demand'
import { resetViewMotion, updateViewMotion, VIEW_SETTLE_FRAMES } from '../view-motion'
import { DocumentCompiler } from './document-compiler'
import type { PageWorkerOutput } from './page-worker'
import { RenderCompiler } from './render-compiler'
import { MAX_TIER_HOLD_MS } from './tier-hold'
import type { CompilerPrimitive } from './types'

const revision = { epoch: 'test', sequence: 1 }
const material = new MeshStandardMaterial()
const { attributes, index } = new BoxGeometry(1, 1, 1)
const part: PlainMeshPart = {
  partId: 'box',
  materialSlot: 'body',
  positions: attributes.position!.array as Float32Array,
  normals: attributes.normal!.array as Float32Array,
  indices: index!.array as Uint16Array,
  bounds: [-0.5, -0.5, -0.5, 0.5, 0.5, 0.5],
  castShadow: true,
}

/** One tier of an item: as in the app, both its key and its geometry name the tier. */
function tier(nodeId: string, name: string): CompilerPrimitive {
  const address = `${nodeId}/body`
  return {
    key: `${address}@${name}`,
    address,
    nodeId,
    storeyId: 'level_a',
    part: { ...part, positions: part.positions.slice() },
    geometryHash: `${nodeId}-${name}`,
    material,
    matrix: new Matrix4(),
  }
}

const open: RenderCompiler[] = []
let eye: PerspectiveCamera

beforeEach(() => {
  resetViewMotion()
  eye = new PerspectiveCamera()
})
afterEach(() => {
  for (const compiler of open.splice(0)) compiler.clear()
  flushAfterViewerFrame()
  resetViewMotion()
})

/** Every frame the viewer draws ends by running what waited for it, and here lets it finish. */
async function frame(moving: boolean) {
  if (moving) eye.position.x += 1
  updateViewMotion(eye)
  flushAfterViewerFrame()
  await new Promise((resolve) => setTimeout(resolve, 0))
}
async function rest() {
  for (let i = 0; i <= VIEW_SETTLE_FRAMES; i++) await frame(false)
}

/** Items `a` and `b` at their coarse tier, under a camera that moves. */
async function site() {
  const c = new RenderCompiler(new Group())
  open.push(c)
  c.expectRevision(revision)
  c.apply({ revision, upsert: [tier('a', 'coarse'), tier('b', 'coarse')] })
  await frame(false)
  await frame(true)
  const swap = (id: string, name: string, from = 'coarse') => ({
    revision,
    remove: [tier(id, from).key],
    upsert: [tier(id, name)],
    tierOnly: true,
  })
  const published = () => [...c.identity.slots.keys()].sort()
  // One publication may advance the generation twice, for the pages it adds and removes.
  const commit = spyOn(c as unknown as { publishPages: () => boolean }, 'publishPages')
  return { c, swap, published, publications: () => commit.mock.calls.length }
}

test('swaps wait while the camera moves and land in one publication once it rests', async () => {
  const { c, swap, published, publications } = await site()
  const pages = [...c.pages.keys()]
  expect(c.apply(swap('a', 'fine'))).toBe(true)
  expect(await c.applyAsync(swap('b', 'fine'))).toBe(true)
  for (let i = 0; i < 5; i++) await frame(true)
  expect(publications()).toBe(0)
  expect([...c.pages.keys()]).toEqual(pages)
  expect(published()).toEqual(['a/body@coarse', 'b/body@coarse'])
  await rest()
  expect(publications()).toBe(1)
  expect(published()).toEqual(['a/body@fine', 'b/body@fine'])
  await rest()
  expect(publications()).toBe(1)
})

test('a view that never rests still publishes after the longest hold', async () => {
  const { c, swap, published, publications } = await site()
  // Whole, so that the steps add up to the exact hold.
  let now = Math.ceil(performance.now())
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    c.apply(swap('a', 'fine'))
    now += MAX_TIER_HOLD_MS - 1
    c.apply(swap('b', 'fine'))
    await frame(true)
    expect(publications()).toBe(0)
    now += 1
    await frame(true)
    expect(publications()).toBe(1)
    expect(published()).toEqual(['a/body@fine', 'b/body@fine'])
  } finally {
    clock.mockRestore()
  }
})

test('a newer swap replaces the held one, which never reaches the GPU', async () => {
  const { c, swap, published, publications } = await site()
  const held = spyOn(c.pages, 'set')
  c.apply(swap('a', 'medium'))
  c.apply(swap('a', 'fine'))
  await rest()
  expect(publications()).toBe(1)
  expect(published()).toEqual(['a/body@fine', 'b/body@coarse'])
  const hashes = held.mock.calls.flatMap(([, page]) =>
    [...page.entries.values()].map(({ geometryHash }) => geometryHash),
  )
  expect(hashes).toContain('a-fine')
  expect(hashes).not.toContain('a-medium')
  const live = new Set([...c.identity.slots.values()].map(({ pageId }) => pageId))
  expect(new Set(c.pages.keys())).toEqual(live)
})

test('an edit publishes at once, takes the held swaps along and wins over them', async () => {
  const { c, swap, published, publications } = await site()
  c.apply(swap('a', 'fine'))
  c.apply(swap('b', 'fine'))
  c.apply({ ...swap('b', 'edited'), tierOnly: false })
  expect(publications()).toBe(1)
  expect(published()).toEqual(['a/body@fine', 'b/body@edited'])
  await rest()
  expect(publications()).toBe(1)
})

test('deleting a node drops its held swap', async () => {
  const { c, swap, published } = await site()
  c.apply(swap('a', 'fine'))
  c.apply({ revision, remove: [tier('a', 'coarse').key], upsert: [] })
  expect(published()).toEqual(['b/body@coarse'])
  await rest()
  expect(published()).toEqual(['b/body@coarse'])
})

test('a node that appears or disappears never waits, nor does an unobserved view', async () => {
  const { c, swap, published } = await site()
  c.apply({ revision, upsert: [tier('new', 'coarse')], tierOnly: true })
  expect(published()).toContain('new/body@coarse')
  c.apply({ ...swap('a', 'fine'), remove: [tier('a', 'coarse').key, tier('new', 'coarse').key] })
  expect(published()).toEqual(['a/body@fine', 'b/body@coarse'])
  resetViewMotion()
  c.apply(swap('b', 'fine'))
  expect(published()).toEqual(['a/body@fine', 'b/body@fine'])
})

test('an explicit flush publishes while moving, and clearing the compiler forgets what is held', async () => {
  const { c, swap, published } = await site()
  c.apply(swap('a', 'fine'))
  await c.heldTiers.flush()
  expect(published()).toEqual(['a/body@fine', 'b/body@coarse'])
  c.apply(swap('b', 'fine'))
  c.clear()
  await rest()
  expect(published()).toEqual([])
})

test('a capture that starts or runs while the view moves waits for nothing', async () => {
  const { c, swap, published } = await site()
  c.apply(swap('a', 'fine'))
  c.heldTiers.suspended = () => true
  await frame(true)
  expect(published()).toEqual(['a/body@fine', 'b/body@coarse'])
  c.apply(swap('b', 'fine'))
  expect(published()).toEqual(['a/body@fine', 'b/body@fine'])
})

test('a held swap is checked at once, and a stale one is refused rather than held', async () => {
  const { c, swap, publications } = await site()
  const invalid = swap('a', 'fine')
  invalid.upsert[0]!.part.positions = new Float32Array(4)
  expect(() => c.apply(invalid)).toThrow('Invalid compiler primitive')
  expect(c.apply({ ...swap('a', 'fine'), revision: { epoch: 'old', sequence: 1 } })).toBe(false)
  await rest()
  expect(publications()).toBe(0)
})

test('a flush leaves the shadow report as it was', async () => {
  const { c, swap } = await site()
  for (const pending of [false, true]) {
    c.takeShadowChange()
    if (pending) c.apply({ revision, upsert: [tier('caster', 'coarse')] })
    await frame(true)
    c.apply(pending ? swap('a', 'finest', 'fine') : swap('a', 'fine'))
    await c.heldTiers.flush()
    expect(c.takeShadowChange()).toBe(pending)
  }
})

/** Workers that answer only once `finish` is called. */
function slowWorkers(c: RenderCompiler) {
  const started: (() => void)[] = []
  c.workers = {
    run: () =>
      new Promise<PageWorkerOutput>((resolve) => {
        started.push(() => resolve({} as PageWorkerOutput))
      }),
  }
  const finish = async (work: Promise<unknown>) => {
    const timer = setInterval(() => {
      for (const resolve of started.splice(0)) resolve()
    }, 0)
    await work.finally(() => clearInterval(timer))
  }
  return { started, finish }
}

/** Every page belongs to something drawn, so nothing a lost publication built is left behind. */
function expectNoOrphans(c: RenderCompiler) {
  const live = new Set([...c.identity.slots.values()].map(({ pageId }) => pageId))
  expect(new Set(c.pages.keys())).toEqual(live)
  for (const cell of c.cells.values()) expect(cell.pages.size).toBeGreaterThan(0)
  const shapes = (c as unknown as { shapes: Map<string, { users: number }> }).shapes
  const hashes = new Set([...c.identity.slots.values()].map((slot) => slot.primitive.geometryHash))
  expect(new Set(shapes.keys())).toEqual(hashes)
}

test('an edit during a flush waits for it, and what the flush lost lands with the edit', async () => {
  const { c, swap, published } = await site()
  const { started, finish } = slowWorkers(c)
  c.apply(swap('a', 'fine'))
  const flushed = c.heldTiers.flush()
  const staged = started.length
  expect(staged).toBeGreaterThan(0)
  const edited = c.applyAsync({ ...swap('b', 'edited'), tierOnly: false })
  await Promise.resolve()
  expect(started).toHaveLength(staged)
  await finish(Promise.all([edited, flushed]))
  expect(await edited).toBe(true)
  expect(published()).toEqual(['a/body@fine', 'b/body@edited'])
  expectNoOrphans(c)
})

test('an edit that cannot wait publishes over a flush, which then adds nothing', async () => {
  const { c, swap, published } = await site()
  const { started, finish } = slowWorkers(c)
  c.apply(swap('a', 'fine'))
  const flushed = c.heldTiers.flush()
  expect(started.length).toBeGreaterThan(0)
  c.apply({ revision, remove: [tier('b', 'coarse').key], upsert: [] })
  expect(published()).toEqual(['a/body@fine'])
  await finish(flushed)
  await rest()
  expect(published()).toEqual(['a/body@fine'])
  expectNoOrphans(c)
})

for (const workers of [false, true]) {
  test(`swaps the document compiler asks for are held, and never drawn twice (workers: ${workers})`, async () => {
    const node = ItemNode.parse({
      id: 'item_a',
      asset: { id: 'a', name: 'A', category: 'misc', thumbnail: '', src: '/a.glb' },
    })
    const doc = new SceneDocument()
    doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.createNodes([{ node }]))
    const c = new RenderCompiler(new Group())
    open.push(c)
    if (workers) c.workers = { run: async () => ({}) }
    let level = 'coarse'
    let tierOnly = false
    const documentCompiler = new DocumentCompiler(c, doc, {
      owns: () => true,
      preview: () => null,
      changed: () => {},
      isVisualTierOnly: () => tierOnly,
      build: () => ({ primitives: [tier(node.id, level)], dependencies: [] }),
    })
    const show = async (next: string) => {
      level = next
      documentCompiler.invalidateNode(node.id)
      await documentCompiler.settle()
      return [...c.identity.slots.keys()]
    }
    try {
      expect(await show('coarse')).toEqual(['item_a/body@coarse'])
      tierOnly = true
      await frame(false)
      await frame(true)
      expect(await show('medium')).toEqual(['item_a/body@coarse'])
      expect(await show('fine')).toEqual(['item_a/body@coarse'])
      await c.heldTiers.flush()
      expect([...c.identity.slots.keys()]).toEqual(['item_a/body@fine'])
      expect(await show('coarse')).toEqual(['item_a/body@fine'])
      expect(c.emptyNodes.size).toBe(0)
      await rest()
      expect([...c.identity.slots.keys()]).toEqual(['item_a/body@coarse'])
      expect(await show('fine')).toEqual(['item_a/body@fine'])
      expectNoOrphans(c)
    } finally {
      documentCompiler.dispose()
      doc.dispose()
    }
  })
}
