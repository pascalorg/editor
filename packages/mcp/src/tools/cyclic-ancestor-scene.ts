import { BuildingNode, LevelNode, SiteNode, WallNode } from '@pascal-app/core/schema'

/**
 * Two sites parent each other. A building, level, and wall hang under one site.
 * The wall's parent is a level, so duplicate treats the wall as a copy root and
 * then walks this ancestor chain.
 */
export function cyclicAncestorScene() {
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
  return {
    nodes: {
      site_a: siteA,
      site_b: siteB,
      building_a: building,
      level_a: level,
      wall_a: wall,
    },
    rootNodeIds: ['site_a'],
  }
}

export const STORED_CYCLE_ID = 'cyclic-stored'
