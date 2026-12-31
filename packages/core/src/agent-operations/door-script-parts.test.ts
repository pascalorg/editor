import { describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  DoorNode,
  GeometryArtifactManifest,
  ItemNode,
  LevelNode,
  WallNode,
} from '../schema'
import { findBlockedDoors } from '../services/layout-clearance'

/**
 * A script of several parts far apart: the gutters along both sides of a cathedral are one object
 * whose box holds the whole nave, and the transept doors inside it.
 */
type Box = { min: [number, number, number]; max: [number, number, number] }
const GUTTERS: Box[] = [
  { min: [-20, 0, -10], max: [20, 1, -9] },
  { min: [-20, 0, 9], max: [20, 1, 10] },
]
/** Stands on the threshold once the object is placed. */
const POST: Box = { min: [-0.2, 0, -0.2], max: [0.2, 1, 0.2] }

const ring = ({ min, max }: Box): [number, number][] => [
  [min[0], min[2]],
  [max[0], min[2]],
  [max[0], max[2]],
  [min[0], max[2]],
]
const shapeOf = (boxes: Box[]) => ({
  tolerance: 0.005,
  bands: [{ y0: 0, y1: 1, polygons: boxes.map((box) => ({ outer: ring(box) })) }],
})
const partsOf = (boxes: Box[]) => boxes.map((bounds, i) => ({ id: `p${i}`, bounds }))

function blocked(manifest: object, item: object = {}) {
  const level = LevelNode.parse({ id: 'level_0', level: 0, children: ['wall_t', 'item_g'] })
  const wall = WallNode.parse({
    id: 'wall_t',
    parentId: level.id,
    start: [-3, 0],
    end: [3, 0],
    children: ['door_t'],
  })
  const door = DoorNode.parse({
    id: 'door_t',
    parentId: wall.id,
    wallId: wall.id,
    position: [3, 1.05, 0],
  })
  const gutter = ItemNode.parse({
    id: 'item_g',
    parentId: level.id,
    name: 'Gutters',
    asset: {
      id: 'script_g',
      category: 'structure',
      name: 'Gutters',
      thumbnail: '',
      src: `artifact://${'a'.repeat(64)}`,
      dimensions: [40, 1, 20],
    },
    source: {
      kind: 'script',
      script: 'b'.repeat(64),
      artifact: 'a'.repeat(64),
      manifest: GeometryArtifactManifest.parse({
        bounds: { min: [-20, 0, -10], max: [20, 1, 10] },
        triangles: 24,
        ...manifest,
      }),
    },
    ...item,
  })
  return findBlockedDoors({ nodes: [level, wall, door, gutter] as AnyNode[] })
}

describe('a door inside the box of a script of several parts', () => {
  test.each([
    ['its traced outline', { shape: shapeOf(GUTTERS) }],
    ['the boxes of its parts', { parts: partsOf(GUTTERS) }],
  ])('is clear when nothing of it stands there, by %s', (_, manifest) => {
    expect(blocked(manifest)).toEqual([])
    expect(blocked(manifest, { rotation: [0, 0.3, 0] })).toEqual([])
  })

  test.each([
    ['its traced outline', { shape: shapeOf([...GUTTERS, POST]) }],
    ['the boxes of its parts', { parts: partsOf([...GUTTERS, POST]) }],
  ])('is blocked by a part on its threshold, by %s, read as before', (_, manifest) => {
    const [issue] = blocked(manifest)
    expect(issue).toMatchObject({ doorId: 'door_t', itemId: 'item_g' })
    expect(issue?.reading).toHaveProperty('clearBy')
  })

  test('a gutter moved onto the threshold blocks it: the parts are read where the item stands', () => {
    expect(blocked({ parts: partsOf(GUTTERS) }, { position: [0, 0, 9.5] })).toHaveLength(1)
  })

  const face = { y: 1, polygon: ring(POST) }
  test.each([
    ['nothing but one box', {}],
    ['one part', { parts: partsOf([{ min: [-20, 0, -10], max: [20, 1, 10] }]) }],
    ['parts short of its bounds', { parts: partsOf([GUTTERS[0]!, POST]) }],
    ['a face of no part', { parts: partsOf(GUTTERS), surfaces: [face] }],
    ['an animation', { shape: shapeOf(GUTTERS), animations: [{ name: 'open', duration: 1 }] }],
  ])('is still blocked by the box when the manifest records %s', (_, manifest) => {
    expect(blocked(manifest)).toHaveLength(1)
  })
})
