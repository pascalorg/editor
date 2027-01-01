import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import type { PlainMeshPart } from '@pascal-app/core/geometry'
import {
  Group,
  type Material,
  Matrix4,
  type Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
} from 'three'
import { flushAfterViewerFrame, subscribeViewerFrameRequests } from '../../lib/frame-demand'
import { resetViewMotion, updateViewMotion, VIEW_SETTLE_FRAMES } from '../view-motion'
import { RenderCompiler } from './render-compiler'
import { geometryUploadBytes } from './template-batch'
import { MAX_TIER_HOLD_MS } from './tier-hold'
import { TIER_FRAME_BYTES } from './tier-release'
import type { CompilerPrimitive } from './types'

const MB = 1024 ** 2
const revision = { epoch: 'test', sequence: 1 }
const shared = new MeshStandardMaterial()

/** A grid-free soup of about `bytes` once uploaded. */
function mesh(bytes: number): PlainMeshPart {
  const vertices = Math.max(3, Math.floor(bytes / 30 / 3) * 3)
  const normals = new Float32Array(vertices * 3)
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1
  return {
    partId: 'soup',
    materialSlot: 'body',
    positions: new Float32Array(vertices * 3).map((_, i) => ((i * 7) % 11) / 11),
    normals,
    bounds: [0, 0, 0, 1, 1, 1],
  }
}

type Tier = { bytes: number; level: 0 | 2; material?: Material; shape?: string }

