import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { type AnyNode, BuildingNode, LevelNode, SiteNode, WallNode } from '../../index'
import corpus from '../../ingress/corpus-baseline.json'
import { prepareSceneSnapshot } from '../../store/use-scene'
import observations from './__fixtures__/junctions/observations.json'
import {
  checkRestrictions,
  collect,
  digest,
  layout,
  orderedLevels,
} from './__fixtures__/junctions/parity.test'
import { readWallJoins } from './wall-joins'

const synthetic = { 'syn-30k': 30, 'syn-50k': 50, 'syn-el-50k': 10 }
type Point = [number, number]

// Only walls and their containers affect these junctions. IDs also break equal-angle ties.
function syntheticScene(name: keyof typeof synthetic) {
  const suffix = (key: string) =>
    createHash('sha256').update(`${0x50_41_53_43}:${name}:${key}`).digest('hex').slice(0, 16)
  const site = SiteNode.parse({ id: 'site_test', children: ['building_test'] })
  const building = BuildingNode.parse({ id: 'building_test', parentId: site.id })
  const nodes: Record<string, AnyNode> = { [site.id]: site, [building.id]: building }
  for (let i = 0; i < synthetic[name]; i++) {
    const level = LevelNode.parse({
      id: name === 'syn-el-50k' ? `level_lab${i}` : `level_${suffix(`level-${i}`)}`,
      level: i,
      height: 3.4,
      parentId: building.id,
    })
    building.children.push(level.id)
    nodes[level.id] = level
    if (name === 'syn-el-50k') continue
    const wall = (key: string, start: Point, end: Point) => {
      const w = WallNode.parse({
        id: `wall_${suffix(`${i}-${key}`)}`,
        parentId: level.id,
        start,
        end,
        height: 3,
        thickness: 0.16,
      })
      level.children.push(w.id)
      nodes[w.id] = w
    }
    // Twenty 10 m bays on either side of a 3 m corridor. Each bay owns its far partition.
    for (const side of [-1, 1]) wall(`start-${side}`, [0, side * 1.5], [0, side * 10])
    for (const x of [0, 200]) wall(`hall-end-${x}`, [x, -1.5], [x, 1.5])
    for (let bay = 0; bay < 20; bay++) {
      const x = bay * 10
      for (const side of [-1, 1]) {
        const room = `${bay}-${side}`
        const outer = side * 10
        const hall = side * 1.5
        wall(`${room}-facade`, [x, outer], [x + 10, outer])
        wall(`${room}-hall`, [x, hall], [x + 10, hall])
        wall(`${room}-partition`, [x + 10, hall], [x + 10, outer])
      }
    }
  }
  return { nodes, rootNodeIds: [site.id], familyVersions: { wall: 12 } }
}

function sourceFor(name: string) {
  if (Object.hasOwn(synthetic, name)) return syntheticScene(name as keyof typeof synthetic)
  const raw = JSON.parse(
    readFileSync(new URL(`../../lib/__fixtures__/plate-corpus/${name}`, import.meta.url), 'utf8'),
  )
  return raw.sceneGraph ?? raw
}

function levelsFor(name: string, variant: 'raw' | 'normalized') {
  const source = sourceFor(name)
  const nodes: Record<string, AnyNode> = source.nodes
  if (variant === 'raw') return orderedLevels(nodes)
  const roots =
    source.rootNodeIds ??
    Object.values(nodes)
      .filter((n) => n.parentId == null)
      .map((n) => n.id)
  return orderedLevels(prepareSceneSnapshot(nodes, roots, source).nodes)
}

describe('frozen wall junctions', () => {
  test('covers every ingress and synthetic source', () => {
    expect(Object.keys(observations).sort()).toEqual(
      [...Object.keys(corpus), ...Object.keys(synthetic)].sort(),
    )
  })
  for (const [name, variants] of Object.entries(observations)) {
    for (const variant of ['raw', 'normalized'] as const) {
      test(`${name} ${variant}`, () => {
        let orderedWalls = 0,
          junctions = 0,
          halves = 0
        const levels = levelsFor(name, variant).map(({ id, walls }) => {
          const index = collect(walls)
          if (variant === 'normalized') {
            const stored = readWallJoins(walls, new Map(walls.map((w) => [w.id, w.links])))
            expect(digest(layout(stored))).toBe(digest(layout(index)))
          }
          orderedWalls += walls.length
          junctions += index.junctions.length
          for (const row of index.links.values()) halves += row.length
          return [id, walls.map((w) => w.id), digest(layout(index))]
        })
        expect({
          orderedWalls,
          junctions,
          pairs: halves / 2,
          digest: digest(levels),
        }).toStrictEqual(variants[variant])
      })
    }
  }
})

for (const variant of ['raw', 'normalized'] as const) {
  describe(`restricted wall junctions (${variant})`, () => {
    for (const name of Object.keys(corpus)) {
      test(name, () => {
        for (const { walls } of levelsFor(name, variant)) checkRestrictions(collect(walls))
      })
    }
  })
}
