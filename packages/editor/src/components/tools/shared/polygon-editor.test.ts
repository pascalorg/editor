import { describe, expect, test } from 'bun:test'
import { getSlabElevationAtPoint, getSlabMaxElevation, SlabNode } from '@pascal-app/core'
import { resolvePolygonHandleHeight } from './polygon-editor'

describe('resolvePolygonHandleHeight', () => {
  test('samples per-point slope height instead of floating downhill corners at getSlabMaxElevation', () => {
    const ramp = SlabNode.parse({
      id: 'slab_ramp_handles',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.2,
      thickness: 0.15,
      slope: { direction: 0, pitch: 45 }, // y(x, z) = 0.2 + x -> 0.2 at x=0, 4.2 at x=4
    })
    const sample = (x: number, z: number) => getSlabElevationAtPoint(ramp, x, z)

    // Downhill corner sits on the 0.2m low edge (+0.02 handle margin), not the 4.2m high edge.
    expect(resolvePolygonHandleHeight(0, 0, ramp.elevation, sample)).toBeCloseTo(0.22, 4)
    expect(resolvePolygonHandleHeight(2, 1, ramp.elevation, sample)).toBeCloseTo(2.22, 4)
    expect(resolvePolygonHandleHeight(4, 2, ramp.elevation, sample)).toBeCloseTo(4.22, 4)
    expect(resolvePolygonHandleHeight(0, 0, ramp.elevation, sample)).toBeLessThan(
      getSlabMaxElevation(ramp),
    )
  })

  test('falls back to flat surfaceHeight when surfaceHeightAt is omitted or non-finite', () => {
    expect(resolvePolygonHandleHeight(1, 2, 0.5)).toBeCloseTo(0.52, 4)
    expect(resolvePolygonHandleHeight(1, 2, 0.5, () => Number.NaN)).toBeCloseTo(0.52, 4)
  })
})
