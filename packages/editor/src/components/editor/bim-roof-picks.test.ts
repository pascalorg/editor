import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import { groupAtHit, useBimFocus } from './bim-systems'

const scene = useScene.getState()
const focus = useBimFocus.getState()
afterEach(() => {
  useScene.setState(scene)
  useBimFocus.setState(focus)
})
const tileId = 'item_tiles' as AnyNodeId
function seed(sameLevel = true, visible = true) {
  const site = SiteNode.parse({
    id: 'site_example',
    metadata: { inspection: { key: 'test', source: 'fixture' } },
  })
  const top = LevelNode.parse({ id: 'level_top', children: sameLevel ? ['roof_assembly'] : [] })
  const low = LevelNode.parse({ id: 'level_low', children: sameLevel ? [] : ['roof_assembly'] })
  const roof = RoofNode.parse({
    id: 'roof_assembly',
    metadata: { bim: { category: 'roof-assembly' } },
    parentId: sameLevel ? top.id : low.id,
    children: ['rseg_fitted'],
  })
  const plane = RoofSegmentNode.parse({
    id: 'rseg_fitted',
    roofType: 'shed',
    parentId: roof.id,
    visible,
    fittedSurface: {
      width: 4,
      depth: 4,
      positions: [-2, 0, -2, 2, 0, -2, -2, 0, 2],
      indices: [0, 1, 2],
    },
  })
  const tile = {
    id: tileId,
    type: 'item',
    asset: { category: 'roof' },
    parentId: top.id,
    visible: true,
    metadata: { bim: { category: 'roof-tile' } },
  } as unknown as AnyNode
  const nodes = Object.fromEntries(
    [site, top, low, roof, plane, tile].map((n) => [n.id, n as AnyNode]),
  )
  useScene.setState({ nodes, rootNodeIds: [site.id] })
  useBimFocus.setState({ key: null, pick: 'system' })
  return plane
}
test('a split tile finish reveals the fitted roof system before drilling into a plane', () => {
  const plane = seed()
  const deck = groupAtHit(tileId)
  expect(deck?.ids).toEqual([plane.id])
  useBimFocus.setState({ key: deck!.key })
  expect(groupAtHit(plane.id)).toBeUndefined()
  useBimFocus.setState({ key: null, pick: 'component' })
  expect(groupAtHit(tileId)).toBeUndefined()
})
test('do not redirect to a hidden or unrelated deck, or when already inspecting tiles', () => {
  seed(false)
  expect(groupAtHit(tileId)?.ids).toEqual([tileId])
  seed(true, false)
  const tiles = groupAtHit(tileId)
  expect(tiles?.ids).toEqual([tileId])
  seed()
  useBimFocus.setState({ key: tiles!.key })
  expect(groupAtHit(tileId)).toBeUndefined()
})
