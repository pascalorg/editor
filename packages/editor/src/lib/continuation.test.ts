import { describe, expect, test } from 'bun:test'
import { LeanToExtensionNode, nodeRegistry, registerNode } from '@pascal-app/core'
import {
  CONTINUATION_PROFILES,
  continuationContextOf,
  keyCyclableContinuationContext,
  nextContinuation,
  nextShape,
} from './continuation'
import { DRAWING_OUTLINE_EXTENSION_KEY } from './drawing-outline-extension'

describe('canopy continuation', () => {
  test('maps the canopy tool to its own single and continuous profile', () => {
    const restore = nodeRegistry._snapshot()
    try {
      registerNode({
        kind: 'lean-to-extension',
        schema: LeanToExtensionNode,
        schemaVersion: 1,
        defaults: () => ({}),
        capabilities: {},
        extensions: { [DRAWING_OUTLINE_EXTENSION_KEY]: { outlines: [], continues: 'canopy' } },
      } as never)
      expect(continuationContextOf('lean-to-extension')).toBe('canopy')
    } finally {
      restore()
    }
    expect(CONTINUATION_PROFILES.canopy.default).toBe('single')
    expect(nextContinuation('canopy', 'single')).toBe('continuous')
    expect(nextContinuation('canopy', 'continuous')).toBe('single')
  })
})

describe('wall drawing mode', () => {
  test('is picked in the Build panel, never cycled by C or a HUD chip', () => {
    expect(CONTINUATION_PROFILES.wall.options).toEqual(['room', 'single', 'rectangle'])
    expect(keyCyclableContinuationContext('wall')).toBeNull()
  })

  test('other contexts still cycle from the keyboard', () => {
    expect(keyCyclableContinuationContext('fence')).toBe('fence')
    expect(keyCyclableContinuationContext('point')).toBe('point')
    expect(keyCyclableContinuationContext(null)).toBeNull()
  })
})

describe('shapes', () => {
  test('T goes through them, C leaves the ones that are not the first alone', () => {
    const shapes = ['single', 'curved', 'freehand', 'continuous']
    expect(shapes.map((mode) => nextShape('fence', mode))).toEqual([
      'curved',
      'freehand',
      'continuous',
      'curved',
    ])
    expect(shapes.map((mode) => nextContinuation('fence', mode))).toEqual([
      'continuous',
      'curved',
      'freehand',
      'single',
    ])
    expect(nextShape('point', 'once')).toBeNull()
    expect(nextShape(null, 'once')).toBeNull()
  })
})
