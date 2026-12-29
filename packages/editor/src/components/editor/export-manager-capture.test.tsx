import { expect, test } from 'bun:test'
import { emitter } from '@pascal-app/core'
import { registerCompiledFrameSync, useViewer } from '@pascal-app/viewer'
import { create } from '@react-three/test-renderer'
import useEditor from '../../store/use-editor'
import { ExportManager } from './export-manager'

test('a model export ends its capture when a capture listener throws, and exports cleanly after', async () => {
  const renderer = await create(
    <>
      <group name="scene-renderer">
        <mesh>
          <boxGeometry />
          <meshStandardMaterial />
        </mesh>
      </group>
      <ExportManager />
    </>,
  )
  // A capture counted the way the batch and instance owners count theirs.
  let captures = 0
  const count = () => {
    captures++
  }
  const uncount = () => {
    captures--
  }
  const failure = new Error('capture listener failed')
  const thrower = () => {
    throw failure
  }
  emitter.on('thumbnail:before-capture', count)
  emitter.on('thumbnail:before-capture', thrower)
  emitter.on('thumbnail:after-capture', uncount)
  // The export waits two animation frames for export geometry: Bun has none, so they run at once.
  const frames = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => {
      queueMicrotask(() => callback(0))
      return 0
    },
  })
  try {
    const exportModel = useEditor.getState().modelExport!
    let thrown: unknown
    try {
      await exportModel('stl', { download: false })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(failure)
    expect(captures).toBe(0)
    expect(useViewer.getState().isExporting).toBe(false)

    emitter.off('thumbnail:before-capture', thrower)
    const artifact = await exportModel('stl', { download: false })
    // A binary STL: an 84-byte header, then 50 bytes for each of the box's 12 triangles.
    expect(artifact?.blob.size).toBe(84 + 12 * 50)
    expect(captures).toBe(0)
    expect(useViewer.getState().isExporting).toBe(false)
  } finally {
    emitter.off('thumbnail:before-capture', count)
    emitter.off('thumbnail:before-capture', thrower)
    emitter.off('thumbnail:after-capture', uncount)
    if (frames) Object.defineProperty(globalThis, 'requestAnimationFrame', frames)
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
    await renderer.unmount()
  }
})

test('a model export ends its capture when restoring levels throws, and exports cleanly after', async () => {
  const renderer = await create(
    <>
      <group name="scene-renderer">
        <mesh>
          <boxGeometry />
          <meshStandardMaterial />
        </mesh>
      </group>
      <ExportManager />
    </>,
  )
  let before = 0
  let after = 0
  // Inside the capture, the level snap syncs compiled frames first and the restore second.
  let syncs = 0
  const failure = new Error('level restore failed')
  const open = () => {
    before++
    syncs = 0
  }
  const close = () => {
    after++
  }
  const stop = registerCompiledFrameSync({
    pending: () => 0,
    settle: async () => {},
    sync() {
      if (before > after && ++syncs === 2) throw failure
    },
  })
  emitter.on('thumbnail:before-capture', open)
  emitter.on('thumbnail:after-capture', close)
  // The export waits two animation frames for export geometry: Bun has none, so they run at once.
  const frames = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame')
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    configurable: true,
    value: (callback: FrameRequestCallback) => {
      queueMicrotask(() => callback(0))
      return 0
    },
  })
  try {
    const exportModel = useEditor.getState().modelExport!
    let thrown: unknown
    try {
      await exportModel('stl', { download: false })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(failure)
    expect([before, after]).toEqual([1, 1])
    expect(useViewer.getState().isExporting).toBe(false)

    stop()
    const artifact = await exportModel('stl', { download: false })
    // A binary STL: an 84-byte header, then 50 bytes for each of the box's 12 triangles.
    expect(artifact?.blob.size).toBe(84 + 12 * 50)
    expect([before, after]).toEqual([2, 2])
    expect(useViewer.getState().isExporting).toBe(false)
  } finally {
    stop()
    emitter.off('thumbnail:before-capture', open)
    emitter.off('thumbnail:after-capture', close)
    if (frames) Object.defineProperty(globalThis, 'requestAnimationFrame', frames)
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
    await renderer.unmount()
  }
})
