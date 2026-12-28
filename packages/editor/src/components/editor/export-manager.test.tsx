import { afterEach, beforeEach, expect, jest, type Mock, spyOn, test } from 'bun:test'
import { emitter } from '@pascal-app/core'
import * as viewer from '@pascal-app/viewer'
import { act, createRoot, extend } from '@react-three/fiber'
import * as THREE from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'
import useEditor from '../../store/use-editor'
import { ExportManager } from './export-manager'

extend({ Group: THREE.Group })

let root: ReturnType<typeof createRoot>
let settle: Mock<typeof viewer.settleCompiledFrames>
let parse: Mock<GLTFExporter['parse']>
let captured = 0
const capture = () => {
  captured++
}

/** Each wait for the scene, in turn: how to end it, and the signal it was given. */
const waits: { end: () => void; signal?: AbortSignal }[] = []
/** Let everything run that waits for no timer. */
const turn = async () => {
  for (let index = 0; index < 100; index++) await Promise.resolve()
}

beforeEach(async () => {
  waits.length = 0
  captured = 0
  root = createRoot({
    width: 1,
    height: 1,
    style: {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement)
  await root.configure({
    frameloop: 'never',
    gl: { render() {}, setSize() {}, setPixelRatio() {} } as never,
  })
  await act(async () => {
    root.render(
      <>
        <group name="scene-renderer" />
        <ExportManager />
      </>,
    )
  })
  settle = spyOn(viewer, 'settleCompiledFrames').mockImplementation(
    (signal) =>
      new Promise((end, reject) => {
        waits.push({ end, signal })
        signal?.addEventListener('abort', () => reject(signal.reason))
      }),
  )
  // The file is never finished.
  parse = spyOn(GLTFExporter.prototype, 'parse').mockImplementation(() => {})
  emitter.on('thumbnail:before-capture', capture)
  jest.useFakeTimers()
})

afterEach(async () => {
  jest.useRealTimers()
  emitter.off('thumbnail:before-capture', capture)
  settle.mockRestore()
  parse.mockRestore()
  await act(async () => root.unmount())
})

function start() {
  const run = { failed: '' }
  useEditor.getState().modelExport!('glb', { download: false }).catch((error) => {
    run.failed = error.message
  })
  return run
}

test('an export that timed out captures nothing when the scene is ready after all', async () => {
  const run = start()
  waits[0]!.end()
  await turn()
  // The frames in which geometry mounts; an edit in them holds the second wait.
  jest.advanceTimersByTime(500)
  await turn()
  expect(waits).toHaveLength(2)
  jest.advanceTimersByTime(179_499)
  await turn()
  expect(run.failed).toBe('')
  jest.advanceTimersByTime(1)
  await turn()
  expect(run.failed).toContain('GLB export timed out after 180 s')
  waits[1]!.end()
  await turn()
  expect(captured).toBe(0)
  expect(parse).not.toHaveBeenCalled()
})

test('an export that timed out waits for nothing more', async () => {
  const run = start()
  jest.advanceTimersByTime(180_000)
  await turn()
  expect(run.failed).toContain('GLB export timed out after 180 s')
  expect(waits[0]!.signal?.aborted).toBe(true)
  waits[0]!.end()
  jest.advanceTimersByTime(1_000)
  await turn()
  expect(waits).toHaveLength(1)
})

test('one deadline holds for the scene and the file, and is named whole', async () => {
  const run = start()
  jest.advanceTimersByTime(170_000)
  waits[0]!.end()
  await turn()
  jest.advanceTimersByTime(500)
  await turn()
  waits[1]!.end()
  await turn()
  expect(captured).toBe(1)
  expect(parse).toHaveBeenCalledTimes(1)
  jest.advanceTimersByTime(9_499)
  await turn()
  expect(run.failed).toBe('')
  jest.advanceTimersByTime(1)
  await turn()
  expect(run.failed).toContain('GLB export timed out after 180 s')
})
