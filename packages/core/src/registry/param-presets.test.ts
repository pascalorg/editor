import { describe, expect, test } from 'bun:test'
import { matchActivePreset } from './param-presets'
import type { ParamPresetOption } from './types'

type SampleNode = {
  preset?: string
  width: number
  height: number
  curb: boolean
  offset?: [number, number]
  unrelated: string
}

const PRESETS: readonly ParamPresetOption<SampleNode>[] = [
  {
    id: 'small',
    label: 'Small',
    patch: { width: 0.8, height: 1.0, curb: false, offset: [0, 0.1] },
  },
  {
    id: 'large',
    label: 'Large',
    patch: { width: 1.6, height: 2.0, curb: true, offset: [0.25, 0.5] },
  },
]

describe('matchActivePreset', () => {
  test('matches exact scalar, boolean, and tuple fields while ignoring unrelated fields', () => {
    const node: SampleNode = {
      width: 0.8,
      height: 1.0,
      curb: false,
      offset: [0, 0.1],
      unrelated: 'anything',
    }
    expect(matchActivePreset(node, PRESETS)).toBe('small')
  })

  test('matches numeric values within float tolerance and rejects outside tolerance', () => {
    const within: SampleNode = {
      width: 0.8 + 5e-7,
      height: 1.0 - 5e-7,
      curb: false,
      offset: [0, 0.1 + 5e-7],
      unrelated: 'x',
    }
    expect(matchActivePreset(within, PRESETS)).toBe('small')

    const outside: SampleNode = {
      width: 0.8 + 1e-4,
      height: 1.0,
      curb: false,
      offset: [0, 0.1],
      unrelated: 'x',
    }
    expect(matchActivePreset(outside, PRESETS)).toBeNull()
  })

  test('returns null (Custom) when any patched field differs', () => {
    const tweaked: SampleNode = {
      width: 1.6,
      height: 2.0,
      curb: false,
      offset: [0.25, 0.5],
      unrelated: 'x',
    }
    expect(matchActivePreset(tweaked, PRESETS)).toBeNull()
  })

  test('returns null for null/undefined nodes, empty preset list, or empty patches', () => {
    expect(matchActivePreset(null, PRESETS)).toBeNull()
    expect(matchActivePreset(undefined, PRESETS)).toBeNull()
    expect(
      matchActivePreset({ width: 0.8, height: 1.0, curb: false, unrelated: '' }, []),
    ).toBeNull()
    expect(
      matchActivePreset({ width: 0.8, height: 1.0, curb: false, unrelated: '' }, [
        { id: 'empty', label: 'Empty', patch: {} },
      ]),
    ).toBeNull()
  })
})
