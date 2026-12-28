import { describe, expect, test } from 'bun:test'
import { getSlabElevationAtPoint, getSlabMaxElevation, SlabNode } from '@pascal-app/core'
import { resolvePolygonHandleHeight, resolvePolygonHandlePlacement } from './polygon-editor'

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

describe('resolvePolygonHandlePlacement', () => {
  test('keeps low positive ramp handles standing on editY instead of sinking below the slab', () => {
    const lowRamp = SlabNode.parse({
      id: 'slab_low_ramp',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.05,
      thickness: 0.15,
      slope: { direction: 0, pitch: 10 },
    })
    const sample = (x: number, z: number) => getSlabElevationAtPoint(lowRamp, x, z)

    const low = resolvePolygonHandlePlacement(0, 0, 0, lowRamp.elevation, sample)
    expect(low.baseY).toBeCloseTo(0, 4)
    expect(low.height).toBeCloseTo(0.15, 4)
    expect(low.centerY).toBeCloseTo(0.075, 4)
    expect(low.topY).toBeCloseTo(0.15, 4)

    const high = resolvePolygonHandlePlacement(4, 0, 0, lowRamp.elevation, sample)
    const highSurface = sample(4, 0)
    expect(high.baseY).toBeCloseTo(0, 4)
    expect(high.height).toBeCloseTo(highSurface + 0.02, 4)
    expect(high.topY).toBeCloseTo(highSurface + 0.02, 4)
  })

  test('anchors recessed or descending negative surface handles on the surface instead of floating at editY', () => {
    const descending = resolvePolygonHandlePlacement(0, 0, 3, -0.4, () => -0.4)
    expect(descending.baseY).toBeCloseTo(2.6, 4)
    expect(descending.height).toBeCloseTo(0.15, 4)
    expect(descending.centerY).toBeCloseTo(2.675, 4)
    expect(descending.topY).toBeCloseTo(2.75, 4)
  })
})
