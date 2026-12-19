import { describe, expect, test } from 'bun:test'
import { BuildingNode, LevelNode, SiteNode } from '../schema'
import { roundedSiteBrief, siteBrief } from './site-placement'

function makeScene(siteOverrides: Record<string, unknown> = {}) {
  const site = SiteNode.parse({
    id: 'site_1',
    children: ['building_1'],
    polygon: {
      type: 'polygon',
      points: [
        [0, 0],
        [20, 0],
        [20, 30],
        [0, 30],
      ],
    },
    setbacks: { front: 6, side: 2, rear: 6 },
    ...siteOverrides,
  })
  const building = BuildingNode.parse({
    id: 'building_1',
    parentId: site.id,
    children: ['level_1'],
  })
  const level = LevelNode.parse({
    id: 'level_1',
    parentId: building.id,
    level: 0,
    name: 'Ground',
  })
  return { [site.id]: site, [building.id]: building, [level.id]: level }
}

describe('siteBrief frontEdgeGuessed', () => {
  test('is true when neither frontEdge nor streetEdges is recorded on the site', () => {
    const nodes = makeScene()
    const brief = siteBrief(nodes, { buildingId: 'building_1' })
    expect(brief).not.toBeNull()
    expect(brief?.street).toBeNull()
    expect(brief?.buildable.frontEdge).toBe(0)
    expect(brief?.buildable.frontEdgeGuessed).toBe(true)
    expect(roundedSiteBrief(brief!).buildable.frontEdgeGuessed).toBe(true)
  })

  test('is false when frontEdge is explicitly recorded on the site', () => {
    const nodes = makeScene({ frontEdge: 2 })
    const brief = siteBrief(nodes, { buildingId: 'building_1' })
    expect(brief).not.toBeNull()
    expect(brief?.street?.edge).toBe(2)
    expect(brief?.buildable.frontEdge).toBe(2)
    expect(brief?.buildable.frontEdgeGuessed).toBe(false)
    expect(roundedSiteBrief(brief!).buildable.frontEdgeGuessed).toBe(false)
  })

  test('is false when streetEdges records a valid street edge without frontEdge', () => {
    const nodes = makeScene({ streetEdges: [1] })
    const brief = siteBrief(nodes, { buildingId: 'building_1' })
    expect(brief).not.toBeNull()
    expect(brief?.street?.edge).toBe(1)
    expect(brief?.buildable.frontEdge).toBe(1)
    expect(brief?.buildable.frontEdgeGuessed).toBe(false)
  })

  test('is true when recorded frontEdge and streetEdges are out of range for the polygon', () => {
    const nodes = makeScene({ frontEdge: 99, streetEdges: [99] })
    const brief = siteBrief(nodes, { buildingId: 'building_1' })
    expect(brief).not.toBeNull()
    expect(brief?.street).toBeNull()
    expect(brief?.buildable.frontEdgeGuessed).toBe(true)
  })

  test('is reported even when setbacks leave no buildable envelope', () => {
    const guessed = siteBrief(makeScene({ setbacks: { front: 20, side: 20, rear: 20 } }), {
      buildingId: 'building_1',
    })
    expect(guessed?.buildable.state).toBe('none')
    expect(guessed?.buildable.frontEdge).toBeNull()
    expect(guessed?.buildable.frontEdgeGuessed).toBe(true)

    const recorded = siteBrief(
      makeScene({ frontEdge: 0, setbacks: { front: 20, side: 20, rear: 20 } }),
      { buildingId: 'building_1' },
    )
    expect(recorded?.buildable.state).toBe('none')
    expect(recorded?.buildable.frontEdge).toBeNull()
    expect(recorded?.buildable.frontEdgeGuessed).toBe(false)
  })
})
