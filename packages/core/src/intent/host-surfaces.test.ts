import { describe, expect, test } from 'bun:test'
import {
  BlockNode,
  CeilingNode,
  ColumnNode,
  DormerNode,
  FenceNode,
  GutterNode,
  LevelNode,
  RoofSegmentNode,
  ShelfNode,
  SlabNode,
  WallNode,
} from '../schema'
import type { AnyNode } from '../schema/types'
import { type Surface, surfacesOf } from './host-surfaces'
import {
  evaluateSurface,
  openingHostCoordinates,
  openingHostFeatures,
  surfaceCoordinates,
  surfaceFeatures,
} from './surface-charts'
import { placementSurface, surfaceBoundary } from './surface-placement'

const wall = { id: 'wall_s', start: [0, 0], end: [4, 3], height: 2.7 }
const segment = RoofSegmentNode.parse({
  id: 'rseg_s',
  width: 8,
  depth: 6,
  pitch: 30,
  wallHeight: 3,
})
const HOSTS: Record<string, AnyNode> = {
  level: LevelNode.parse({ id: 'level_s' }),
  slab: SlabNode.parse({
    id: 'slab_s',
    elevation: 0.4,
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  }),
  ceiling: CeilingNode.parse({
    id: 'ceiling_s',
    polygon: [
      [0, 0],
      [4, 0],
      [4, 4],
    ],
  }),
  wall: WallNode.parse(wall),
  curved: WallNode.parse({ ...wall, curveOffset: 1 }),
  railing: WallNode.parse({ ...wall, wallType: 'railing' }),
  roof: segment,
  glazed: { ...segment, roofSystem: 'glazed' } as AnyNode,
  gutter: GutterNode.parse({ id: 'gutter_s', length: 4 }),
  dormer: DormerNode.parse({ id: 'dormer_s' }),
  fence: FenceNode.parse({ id: 'fence_s', start: [0, 0], end: [5, 1] }),
  shelf: ShelfNode.parse({ id: 'shelf_s' }),
  column: ColumnNode.parse({ id: 'column_s' }),
  block: BlockNode.parse({ id: 'block_s' }),
}
const said = (surface: Surface) =>
  `${surface.dim} ${surface.facing ?? '-'}: ${surface.takes.join('+') || 'nothing'}${surface.carries ? '' : ', stays its own'}`

describe('surfacesOf', () => {
  test.each([
    ['level', { ground: 'surface up: load, stays its own' }],
    ['slab', { top: 'surface up: load, stays its own' }],
    ['ceiling', { underside: 'surface down: fixing' }],
    ['wall', { a: 'surface side: fixing+passage+light', b: 'surface side: fixing+passage+light' }],
    ['curved', { a: 'surface side: fixing', b: 'surface side: fixing' }],
    ['railing', { a: 'surface side: fixing+passage', b: 'surface side: fixing+passage' }],
    ['gutter', { run: 'curve slope: runoff' }],
    ['fence', { centerline: 'curve -: passage' }],
    ['column', { top: 'surface up: load' }],
  ] as const)('%s says what it takes', (name, expected) => {
    const surfaces = surfacesOf(HOSTS[name]!)
    expect(Object.fromEntries(surfaces.map((s) => [s.id, said(s)]))).toEqual(expected)
  })

  test('a roof takes fixings and light on its slopes, a gutter on its eaves, openings on its gables', () => {
    const by = new Map(surfacesOf(segment).map((s) => [s.id, said(s)]))
    expect(by.get('slope:front')).toBe('surface slope: fixing+light')
    expect(by.get('eave:+Z')).toBe('curve slope: fixing')
    expect(by.get('ridge:main')).toBe('curve slope: exhaust')
    for (const id of openingHostFeatures(segment))
      expect(by.get(id)).toBe('surface side: light+passage')
    for (const surface of surfacesOf(HOSTS.glazed!))
      if (surface.id.startsWith('slope:')) expect(surface.takes).toEqual([])
  })

  test('a block answers face by face', () => {
    const counts = new Map<string, number>()
    for (const surface of surfacesOf(HOSTS.block!))
      counts.set(said(surface), (counts.get(said(surface)) ?? 0) + 1)
    expect(Object.fromEntries(counts)).toEqual({
      'surface up: load': 1,
      'surface side: fixing': 4,
      'surface down: fixing': 1,
    })
  })

  test('every chart is the one bindings are read by', () => {
    for (const host of Object.values(HOSTS)) {
      const surfaces = surfacesOf(host).filter((surface) => !surface.endless)
      expect(new Set(surfaces.map((s) => s.id))).toEqual(
        new Set([...surfaceFeatures(host), ...openingHostFeatures(host)]),
      )
      for (const surface of surfaces) {
        const point: [number, number, number] = [0.7, 0.4, 0.3]
        if (surfaceFeatures(host).includes(surface.id)) {
          const at = surfaceCoordinates(host, surface.id, point)
          expect(surface.at(point)).toEqual(at)
          expect(surface.frame(at.u, at.v)).toEqual(evaluateSurface(host, surface.id, at.u, at.v))
          expect(surface.boundary()).toEqual(
            surfaceBoundary(host, surface.id).map((p) => surfaceCoordinates(host, surface.id, p)),
          )
        } else {
          const [u, v, offset] = openingHostCoordinates(host, surface.id, point)
          expect(surface.at(point)).toEqual({ u, v, offset })
        }
      }
    }
  })

  test('the surface classes placement still reads agree with it', () => {
    const FACING = { floor: 'up', wall: 'side', ceiling: 'down', roof: 'slope' } as const
    for (const host of Object.values(HOSTS))
      for (const surface of surfacesOf(host)) {
        const known = surface.endless ? placementSurface(host) : placementSurface(host, surface.id)
        if (known === 'item') expect(surface.carries).toBe(true)
        else if (surface.facing) {
          if (openingHostFeatures(host).includes(surface.id) && known === 'roof') continue
          expect(surface.facing).toBe(FACING[known])
          expect(surface.carries).toBe(known !== 'floor')
        }
      }
  })
})
