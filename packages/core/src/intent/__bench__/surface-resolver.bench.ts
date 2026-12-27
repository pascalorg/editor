import { readFileSync } from 'node:fs'
import { type AnyNode, BuildingNode, ClassElementNode, LevelNode, SlabNode } from '../../schema'
import { intentReader, resolveAll } from '../graph'
import { resolveIntent } from '../resolver'

const path = process.argv[2]
if (!path) throw new Error('Pass a canonical house scene JSON path')
const source = JSON.parse(readFileSync(path, 'utf8'))
const house: Record<string, AnyNode> = source.nodes ?? source.scene?.nodes ?? source
for (const [name, base, count, followers, budget] of [
  ['house', house, 0, 12, 1],
  ['syn-el-50k', {}, 50_000, 100, 5],
] as const) {
  const baseNodes: Record<string, AnyNode> = base
  const originalLevel = Object.values(baseNodes).find(
    (node) =>
      node.type === 'level' && node.parentId && baseNodes[node.parentId]?.type === 'building',
  )
  const building = BuildingNode.parse(
    originalLevel?.parentId ? baseNodes[originalLevel.parentId] : { id: 'building_benchmark' },
  )
  const level = LevelNode.parse(originalLevel ?? { id: 'level_benchmark', parentId: building.id })
  const topOrdinal = Math.max(
    level.level,
    ...Object.values(baseNodes)
      .filter((node) => node.type === 'level' && node.parentId === building.id)
      .map((node) => (node as LevelNode).level),
  )
  const upper = LevelNode.parse({
    id: 'level_followers',
    parentId: building.id,
    level: topOrdinal + 1,
  })
  const host = SlabNode.parse({
    id: 'slab_benchmark',
    parentId: level.id,
    elevation: 0.4,
    polygon: [
      [0, 0],
      [20, 0],
      [20, 20],
      [0, 20],
    ],
  })
  const records: Record<string, AnyNode> = { ...base }
  for (const node of [building, level, upper, host]) records[node.id] = node
  building.children = [...new Set([...building.children, level.id, upper.id])]
  level.children = [...level.children, host.id]
  const template = ClassElementNode.parse({
    id: 'pump_template',
    type: 'pump',
    parentId: level.id,
    containedIn: level.id,
  })
  for (let i = 0; i < count; i++) {
    const node = { ...template, id: `pump_population_${i}` as typeof template.id }
    records[node.id] = node
    level.children.push(node.id as (typeof level.children)[number])
  }
  for (let i = 0; i < followers; i++) {
    const follower = ClassElementNode.parse({
      id: `pump_follower_${i}`,
      type: 'pump',
      parentId: upper.id,
      containedIn: upper.id,
      surfaceBinding: { target: host.id, feature: 'top', u: i * 0.1, v: 1, pose: 'normal' },
    })
    records[follower.id] = follower
    upper.children.push(follower.id as (typeof upper.children)[number])
  }
  const nodes = resolveAll(records)
  for (const [edit, id, patch] of [
    ['host', host.id, { elevation: 0.7 }],
    ['level', level.id, { height: (level.height ?? 3) + 1 }],
    ['building', building.id, { position: [2, 1, 3] }],
  ] as const) {
    const changed = { ...nodes, [id]: { ...nodes[id], ...patch } }
    const reader = intentReader(changed, nodes)
    let evaluated = 0
    reader.evaluated = () => evaluated++
    const samples: number[] = []
    let patches = 0
    for (let i = 0; i < 220; i++) {
      evaluated = 0
      const start = performance.now()
      patches = resolveIntent(reader, [id]).length
      if (i >= 20) samples.push(performance.now() - start)
    }
    samples.sort((a, b) => a - b)
    const p95 = samples[190]!
    console.log(
      JSON.stringify({
        fixture: name,
        edit,
        nodes: Object.keys(nodes).length,
        followers,
        evaluated,
        patches,
        p50Ms: samples[100],
        p95Ms: p95,
        budgetMs: budget,
      }),
    )
    if (p95 > budget) throw new Error(`${name}/${edit} resolver budget exceeded`)
  }
}