function tier(nodeId: string, { bytes, level, material = shared, shape }: Tier): CompilerPrimitive {
  const address = `${nodeId}/body`
  return {
    key: `${address}@${level}`,
    address,
    nodeId,
    storeyId: 'level_a',
    part: mesh(bytes),
    geometryHash: `${shape ?? nodeId}-${level}`,
    material,
    matrix: new Matrix4(),
    visualLevel: level,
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

type PublishPages = (
  changed: unknown,
  pages: Map<number, { mesh: Mesh }>,
  tierOnly?: boolean,
) => boolean

/** Nodes published at one tier, under a camera that moves. `frame` returns what its draw uploads. */
async function site(ids: string[], from: (id: string) => Tier) {
  const c = new RenderCompiler(new Group())
  open.push(c)
  c.expectRevision(revision)
  c.apply({ revision, upsert: ids.map((id) => tier(id, from(id))) })
  let bytes = 0
  let publications = 0
  const target = c as unknown as { publishPages: PublishPages }
  const publishPages = target.publishPages.bind(c)
  spyOn(target, 'publishPages').mockImplementation((changed, pages, tierOnly) => {
    publications++
    for (const { mesh } of pages.values()) bytes += geometryUploadBytes(mesh.geometry)
    return publishPages(changed, pages, tierOnly)
  })
  const frame = async (moving = false) => {
    if (moving) eye.position.x += 1
    updateViewMotion(eye)
    // The draw uploads what was published since the last one. What waits for its end comes after.
    const uploaded = bytes
    bytes = 0
    flushAfterViewerFrame()
    await new Promise((resolve) => setTimeout(resolve, 0))
    return uploaded
  }
  await frame()
  await frame(true)
  return {
    c,
    frame,
    publications: () => publications,
    swap: (id: string, to: Tier) => {
      const patch = {
        revision,
        remove: [...c.identity.nodes.get(id)!],
        upsert: [tier(id, to)],
        tierOnly: true,
      }
      return c.apply(patch)
    },
    at: (level: number) =>
      [...c.identity.slots.values()].filter(({ primitive }) => primitive.visualLevel === level)
        .length,
    /** Draws a resting view until every swap has landed, and returns what each frame uploaded. */
    async rest(level: number, count = ids.length, limit = 200) {
      const frames: number[] = []
      while (this.at(level) < count && limit-- > 0) frames.push(await frame())
      frames.push(await frame())
      return frames.filter(Boolean)
    },
  }
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const names = (count: number) => Array.from({ length: count }, (_, i) => `item_${i}`)
const coarse: Tier = { bytes: 1000, level: 2 }

for (const materials of ['one material', 'a material each'])
  test(`12 MB of held swaps with ${materials} lands over several frames of 2 MB`, async () => {
    const ids = names(48)
    const paint = ids.map(() => (materials === 'one material' ? shared : shared.clone()))
    const material = (id: string) => paint[ids.indexOf(id)]!
    const s = await site(ids, (id) => ({ ...coarse, material: material(id) }))
    for (const id of ids) s.swap(id, { bytes: MB / 4, level: 0, material: material(id) })
    expect(s.publications()).toBe(0)
    const frames = await s.rest(0)
    expect(s.at(0)).toBe(ids.length)
    expect(s.at(2)).toBe(0)
    expect(frames.length).toBeGreaterThanOrEqual(6)
    expect(frames.length).toBeLessThanOrEqual(12)
    expect(Math.max(...frames)).toBeLessThanOrEqual(TIER_FRAME_BYTES)
    // Only a page that one frame leaves unfinished is uploaded again by the next.
    expect(sum(frames)).toBeLessThan(12 * MB * 1.25)
    expect(sum(frames)).toBeGreaterThan(12 * MB * 0.9)
  })

test('a drained hold asks for no more frames', async () => {
  const ids = names(16)
  const s = await site(ids, () => coarse)
  for (const id of ids) s.swap(id, { bytes: MB / 2, level: 0 })
  const requests: string[] = []
  const unsubscribe = subscribeViewerFrameRequests((reason) => requests.push(reason))
  try {
    while (s.at(0) < ids.length) {
      requests.length = 0
      await s.frame()
      expect(requests).toContain('compiler-tiers')
    }
    await s.frame()
    requests.length = 0
    for (let i = 0; i < 5; i++) await s.frame()
    expect(requests).toEqual([])
  } finally {
    unsubscribe()
  }
})

test('a swap larger than a frame goes alone, and what follows it is not stranded', async () => {
  const ids = names(4)
  const paint = ids.map(() => shared.clone())
  const s = await site(ids, (id) => ({ ...coarse, material: paint[ids.indexOf(id)] }))
  for (const [i, id] of ids.entries())
    s.swap(id, { bytes: i ? MB / 4 : 5 * MB, level: 0, material: paint[i] })
  const frames = await s.rest(0)
  expect(frames).toHaveLength(2)
  expect(frames[0]!).toBeGreaterThan(4.5 * MB)
  expect(frames[0]!).toBeLessThan(5.5 * MB)
  expect(frames[1]!).toBeLessThan(MB)
})

test('nodes that leave a large page leave it together, not one upload of it each', async () => {
  const ids = names(48)
  const s = await site(ids, () => ({ bytes: MB / 8, level: 0 }))
  for (const id of ids) s.swap(id, coarse)
  const frames = await s.rest(2)
  expect(s.at(2)).toBe(ids.length)
  expect(sum(frames)).toBeLessThan(MB)
})

test('details that leave a large shared page upload it once, not on every frame', async () => {
  const ids = names(48)
  const s = await site(ids, () => ({ bytes: MB / 16, level: 2 }))
  for (const id of ids) s.swap(id, { bytes: MB / 4, level: 0 })
  const frames = await s.rest(0)
  expect(s.at(0)).toBe(ids.length)
  expect(frames.length).toBeLessThanOrEqual(12)
  // The 3 MB page they share is uploaded once more, as it splits. Later frames keep to their share.
  expect(frames[0]!).toBeLessThan(3.3 * MB)
  expect(Math.max(...frames.slice(1))).toBeLessThanOrEqual(TIER_FRAME_BYTES)
  expect(sum(frames)).toBeLessThan((12 + 3) * MB * 1.5)
})

test('instances of one shape land together, for the one copy they upload', async () => {
  const ids = names(60)
  const s = await site(ids, () => ({ ...coarse, shape: 'chair' }))
  for (const id of ids) s.swap(id, { bytes: MB, level: 0, shape: 'chair' })
  expect(await s.rest(0)).toHaveLength(1)
  expect(s.at(0)).toBe(ids.length)
})

test('swaps that arrive during a drain join it, and an edit brings only a share of it', async () => {
  const ids = names(48)
  const s = await site(ids, () => coarse)
  for (const id of ids.slice(2)) s.swap(id, { bytes: MB / 4, level: 0 })
  while (!s.at(0)) await s.frame()
  const landed = s.at(0)
  expect(landed).toBeLessThan(ids.length / 2)
  s.swap(ids[0]!, { bytes: MB / 4, level: 0 })
  expect(s.at(0)).toBe(landed)
  expect(await s.frame()).toBeLessThanOrEqual(TIER_FRAME_BYTES)

  // An edit does not wait. It used to bring everything held along.
  s.c.apply({
    revision,
    remove: [...s.c.identity.nodes.get(ids[1]!)!],
    upsert: [tier(ids[1]!, { bytes: MB / 4, level: 0, material: shared.clone() })],
  })
  expect(s.c.identity.slots.has(`${ids[1]}/body@0`)).toBe(true)
  expect(await s.frame()).toBeLessThanOrEqual(TIER_FRAME_BYTES + MB / 2)
  const frames = await s.rest(0)
  expect(Math.max(...frames)).toBeLessThanOrEqual(TIER_FRAME_BYTES)
  expect(s.at(0)).toBe(ids.length)
})

test('a hold that runs out drains under a moving camera, and later swaps wait their own', async () => {
  const ids = names(33)
  const s = await site(ids, () => coarse)
  let now = Math.ceil(performance.now())
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    for (const id of ids.slice(1)) s.swap(id, { bytes: MB / 4, level: 0 })
    now += MAX_TIER_HOLD_MS
    const frames = [await s.frame(true)]
    s.swap(ids[0]!, { bytes: MB / 4, level: 0 })
    for (let i = 0; i < 12; i++) frames.push(await s.frame(true))
    expect(frames.filter(Boolean).length).toBeGreaterThanOrEqual(4)
    expect(Math.max(...frames)).toBeLessThanOrEqual(TIER_FRAME_BYTES)
    expect(s.at(0)).toBe(ids.length - 1)
    now += MAX_TIER_HOLD_MS
    await s.frame(true)
    expect(s.at(0)).toBe(ids.length)
  } finally {
    clock.mockRestore()
  }
})

for (const workers of [false, true])
  test(`an explicit flush or a capture takes the rest of a drain at once (workers: ${workers})`, async () => {
    const ids = names(48)
    const s = await site(ids, () => coarse)
    if (workers) s.c.workers = { run: async () => ({}) }
    for (const id of ids) s.swap(id, { bytes: MB / 4, level: 0 })
    for (let i = 0; i <= VIEW_SETTLE_FRAMES; i++) await s.frame()
    expect(s.at(0)).toBeLessThan(ids.length)
    // One share of the drain may be on its way, or an edit may be publishing.
    const edit = s.c.applyAsync({ revision, upsert: [tier('new', coarse)] })
    await s.c.heldTiers.flush()
    expect(s.at(0)).toBe(ids.length)
    expect(await edit).toBe(true)

    await s.frame(true)
    for (const id of ids) s.swap(id, coarse)
    for (const id of ids) s.swap(id, { bytes: MB / 5, level: 2 })
    s.c.heldTiers.suspended = () => true
    await s.frame(true)
    await s.c.heldTiers.flush()
    expect(s.at(2)).toBe(ids.length + 1)
  })
