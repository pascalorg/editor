import { expect, test } from 'bun:test'
import { recoveryBackend } from './viewer-canvas'

test('automatic recovery retries WebGPU once then ends on WebGL2', () => {
  expect(recoveryBackend('auto', 'webgpu', 0)).toBe('auto')
  expect(recoveryBackend('auto', 'webgpu', 1)).toBe('webgl')
  expect(recoveryBackend('webgl', 'webgl', 2)).toBeNull()
  expect(recoveryBackend('auto', 'webgl', 0)).toBe('webgl')
  expect(recoveryBackend('auto', 'webgl', 1)).toBeNull()
})

test('forced backends retry only themselves once', () => {
  for (const backend of ['webgl', 'webgpu'] as const) {
    expect(recoveryBackend(backend, backend, 0)).toBe(backend)
    expect(recoveryBackend(backend, backend, 1)).toBeNull()
  }
})
