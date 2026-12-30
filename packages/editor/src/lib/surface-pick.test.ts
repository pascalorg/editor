import { expect, test } from 'bun:test'
import { nodeRegistry, registerNode } from '@pascal-app/core'
import { isMeasurementOverlay } from './surface-pick'

test('a tracing aid that cannot be selected is measured over, an annotation is not', () => {
  const restore = nodeRegistry._snapshot()
  try {
    for (const [kind, selectable] of [
      ['test:underlay', false],
      ['test:annotation', { hitVolume: 'bbox' }],
    ] as const)
      registerNode({
        kind,
        schemaVersion: 1,
        schema: { safeParse: (data: unknown) => ({ success: true, data }) },
        category: 'analysis',
        capabilities: { selectable },
        renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
        defaults: () => ({}),
      } as never)
    expect(isMeasurementOverlay({ type: 'test:underlay' } as never)).toBe(false)
    expect(isMeasurementOverlay({ type: 'test:annotation' } as never)).toBe(true)
  } finally {
    restore()
  }
})
