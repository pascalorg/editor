import { expect, test } from 'bun:test'
import { FloorOpeningNode, SlabNode, ZoneNode } from '@pascal-app/core'
import { floorOpeningRenderDefinition } from '../../floor-opening/definition.render'
import { floorOpeningWalkFloor } from '../../floor-opening/walk-floor'
import { zoneRenderDefinition } from '../../zone/definition.render'
import { zoneWalkFloor } from '../../zone/walk-floor'
import { slabRenderDefinition } from '../definition.render'
import { slabWalkFloor } from '../walk-floor'

const square = (half: number): [number, number][] => [
  [-half, -half],
  [half, -half],
  [half, half],
  [-half, half],
]

test('a slab is a plate with its holes, and only a hole that is no shaft opens the storey', () => {
  const slab = (...sources: string[]) =>
    slabWalkFloor(
      SlabNode.parse({
        id: 'slab_a',
        polygon: square(5),
        holes: sources.map(() => square(1)),
        holeMetadata: sources.map((source) => ({ source })),
      }),
    )
  expect(slab()).toEqual({ plate: { outline: square(5), holes: [] }, open: false })
  expect(slab('elevator', 'stair')).toMatchObject({ open: false })
  expect(slab('elevator', 'manual')).toMatchObject({
    plate: { holes: [square(1), square(1)] },
    open: true,
  })
})

test('a zone names its room', () => {
  const zone = ZoneNode.parse({ id: 'zone_a', name: 'Reception', polygon: square(2) })
  expect(zoneWalkFloor(zone)).toEqual({ room: { outline: square(2), name: 'Reception' } })
  expect(zoneWalkFloor({ ...zone, polygon: [] })).toBeNull()
})

test('a void that an author cut opens the storey, and a shaft or a cut elsewhere does not', () => {
  const opening = (more: object) =>
    floorOpeningWalkFloor(
      FloorOpeningNode.parse({ id: 'floor-opening_a', polygon: square(1), ...more }),
    )
  expect(opening({})).toEqual({ open: true })
  for (const more of [{ source: 'stair' }, { source: 'elevator' }, { cutsPrimary: false }])
    expect(opening(more)).toBeNull()
})

test('each of the kinds tells the viewer of its own', () => {
  for (const [definition, walkFloor] of [
    [slabRenderDefinition, slabWalkFloor],
    [zoneRenderDefinition, zoneWalkFloor],
    [floorOpeningRenderDefinition, floorOpeningWalkFloor],
  ] as const)
    expect(definition.extensions?.['pascal:viewer']).toMatchObject({ walkFloor })
})
