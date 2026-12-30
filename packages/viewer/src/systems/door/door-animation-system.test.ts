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
  now = 520
  await view.advanceFrames(1, 0.016)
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
