import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test'
import { emitter, LevelNode, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useThumbnailAutosave } from './use-thumbnail-autosave'

const globals = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'] as const
const before = globals.map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
)

let root: Root
let tick = () => {}
let taken: string[] = []
const onCapture = ({ projectId }: { projectId: string }) => void taken.push(projectId)

function Autosave() {
  useThumbnailAutosave({ sceneId: 'house', enabled: true })
  return null
}

beforeEach(async () => {
  const window = new Window()
  const values = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true }
  for (const key of globals)
    Object.defineProperty(globalThis, key, { value: values[key], configurable: true })
  Object.defineProperty(document, 'visibilityState', { value: 'visible' })
  taken = []
  emitter.on('camera-controls:generate-thumbnail', onCapture)
  root = createRoot(document.createElement('div'))
  const timer = spyOn(globalThis, 'setInterval')
  timer.mockImplementation(((run: () => void) => {
    tick = run
    return 0
  }) as never)
  await act(async () => root.render(<Autosave />))
  timer.mockRestore()
})
afterEach(async () => {
  await act(async () => root.unmount())
  emitter.off('camera-controls:generate-thumbnail', onCapture)
  useViewer.getState().setWalkthroughMode(false)
  useScene.getState().unloadScene()
  setSystemTime()
  for (const [key, own] of before) {
    if (own) Object.defineProperty(globalThis, key, own)
    else Reflect.deleteProperty(globalThis, key)
  }
})

test('a thumbnail that is due during a walk is taken after it', () => {
  const level = LevelNode.parse({ level: 0 })
  useScene.getState().setScene({ [level.id]: level }, [level.id])
  useScene.getState().updateNode(level.id, { name: 'Ground floor' })
  setSystemTime(Date.now() + 60_000)
  useViewer.getState().setWalkthroughMode(true)
  tick()
  expect(taken).toEqual([])
  useViewer.getState().setWalkthroughMode(false)
  tick()
  tick()
  expect(taken).toEqual(['house'])
})
