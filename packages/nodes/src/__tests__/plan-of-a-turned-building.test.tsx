import { expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  ElevatorNode,
  HedgeNode,
  LawnNode,
  LevelNode,
  RockNode,
  SiteNode,
  StructuralGridNode,
  TreeNode,
  useScene,
  worldPose,
} from '@pascal-app/core'
import { FloorplanNodePreview } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Vector3 } from 'three'
import { FloorplanPlacementPreviewLayer } from '../../../editor/src/components/editor-2d/renderers/floorplan-placement-preview-layer'
import { planHandleFrames } from '../../../editor/src/lib/floorplan/plan-handle-drag'
import usePlacementPreview from '../../../editor/src/store/use-placement-preview'
import { renderCurrentMarkup } from '../../../editor/src/test-utils/render-current-markup'
import { installMountedScene } from './harness'

// The plan is drawn in the coordinates of the storey, wherever its building stands and however it
// is turned: what is not on the storey is shown and taken where it is all the same.

installMountedScene()

const TURN = 0.7
const AT: [number, number, number] = [10, 0, -5]
const site = SiteNode.parse({ id: 'site_a', children: [] })
const building = BuildingNode.parse({
  id: 'building_a',
  parentId: site.id,
  position: AT,
  rotation: [0, TURN, 0],
})
const level = LevelNode.parse({ id: 'level_a', parentId: building.id })
const outline = [
  [1, 1],
  [4, 1],
  [4, 3],
]
const NODES: Record<string, AnyNode> = {
  elevator: ElevatorNode.parse({ parentId: building.id, position: [3, 0, 2] }),
  'structural-grid': StructuralGridNode.parse({ parentId: building.id }),
  lawn: LawnNode.parse({ parentId: site.id, outline }),
  hedge: HedgeNode.parse({ parentId: site.id, path: outline }),
  tree: TreeNode.parse({ parentId: site.id, position: [3, 0, 2] }),
  rock: RockNode.parse({ parentId: site.id, polygon: outline }),
}
const seed = (node: AnyNode) => {
  useScene.setState({
    nodes: Object.fromEntries([site, building, level, node].map((each) => [each.id, each])),
    rootNodeIds: [site.id],
  } as never)
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id })
}
/** The plan's point of one of the site. */
const inPlan = ([x, , z]: readonly number[]) => {
  const at = new Vector3(x! - AT[0], 0, z! - AT[2]).applyAxisAngle(new Vector3(0, 1, 0), -TURN)
  return [at.x, at.z]
}

test.each(Object.keys(NODES))('the handles of a %s are on it', (kind) => {
  const node = NODES[kind]!
  seed(node)
  const { elements } = planHandleFrames(node, level.id).node
  const [x, z] = inPlan(worldPose(node.id, useScene.getState().nodes)!.position)
  expect([elements[12]!, elements[14]!]).toEqual([expect.closeTo(x!, 6), expect.closeTo(z!, 6)])
})

test.each(['lawn', 'hedge', 'tree', 'rock'])(
  'a %s to be put down is drawn where it goes',
  (kind) => {
    const node = NODES[kind]!
    seed(node)
    const markup = renderCurrentMarkup(<FloorplanNodePreview node={node} parentNode={site} />)
    const [x, z] = inPlan([0, 0, 0])
    const [, tx, tz, turn] = markup
      .match(/translate\((-?[\d.]+)[ ,]+(-?[\d.]+)\)\s*rotate\((-?[\d.]+)\)/)!
      .map(Number)
    expect([tx!, tz!, turn!]).toEqual([
      expect.closeTo(x!, 3),
      expect.closeTo(z!, 3),
      expect.closeTo((TURN * 180) / Math.PI, 3),
    ])
  },
)

test.each(['tree', 'rock'])(
  'a %s that is refused is drawn at the pointer, on the storey it is shown on',
  (kind) => {
    const node = { ...NODES[kind]!, parentId: level.id } as AnyNode
    seed(node)
    const at = [kind, renderCurrentMarkup(<FloorplanNodePreview node={node} parentNode={level} />)]
    expect(at).toEqual([kind, expect.not.stringMatching(/rotate\(40\.1/)])
  },
)

test('and so are the lengths read off it', () => {
  seed(NODES.lawn!)
  const length = {
    id: 'side',
    start: [1, 0, 1],
    end: [4, 0, 1],
    value: 3,
    offsetNormal: [0, 1],
    offsetDistance: 0.3,
  }
  usePlacementPreview.getState().set(NODES.lawn!, null, [length as never])
  const markup = renderCurrentMarkup(<FloorplanPlacementPreviewLayer />)
  usePlacementPreview.getState().clear()
  const [x, z] = inPlan([0, 0, 0])
  const drawn = [
    ...markup.matchAll(/translate\((-?[\d.]+)[ ,]+(-?[\d.]+)\)\s*rotate\((-?[\d.]+)\)/g),
  ]
    .map((found) => found.slice(1).map(Number))
    .filter(([tx, tz]) => Math.abs(tx! - x!) < 1e-3 && Math.abs(tz! - z!) < 1e-3)
  expect(drawn).toHaveLength(2)
})
