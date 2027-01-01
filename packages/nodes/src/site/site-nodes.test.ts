import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, SiteNode } from '@pascal-app/core'
import { nodesOfSite } from './site-nodes'

const record = (...nodes: AnyNode[]) => Object.fromEntries(nodes.map((node) => [node.id, node]))
const house = (name: string, parentId: string | null) => [
  SiteNode.parse({ id: `site_${name}`, children: [`building_${name}`] }),
  BuildingNode.parse({ id: `building_${name}`, parentId, children: [`level_${name}`] }),
  LevelNode.parse({ id: `level_${name}`, parentId: parentId && `building_${name}` }),
]

test('a Site holds what hangs under it, by parentId or by children alone, and no other', () => {
  const stray = BuildingNode.parse({ id: 'building_stray' })
  const nodes = record(...house('a', 'site_a'), ...house('b', null), stray)
  expect(Object.keys(nodesOfSite(nodes, 'site_a'))).toEqual(['site_a', 'building_a', 'level_a'])
  expect(Object.keys(nodesOfSite(nodes, 'site_b'))).toEqual(['site_b', 'building_b', 'level_b'])
  expect(nodesOfSite(nodes, 'site_b')).toBe(nodesOfSite(nodes, 'site_b'))
})

test('the one Site of a scene holds the whole of it', () => {
  const nodes = record(...house('a', 'site_a'), BuildingNode.parse({ id: 'building_stray' }))
  expect(nodesOfSite(nodes, 'site_a')).toBe(nodes)
})
