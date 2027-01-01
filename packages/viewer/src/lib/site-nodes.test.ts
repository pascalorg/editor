import { expect, test } from 'bun:test'
import { type AnyNode, BuildingNode, LevelNode, SiteNode, useScene } from '@pascal-app/core'
import { nodesOfSite, shownLevelOfSite } from './site-nodes'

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
})

test('a building moved to another Site in a plain record is read there at once', () => {
  const nodes: Record<string, AnyNode> = record(...house('a', 'site_a'), ...house('b', 'site_b'))
  nodes.site_a = { ...nodes.site_a, children: [] } as AnyNode
  expect(Object.keys(nodesOfSite(nodes, 'site_a'))).toContain('building_a')
  nodes.building_a = { ...nodes.building_a, parentId: 'site_b' } as AnyNode
  expect(Object.keys(nodesOfSite(nodes, 'site_a'))).toEqual(['site_a'])
  expect(Object.keys(nodesOfSite(nodes, 'site_b'))).toContain('level_a')
})

test('the same record comes back for a scene that says when it changes', () => {
  const previous = useScene.document.retainedView()
  const nodes = record(...house('a', 'site_a'), ...house('b', 'site_b'))
  try {
    useScene.document.load({ ...previous, nodes, rootNodeIds: ['site_a', 'site_b'] } as never)
    const current = useScene.document.retainedView().nodes
    expect(nodesOfSite(current, 'site_b')).toBe(nodesOfSite(current, 'site_b'))
  } finally {
    useScene.document.load(previous)
  }
})

test('the one Site of a scene holds the whole of it', () => {
  const nodes = record(...house('a', 'site_a'), BuildingNode.parse({ id: 'building_stray' }))
  expect(nodesOfSite(nodes, 'site_a')).toBe(nodes)
})

test('the level shown in one Site stands for the lowest from its index up in another', () => {
  const level = (name: string, index: number) =>
    LevelNode.parse({ id: `level_${name}`, parentId: `building_${name[0]}`, level: index })
  const nodes = record(...house('a', 'site_a'), ...house('b', 'site_b'), level('a1', -1))
  const own = nodesOfSite(nodes, 'site_b')
  expect(shownLevelOfSite(nodesOfSite(nodes, 'site_a'), nodes, 'level_a1')).toBe('level_a1')
  expect(shownLevelOfSite(own, nodes, 'level_a1')).toBe('level_b')
  const deeper = record(...Object.values(nodes), level('b1', -1), level('b2', -2), level('a2', 2))
  expect(shownLevelOfSite(nodesOfSite(deeper, 'site_b'), deeper, 'level_a1')).toBe('level_b1')
  expect(shownLevelOfSite(nodesOfSite(deeper, 'site_b'), deeper, 'level_a2')).toBeNull()
  expect(shownLevelOfSite(own, nodes, null)).toBeNull()
})
