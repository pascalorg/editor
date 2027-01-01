// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { type AnyNodeId, DoorNode, useInteractive, useScene, WindowNode } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { createElement, Fragment } from 'react'
import { Clock } from 'three'
import { openingsSwinging } from '../../lib/daylight/opening-swing'
import { WindowAnimationSystem } from '../window/window-animation-system'
import { DoorAnimationSystem } from './door-animation-system'

const scene = useScene.getState()
const interactive = useInteractive.getState()
afterEach(() => {
  mock.restore()
  useScene.setState(scene, true)
  useInteractive.setState(interactive, true)
})

const door = DoorNode.parse({ id: 'door_swing' })
const pane = WindowNode.parse({ id: 'window_swing', windowType: 'casement' })
const run = { from: 0, to: 1, durationMs: 520, persist: false }

function start(startedAt: number | null) {
  const nodes = { [door.id]: door, [pane.id]: pane }
  useScene.setState({ nodes, dirtyNodes: new Set<AnyNodeId>() } as never)
  const store = useInteractive.getState()
  store.startDoorAnimation(door.id, { ...run, field: 'swingAngle', startedAt })
  store.startWindowAnimation(pane.id, { ...run, field: 'operationState', startedAt })
  expect(openingsSwinging()).toBe(true)
}

const mount = () =>
  create(
    createElement(
      Fragment,
      null,
      createElement(DoorAnimationSystem),
      createElement(WindowAnimationSystem),
    ),
    { frameloop: 'never' },
  )

let now = 0
beforeEach(() => {
  now = 0
  spyOn(Clock.prototype, 'getElapsedTime').mockImplementation(() => now / 1000)
  globalThis.cancelAnimationFrame ??= () => {}
})

// The light, the mirrors and the pools wait for the landing: a run that never ends freezes them.
test('a run from before the canvas was mounted again lands on the new clock', async () => {
  start(600_000)
  const view = await mount()
  await view.advanceFrames(1, 0.016)
  const { doors, windows } = useInteractive.getState()
  expect(doors[door.id]?.swingAngle).toBe(0)
  expect(windows[pane.id]?.operationState).toBe(0)
  // In frames a viewer draws: a door takes a stalled one for no more than 100 ms.
  for (now = 65; now <= 520; now += 65) await view.advanceFrames(1, 0.065)
  expect(openingsSwinging()).toBe(false)
  expect(useInteractive.getState().doors[door.id]?.swingAngle).toBe(1)
  await view.unmount()
})

test('a door or a window that is deleted on its way is not on its way any more', async () => {
  start(null)
  const view = await mount()
  await view.advanceFrames(1, 0.016)
  expect(openingsSwinging()).toBe(true)
  useScene.setState({ nodes: {} } as never)
  await view.advanceFrames(1, 0.016)
  expect(openingsSwinging()).toBe(false)
  await view.unmount()
})

test('a frame that stalls holds the door where it was, and the swing goes on from there', async () => {
  const node = DoorNode.parse({ doorType: 'hinged' })
  useScene.setState({ nodes: { [node.id]: node } as never })
  let elapsed = 0
  const renderer = await create(createElement(DoorAnimationSystem), {
    onCreated: ({ clock }) => {
      clock.getElapsedTime = () => elapsed
    },
  })
  const frame = async (seconds: number) => {
    elapsed += seconds
    await renderer.advanceFrames(1, seconds)
    return useInteractive.getState().doors[node.id]?.swingAngle ?? 0
  }
  try {
    // A viewer that drew nothing for a while owes the door nothing.
    await frame(5)
    useInteractive.getState().startDoorAnimation(node.id, {
      field: 'swingAngle',
      from: 0,
      to: 1,
      startedAt: null,
      durationMs: 520,
      persist: false,
    })
    const shown = [await frame(5), await frame(0.016), await frame(1.6)]
    for (let step = 0; step < 40 && shown.at(-1)! < 1; step++) shown.push(await frame(0.016))
    expect(shown[0]).toBe(0)
    expect(shown.at(-1)).toBe(1)
    const steps = shown.slice(1).map((value, index) => value - shown[index]!)
    expect(Math.min(...steps)).toBeGreaterThan(0)
    expect(Math.max(...steps)).toBeLessThan(0.3)
  } finally {
    await renderer.unmount()
  }
})
