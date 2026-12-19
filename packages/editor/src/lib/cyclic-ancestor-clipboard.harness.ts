import { BuildingNode, LevelNode, SiteNode, useScene, WallNode } from '@pascal-app/core'
import { duplicateNodesToLevel } from './scene-clipboard'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}

const siteA = SiteNode.parse({
  id: 'site_a',
  parentId: 'site_b',
  children: ['site_b', 'building_a'],
})
const siteB = SiteNode.parse({
  id: 'site_b',
  parentId: 'site_a',
  children: ['site_a'],
})
const building = BuildingNode.parse({
  id: 'building_a',
  parentId: 'site_a',
  children: ['level_a'],
})
const level = LevelNode.parse({
  id: 'level_a',
  parentId: 'building_a',
  children: ['wall_a'],
  level: 0,
})
const wall = WallNode.parse({
  id: 'wall_a',
  parentId: 'level_a',
  start: [0, 0],
  end: [4, 0],
  children: [],
})

function cycles(id: string): boolean {
  const nodes = useScene.getState().nodes
  const seen = new Set<string>()
  let parent = nodes[id]?.parentId
  while (typeof parent === 'string') {
    if (seen.has(parent)) return true
    seen.add(parent)
    parent = nodes[parent]?.parentId ?? null
  }
  return false
}

try {
  useScene.getState().setScene(
    {
      site_a: siteA,
      site_b: siteB,
      building_a: building,
      level_a: level,
      wall_a: wall,
    },
    ['site_a'],
  )
} catch {
  process.exit(0)
}

if (!cycles('wall_a')) {
  duplicateNodesToLevel(['wall_a'], 'level_a')
  process.exit(0)
}

const before = Object.keys(useScene.getState().nodes).sort().join('\n')
try {
  const result = duplicateNodesToLevel(['wall_a'], 'level_a')
  const after = Object.keys(useScene.getState().nodes).sort().join('\n')
  if (result === null && before !== after) process.exit(1)
} catch {
  const after = Object.keys(useScene.getState().nodes).sort().join('\n')
  if (before !== after) process.exit(1)
}
process.exit(0)
