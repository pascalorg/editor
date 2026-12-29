import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNodeId, sceneRegistry, useLiveTransforms } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Group, Vector3 } from 'three'
import { BatchWatch } from './batch-watch'

const viewer = useViewer.getState()
beforeEach(() => sceneRegistry.clear())
afterEach(() => {
  useViewer.setState(viewer, true)
  useLiveTransforms.setState({ transforms: new Map() })
  sceneRegistry.clear()
})

/** A batch of hosts under one site; a host edited in place flags itself in `edited`. */
function batch(count = 200) {
  const root = new Group()
  const site = new Group()
  const hosts = Array.from({ length: count }, () => {
    const host = new Group()
    site.add(host)
    return host
  })
  let scene = {}
  const edited = new Set<Group>()
  const watch = new BatchWatch<{ host: Group }>(
    { getState: () => scene },
    ({ host }) => !edited.has(host),
  )
  const eye = new Vector3()
  let wakes = 0
  const frame = (step = 0, moving = false) => {
    eye.x += step
    return watch.stands(root, eye, { moving, wake: () => wakes++ })
  }
  watch.remember(
    root,
    hosts.map((host) => ({ host })),
  )
  frame()
  wakes = 0
  return {
    site,
    hosts,
    edited,
    watch,
    root,
    frame,
    edit: () => {
      scene = {}
    },
    wakes: () => wakes,
  }
}

test('a batch stands while only the eye moves, whatever the camera drag publishes', () => {
  const { frame } = batch()
  for (let i = 0; i < 4; i++) {
    useViewer.setState({ cameraDragging: i % 2 === 0 })
    expect(frame(1)).toBe(true)
  }
})

test.each<[string, (b: ReturnType<typeof batch>) => void]>([
  ['a scene edit', (b) => b.edit()],
  ['a hover', () => useViewer.setState({ hoveredId: 'rock_a' as AnyNodeId })],
  [
    'a live transform',
    () => useLiveTransforms.setState({ transforms: new Map([['rock_a', {} as never]]) }),
  ],
  [
    'a hidden parent',
    (b) => {
      b.site.visible = false
    },
  ],
  ['a moved batch root', (b) => b.root.matrixWorld.makeTranslation(1, 0, 0)],
])('%s ends it in the same frame, eye moving or not', (_, change) => {
  for (const step of [0, 1]) {
    const b = batch()
    change(b)
    expect(b.frame(step)).toBe(false)
    useViewer.setState(viewer, true)
    useLiveTransforms.setState({ transforms: new Map() })
  }
})

test('an unannounced edit is found at once at rest, and within a few frames in motion', () => {
  const resting = batch()
  resting.edited.add(resting.hosts[199]!)
  expect(resting.frame()).toBe(false)

  const { hosts, edited, frame, wakes } = batch()
  edited.add(hosts[199]!)
  let frames = 1
  while (frame(1)) {
    expect(wakes()).toBe(frames)
    frames++
    expect(frames).toBeLessThan(10)
  }
  expect(frames).toBeGreaterThan(1)
})

test('a motion that stops is followed by one full read', () => {
  const { hosts, edited, frame, wakes } = batch()
  edited.add(hosts[199]!)
  expect(frame(1)).toBe(true)
  expect(wakes()).toBe(1)
  expect(frame()).toBe(false)
})

test('a view that moves around a fixed eye is sliced, and does not keep an idle canvas awake', () => {
  const { hosts, edited, frame, wakes } = batch()
  for (let i = 0; i < 50; i++) expect(frame(0, true)).toBe(true)
  const asked = wakes()
  expect(asked).toBeGreaterThan(0)
  expect(asked).toBeLessThan(20)
  edited.add(hosts[199]!)
  let frames = 1
  while (frame(0, true)) frames++
  expect(frames).toBeLessThan(10)
})

test('nothing stands before a batch is remembered or after it is forgotten', () => {
  const { watch, frame } = batch()
  watch.forget()
  expect(frame()).toBe(false)
})
