import { expect, test } from 'bun:test'
import { createEditorApi } from './editor-api'
import { pressOf } from './press'

test('a press handed on keeps the key that was down with it, and its ray', () => {
  const press = pressOf({
    nativeEvent: { pointerId: 1, clientX: 5, clientY: 6, metaKey: true },
    ray: { origin: { x: 1, y: 2, z: 3 }, direction: { x: 0, y: -1, z: 0 } },
  })
  expect(press.command).toBe(true)
  // What the plan's middle dot picks up is handed on as a press already.
  expect(pressOf(createEditorApi(press).press!)).toEqual(press)
  expect(pressOf({ nativeEvent: { pointerId: 1 } }).command).toBe(false)
})
