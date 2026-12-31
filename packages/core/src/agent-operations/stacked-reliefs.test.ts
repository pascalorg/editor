import { describe, expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, type ItemNode, LevelNode, WallNode } from '../schema'
import { layoutIssuesFromScene } from '../services/layout-clearance'
import { authoredItem } from './__fixtures__/add-object-cases'
import { verifyScene } from './index'

type Size = [number, number, number]
type Fields = Partial<ItemNode> & { size?: Size; category?: string }

const building = BuildingNode.parse({ id: 'building_a' })
const level = LevelNode.parse({ id: 'level_0', parentId: building.id, level: 0 })
const wall = WallNode.parse({
  id: 'wall_west',
  parentId: level.id,
  start: [0, 0],
  end: [12, 0],
  height: 10,
  thickness: 0.3,
})

const piece = (
  id: string,
  parentId: string,
  { size = [10, 8, 0.6], category = 'facade', ...node }: Fields = {},
): ItemNode => ({ ...authoredItem(`item_${id}`, parentId, { name: id, category, size }), ...node })

const overlaps = (...items: AnyNode[]) =>
  layoutIssuesFromScene([building, level, wall, ...items]).filter(
    ({ type }) => type === 'item_overlap',
  )
const ADVICE = /update the existing object .*rather than stacking a second relief over it/

describe('scripted reliefs stacked in one volume', () => {
  test('two facades of a storey keep their one overlap finding, which now says to edit', () => {
    const found = overlaps(
      piece('04_west_facade_monument', level.id),
      piece('10_west_facade_deep_relief', level.id, { position: [0, 0, 0.1] }),
    )
    expect(found).toHaveLength(1)
    expect(found[0]!.message).toMatch(/83% of the smaller/)
    expect(found[0]!.message).toMatch(ADVICE)
  })

  test('building, wall and mixed hosts, which the storey reading skips, are found too', () => {
    const envelope = { transversal: 'envelope' as const }
    const pairs: [ItemNode, ItemNode][] = [
      [
        piece('monument', building.id, envelope),
        piece('relief', building.id, { ...envelope, category: 'object', position: [0, 0, 0.1] }),
      ],
      [piece('monument', building.id, envelope), piece('relief', level.id)],
      [
        piece('monument', wall.id, { position: [6, 0, 0] }),
        piece('relief', wall.id, { position: [6, 0, 0.1] }),
      ],
    ]
    for (const pair of pairs) {
      const found = overlaps(...pair)
      expect(found).toHaveLength(1)
      expect(found[0]!.nodeIds).toEqual(pair.map(({ id }) => id))
      expect(found[0]!.message).toMatch(ADVICE)
    }
  })

  test('verify_scene reports the building-hosted pair', () => {
    const items = [
      piece('monument', building.id, { transversal: 'envelope' }),
      piece('relief', building.id, { transversal: 'envelope' }),
    ]
    const nodes = Object.fromEntries([building, level, ...items].map((n) => [n.id, n]))
    expect(JSON.stringify(verifyScene(nodes, {}, {}).result)).toMatch(/stacking a second relief/)
  })

  test('adjacent, stacked in height and lightly embedded pieces stay clean', () => {
    const host = { transversal: 'envelope' as const }
    const base = piece('monument', building.id, host)
    for (const position of [
      [10, 0, 0],
      [0, 8, 0],
      [0, 0, 0.6],
      [0, 0, 0.5],
    ] as Size[])
      expect(overlaps(base, piece('relief', building.id, { ...host, position }))).toEqual([])
  })

  test('a frame inside its envelope, a hollow ring read by its box, and furniture are not stacked reliefs', () => {
    const shell = piece('shell', building.id, { transversal: 'envelope' })
    expect(overlaps(shell, piece('frame', building.id, { transversal: 'structure' }))).toEqual([])
    const ring = piece('parapet', building.id, { transversal: 'envelope', size: [12, 1, 10] })
    expect(overlaps(ring, piece('relief', building.id, { transversal: 'envelope' }))).toEqual([])
    for (const { message } of overlaps(
      piece('sofa', level.id, { category: 'sofa', size: [2.4, 0.8, 0.9] }),
      piece('bench', level.id, { category: 'bench', size: [2, 0.5, 0.5] }),
    ))
      expect(message).not.toMatch(ADVICE)
  })

  test('two deep facades without parts are found where their boxes coincide', () => {
    const deep = { transversal: 'envelope' as const, size: [41, 69, 15] as Size }
    const front = piece('west_facade_monument', building.id, deep)
    expect(overlaps(front, piece('west_facade_relief', building.id, deep))).toHaveLength(1)
    const small = { ...deep, size: [6, 10, 0.8] as Size }
    expect(overlaps(front, piece('portal', building.id, small))).toEqual([])
  })

  test('a malformed or unmeasured manifest is left out and does not throw', () => {
    const good = piece('facade_a', building.id, { transversal: 'envelope' })
    for (const manifest of [
      undefined,
      { bounds: {} },
      { bounds: { min: null, max: null } },
      { bounds: { min: [0, 0, null], max: [1, 1, 1] } },
      { bounds: good.source!.manifest.bounds },
    ])
      for (const host of [building.id, level.id, wall.id]) {
        const bad = piece('facade_b', host)
        bad.source = { ...bad.source, manifest } as never
        expect(() => overlaps(good, bad)).not.toThrow()
      }
  })

  test('parts that miss each other inside overlapping boxes are not stacked', () => {
    const jambs = (id: string, x: number) => {
      const item = piece(id, building.id, { transversal: 'envelope' })
      item.source!.manifest.parts = [-x, x].map((at, i) => ({
        id: `jamb_${i}`,
        bounds: { min: [at - 0.4, 0, -0.3], max: [at + 0.4, 8, 0.3] },
      })) as never
      item.source!.manifest.bounds = { min: [-x - 0.4, 0, -0.3], max: [x + 0.4, 8, 0.3] }
      return item
    }
    expect(overlaps(jambs('outer', 4), jambs('inner', 2))).toEqual([])
    expect(overlaps(jambs('outer', 4), jambs('inner', 3.9))).toHaveLength(1)
  })
})
