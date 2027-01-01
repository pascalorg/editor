import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeId, LevelNode, sceneRegistry, useScene } from '@pascal-app/core'
import { Color, Object3D, PerspectiveCamera, Scene, Vector3 } from 'three'
import { NodeFrame, PassNode, type WebGPURenderer } from 'three/webgpu'
import useViewer from '../../store/use-viewer'
import { scenePendingWork } from '../perf-pending-work'
import { swingDoor } from './__tests__/swing-door'
import { createSdfVolume } from './ultra-sdf-volume'

const LATE = 'item_lateStorey' as AnyNodeId

function setup() {
  const camera = new PerspectiveCamera()
  const pass = new PassNode('color', new Scene(), camera)
  const key = { sunDirection: new Vector3(1, 1, 1), sunIntensity: 2, sunColor: new Color() }
  const volume = createSdfVolume(pass, key, {
    staticPresentation: true,
    createWorker: () => null,
    allowTestFallback: true,
  })
  const frame = new NodeFrame()
  let dispatches = 0
  frame.renderer = { compute: () => dispatches++ } as unknown as WebGPURenderer
  frame.updateBeforeNode = () => {}
  /** One frame, `metres` further along x. The build of a snapshot ends between two frames. */
  async function step(metres = 0) {
    camera.position.x += metres
    camera.updateMatrixWorld()
    dispatches = 0
    frame.frameId++
    volume.ready.updateBefore(frame)
    const { value } = volume.ready
    await Promise.resolve()
    return { ready: value, dispatches }
  }
  return { camera, pass, volume, step }
}

let ctx: ReturnType<typeof setup>
let first: ReturnType<ReturnType<typeof setup>['volume']['producer']['getSnapshot']>
beforeEach(async () => {
  // Only a document with nodes follows the registry. A baked model has none.
  const level = LevelNode.parse({ name: 'Ground', level: 0 })
  useScene.getState().setScene({ [level.id]: level }, [level.id])
  ctx = setup()
  while (!(await ctx.step()).ready);
  first = ctx.volume.producer.getSnapshot()
  expect(first).not.toBeNull()
})
afterEach(() => {
  sceneRegistry.nodes.delete(LATE)
  useScene.getState().unloadScene()
  ctx.volume.dispose()
  ctx.pass.dispose()
})

test('a storey that streams in during a walk never switches the traced light off', async () => {
  // As the shadow spots hold it while they fade from room to room, for as long as the walk lasts.
  const fading = scenePendingWork.begin('lamp-fades')
  try {
    sceneRegistry.nodes.set(LATE, new Object3D())
    for (let i = 0; i < 400; i++) {
      expect((await ctx.step(0.036)).ready).toBe(1)
      expect(ctx.volume.producer.getSnapshot()).toBe(first)
    }
  } finally {
    fading()
  }
  // The light of the new storey takes over from the old one without a frame between them.
  let frames = 0
  for (; ctx.volume.producer.getSnapshot() === first; frames++) {
    expect(frames).toBeLessThan(10)
    expect((await ctx.step(0.036)).ready).toBe(1)
  }
  const { revision } = ctx.volume
  expect(await ctx.step()).toEqual({ ready: 1, dispatches: 3 })
  expect(ctx.volume.revision).toBe(revision + 1)
  // One snapshot for one change.
  const second = ctx.volume.producer.getSnapshot()
  for (let i = 0; i < 20; i++) await ctx.step(0.036)
  expect(ctx.volume.producer.getSnapshot()).toBe(second)
})

test.each([
  ['project', () => useViewer.setState({ projectId: 'another' as never })],
  ['document', () => useScene.setState({ hydrationId: {} })],
])('another %s never shows the light of the last one', async (_, change) => {
  const { projectId } = useViewer.getState()
  const { hydrationId } = useScene.getState()
  try {
    change()
    expect((await ctx.step()).ready).toBe(0)
    expect(ctx.volume.producer.getSnapshot()).toBeNull()
    while (!(await ctx.step()).ready);
    expect(ctx.volume.producer.getSnapshot()).not.toBe(first)
  } finally {
    useViewer.setState({ projectId })
    useScene.setState({ hydrationId })
  }
})

test('the document changes for good even while the last one still waits for a storey', async () => {
  const { hydrationId } = useScene.getState()
  const fading = scenePendingWork.begin('lamp-fades')
  try {
    sceneRegistry.nodes.set(LATE, new Object3D())
    expect((await ctx.step()).ready).toBe(1)
    useScene.setState({ hydrationId: {} })
    for (let i = 0; i < 5; i++) expect((await ctx.step()).ready).toBe(0)
    expect(ctx.volume.producer.getSnapshot()).toBeNull()
  } finally {
    fading()
    useScene.setState({ hydrationId })
  }
})

test('the cascades come along on a walk without starting the filtered light over', async () => {
  const { revision, lampRevision } = ctx.volume
  let refreshed = 0
  for (let i = 0; i < 400; i++) if ((await ctx.step(0.036)).dispatches === 3) refreshed++
  expect(refreshed).toBeGreaterThan(3)
  expect(ctx.volume.revision).toBe(revision)
  expect(ctx.volume.lampRevision).toBe(lampRevision + refreshed)
})

test('the volume lights a swinging door once, where it lands', async () => {
  const { revision, lampRevision } = ctx.volume
  for (const frame of await Promise.all(swingDoor(() => ctx.step())))
    expect(frame.dispatches).toBe(0)
  expect(ctx.volume.revision).toBe(revision)
  expect((await ctx.step()).dispatches).toBe(2)
  expect(ctx.volume.revision).toBe(revision + 1)
  for (let i = 0; i < 8; i++) expect((await ctx.step()).dispatches).toBe(0)
  // A walk takes the cascades along in the meantime. That does not count as the landing.
  await Promise.all(swingDoor(() => ctx.step(0.2)))
  expect(ctx.volume.lampRevision).toBeGreaterThan(lampRevision)
  expect(ctx.volume.revision).toBe(revision + 1)
  await ctx.step()
  expect(ctx.volume.revision).toBe(revision + 2)
})
