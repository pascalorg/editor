// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, spyOn, test } from 'bun:test'
import { sceneRegistry, useScene } from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { act, createElement } from 'react'
import type { Camera } from 'three'
import { resetViewMotion, updateViewMotion } from '../../engine/view-motion'
import { daylightRooms } from '../../lib/daylight/rooms'
import { useDaylightRooms } from './use-daylight-rooms'

test('rooms are built while the drawn view holds, wherever a rig leaves the camera between frames', async () => {
  const globals = ['scheduler', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  let time = 0
  let tasks: { callback: () => void; signal: AbortSignal; due: number }[] = []
  const clock = spyOn(performance, 'now').mockImplementation(() => time)
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    scheduler: {
      postTask(callback: () => void, { signal, delay }: { signal: AbortSignal; delay: number }) {
        tasks.push({ callback, signal, due: time + delay })
        return Promise.resolve()
      },
    },
  })
  const runDueTasks = () => {
    const due = tasks.filter((task) => !task.signal.aborted && task.due <= time)
    tasks = tasks.filter((task) => !due.includes(task))
    for (const { callback } of due) callback()
  }
  const { nodes } = useScene.getState()
  sceneRegistry.clear()
  useScene.setState({ nodes: {} })
  const prepare = spyOn(daylightRooms, 'prepare')
  let camera!: Camera
  function Rooms() {
    camera = useThree((state) => state.camera)
    useDaylightRooms()
    return null
  }
  const renderer = await create(createElement(Rooms))
  const place = (x: number) => {
    camera.position.x = x
    camera.updateMatrixWorld()
  }
  try {
    for (let frame = 0; frame < 12; frame++) {
      place(12)
      await renderer.advanceFrames(1, 0.033)
      updateViewMotion(camera)
      place(41)
      time += 33
      runDueTasks()
    }
    expect(prepare).toHaveBeenCalled()
  } finally {
    await act(() => renderer.unmount())
    resetViewMotion()
    prepare.mockRestore()
    clock.mockRestore()
    useScene.setState({ nodes })
    globals.forEach((key, i) => {
      if (saved[i]) Object.defineProperty(globalThis, key, saved[i]!)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
})
