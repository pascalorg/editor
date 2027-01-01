// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { describe, expect, spyOn, test } from 'bun:test'
import { sceneRegistry, useScene, WallNode } from '@pascal-app/core'
import { useThree } from '@react-three/fiber'
import { create } from '@react-three/test-renderer'
import { act, createElement } from 'react'
import { type Camera, Object3D } from 'three'
import { resetViewMotion, updateViewMotion } from '../../engine/view-motion'
import { daylightRooms } from '../../lib/daylight/rooms'
import useViewer from '../../store/use-viewer'
import { invalidateRoomGeometry } from '../../systems/geometry/geometry-rebuild-notifications'
import { useDaylightRooms } from './use-daylight-rooms'

describe('initial daylightRooms commit under observed camera motion', () => {
  test('an observed moving camera commits the initial sliced room build (including after pre-hydration empty commit), while drag pauses it and post-commit rebuilds pause on motion', async () => {
    const globals = [
      'scheduler',
      'IS_REACT_ACT_ENVIRONMENT',
      'requestAnimationFrame',
      'cancelAnimationFrame',
    ] as const
    const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
    let time = 0
    let rafId = 0
    let tasks: { callback: () => void; signal: AbortSignal; due: number }[] = []
    const clock = spyOn(performance, 'now').mockImplementation(() => time)
    Object.assign(globalThis, {
      IS_REACT_ACT_ENVIRONMENT: true,
      requestAnimationFrame: () => ++rafId,
      cancelAnimationFrame: () => {},
      scheduler: {
        postTask(callback: () => void, { signal, delay }: { signal: AbortSignal; delay: number }) {
          tasks.push({ callback, signal, due: time + delay })
          return Promise.resolve()
        },
      },
    })
    const runDueTasks = () => {
      let ran = 0
      while (true) {
        tasks = tasks.filter((task) => !task.signal.aborted)
        if (!tasks.length) break
        const due = Math.min(...tasks.map((task) => task.due))
        if (due <= time + 1) time = Math.max(time, due)
        const index = tasks.findIndex((task) => task.due <= time)
        if (index < 0) break
        tasks.splice(index, 1)[0]!.callback()
        if (++ran > 100) throw new Error('Too many daylight tasks in one turn')
      }
    }

    const { nodes } = useScene.getState()
    const prevDragging = useViewer.getState().cameraDragging
    const prevRooms = daylightRooms.rooms
    sceneRegistry.clear()
    useScene.setState({ nodes: {} })
    useViewer.setState({ cameraDragging: false })

    let prepareCalls = 0
    let commitCalls = 0
    let nextCommittedRoomCount = 0
    const fakeRoom = {
      bounds: { intersectsBox: () => false },
    } as unknown as (typeof daylightRooms.rooms)[number]

    const prepare = spyOn(daylightRooms, 'prepare').mockImplementation((_input, _options) => {
      prepareCalls++
      let steps = 0
      const targetRooms = nextCommittedRoomCount
      return {
        needsLevelPose: false,
        advance() {
          steps++
          return steps >= 3
        },
        commit() {
          commitCalls++
          ;(daylightRooms as { rooms: typeof daylightRooms.rooms }).rooms =
            targetRooms > 0 ? [fakeRoom] : []
          return null
        },
        cancel() {},
      } as unknown as ReturnType<typeof daylightRooms.prepare>
    })

    let camera!: Camera
    function Rooms() {
      camera = useThree((state) => state.camera)
      useDaylightRooms()
      return null
    }

    const renderer = await create(createElement(Rooms))
    const moveCamera = (x: number) => {
      camera.position.x = x
      camera.updateMatrixWorld(true)
      updateViewMotion(camera)
    }

    try {
      // 1. Pre-hydration empty commit (s.committed !== null, rooms.length === 0).
      moveCamera(0)
      await renderer.advanceFrames(2, 0.016)
      time += 20
      runDueTasks()
      await renderer.advanceFrames(1, 0.016)
      expect(commitCalls).toBe(1)

      // 2. Scene hydrates with a wall, and cameraDragging pauses initial build.
      nextCommittedRoomCount = 1
      const wallObj = new Object3D()
      sceneRegistry.nodes.set('wall_1', wallObj)
      useScene.setState({
        nodes: { wall_1: WallNode.parse({ id: 'wall_1', start: [0, 0], end: [4, 0] }) },
      })
      useViewer.setState({ cameraDragging: true })
      invalidateRoomGeometry('wall_1')
      for (let i = 1; i <= 5; i++) {
        moveCamera(i)
        await renderer.advanceFrames(1, 0.016)
        time += 16
        runDueTasks()
      }
      expect(prepareCalls).toBe(1)
      expect(commitCalls).toBe(1)

      // 3. Releasing drag while the camera keeps moving programmatically commits the initial rooms.
      useViewer.setState({ cameraDragging: false })
      for (let i = 6; i <= 15; i++) {
        moveCamera(i)
        await renderer.advanceFrames(1, 0.016)
        time += 16
        runDueTasks()
      }
      expect(prepareCalls).toBe(2)
      expect(commitCalls).toBe(2)

      // 4. Once rooms have committed, a subsequent rebuild pauses while the observed camera moves.
      invalidateRoomGeometry('wall_1')
      for (let i = 16; i <= 25; i++) {
        moveCamera(i)
        await renderer.advanceFrames(1, 0.016)
        time += 16
        runDueTasks()
      }
      expect(prepareCalls).toBe(2)
      expect(commitCalls).toBe(2)

      // 5. Once the camera settles, the post-commit rebuild finishes and commits.
      for (let i = 0; i < 6; i++) {
        moveCamera(25)
        await renderer.advanceFrames(1, 0.016)
        time += 50
        runDueTasks()
      }
      expect(prepareCalls).toBe(3)
      expect(commitCalls).toBe(3)
    } finally {
      await act(() => renderer.unmount())
      resetViewMotion()
      prepare.mockRestore()
      clock.mockRestore()
      ;(daylightRooms as { rooms: typeof daylightRooms.rooms }).rooms = prevRooms
      sceneRegistry.clear()
      useScene.setState({ nodes })
      useViewer.setState({ cameraDragging: prevDragging })
      globals.forEach((key, i) => {
        if (saved[i]) Object.defineProperty(globalThis, key, saved[i]!)
        else Reflect.deleteProperty(globalThis, key)
      })
    }
  })
})
