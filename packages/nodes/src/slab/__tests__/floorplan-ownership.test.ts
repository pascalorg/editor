import { expect, test } from 'bun:test'
import { type FloorplanGeometry, type GeometryContext, SlabNode } from '@pascal-app/core'
import { slabDefinition } from '../definition'
import { buildSlabFloorplan, slabOutlineEditable } from '../floorplan'

// UX round point 4: a floor plate's outline and room-cut holes follow the rooms,
// so the plan offers no ring or hole handles on it — as the 3D view hides them.

const context = {
  resolve: () => undefined,
  children: [],
  siblings: [],
  parent: null,
  viewState: { selected: true },
} as unknown as GeometryContext

const square: [number, number][] = [
  [0, 0],
  [6, 0],
  [6, 4],
  [0, 4],
]
const hole: [number, number][] = [
  [2, 1],
  [3, 1],
  [3, 2],
  [2, 2],
]

const handles = (geometry: FloorplanGeometry | null): number => {
  if (!geometry) return 0
  if (geometry.kind === 'group') return geometry.children.reduce((n, c) => n + handles(c), 0)
  return geometry.kind.endsWith('-handle') ? 1 : 0
}

test('a hand-drawn slab keeps its outline and hole handles; a floor plate only those of its holes', () => {
  const manual = SlabNode.parse({ polygon: square, holes: [hole] })
  const base = SlabNode.parse({
    polygon: square,
    holes: [hole],
    boundary: 'auto',
    plateRole: 'base',
  })
  const platform = SlabNode.parse({ polygon: square, autoFromWalls: true, plateRole: 'platform' })
  expect(slabOutlineEditable(manual)).toBe(true)
  expect(slabOutlineEditable(base)).toBe(false)
  expect(slabOutlineEditable(platform)).toBe(false)
  const descriptors = (node: SlabNode) =>
    typeof slabDefinition.handles === 'function' ? slabDefinition.handles(node) : []
  expect(
    descriptors(manual).filter((handle) => handle.kind === 'point' && handle.list),
  ).toHaveLength(8)
  const points = descriptors(base).filter((handle) => handle.kind === 'point' && handle.list)
  expect(points.map((handle) => handle.kind === 'point' && handle.list?.field)).toEqual(
    hole.map(() => 'holes.0'),
  )
  expect(descriptors(platform).filter((handle) => handle.kind === 'point')).toHaveLength(0)
  expect(handles(buildSlabFloorplan(manual, context))).toBe(0)
  expect(handles(buildSlabFloorplan(base, context))).toBe(0)
  expect(handles(buildSlabFloorplan(platform, context))).toBe(0)
})

test('the plan leaves every hole of a slab open, whichever way it was drawn and where two overlap', () => {
  const other: [number, number][] = hole.map(([x, z]) => [x + 0.5, z])
  for (const holes of [
    [hole],
    [[...hole].reverse()],
    [hole, other],
    [hole, [...other].reverse()],
  ]) {
    const geometry = buildSlabFloorplan(SlabNode.parse({ polygon: square, holes }), context)
    const body = geometry?.kind === 'group' ? geometry.children[0] : null
    if (body?.kind !== 'path') throw Error('No body')
    const rings = body.d
      .split('Z')
      .filter((part) => part.trim())
      .map((part) => [...part.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((m) => [+m[1]!, +m[2]!]))
    /** The rings around a point, signed by the way each goes. */
    const around = (x: number, z: number) =>
      rings.flatMap((ring) => {
        let turns = 0
        ring.forEach(([ax, az], i) => {
          const [bx, bz] = ring[(i + 1) % ring.length]!
          if (az! > z !== bz! > z && x < ((bx! - ax!) * (z - az!)) / (bz! - az!) + ax!)
            turns += bz! > az! ? 1 : -1
        })
        return turns ? [turns] : []
      })
    const filled = (x: number, z: number) =>
      body.fillRule === 'evenodd'
        ? around(x, z).length % 2 === 1
        : around(x, z).reduce((sum, turn) => sum + turn, 0) !== 0
    expect(filled(1, 1.5)).toBe(true)
    for (const x of holes.length > 1 ? [2.2, 2.7, 3.2] : [2.2, 2.7])
      expect(filled(x, 1.5)).toBe(false)
  }
})
