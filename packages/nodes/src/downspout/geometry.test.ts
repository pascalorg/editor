import { describe, expect, test } from 'bun:test'
import { DownspoutNode } from '@pascal-app/core'
import { buildDownspoutGeometry } from './geometry'

describe('downspout geometry', () => {
  test('a run past the strap limit spreads its straps out instead of adding more', () => {
    const straps = (length: number) => {
      const vertices = (strapStyle: 'band' | 'none') =>
        buildDownspoutGeometry(
          DownspoutNode.parse({ length, lengthMode: 'manual', shape: 'rect', strapStyle }),
        ).getAttribute('position').count
      return vertices('band') - vertices('none')
    }
    const one = straps(1.8)
    expect(one).toBeGreaterThan(0)
    expect(straps(9)).toBe(5 * one)
    expect(straps(5000)).toBe(1000 * one)
  })

  test('preserves metre scale along a straight run', () => {
    const geometry = buildDownspoutGeometry(
      DownspoutNode.parse({
        id: 'downspout_uv',
        type: 'downspout',
        length: 3,
        shape: 'rect',
        strapStyle: 'none',
        terminal: 'straight',
      }),
    )
    const uv = geometry.getAttribute('uv')
    expect(geometry.getAttribute('uv2').count).toBe(uv.count)
    const values = Array.from({ length: uv.count }, (_, index) => [
      uv.getX(index),
      uv.getY(index),
    ]).flat()

    expect(Math.max(...values) - Math.min(...values)).toBeGreaterThanOrEqual(2.9)
  })
})
