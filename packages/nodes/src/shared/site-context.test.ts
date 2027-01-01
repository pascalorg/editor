import { afterEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createTerrainField,
  FLAT_GROUND_Y,
  type GeometryContext,
  LevelNode,
  RockNode,
  resolveSiteGround,
  SiteNode,
  SlabNode,
  TreeNode,
  useLiveTerrain,
  useScene,
} from '@pascal-app/core'
import type { Mesh } from 'three'
import { buildRockGeometry } from '../rock/geometry'
import { siteContextNodes } from './site-context'

const site = SiteNode.parse({ id: 'site_frame_context' })
const building = BuildingNode.parse({ id: 'building_frame_context', parentId: site.id })
const level = LevelNode.parse({ id: 'level_frame_context', parentId: building.id, level: 0 })
const slab = SlabNode.parse({
  id: 'slab_frame_context',
  parentId: level.id,
  polygon: [
    [-4, -4],
    [4, -4],
    [4, 4],
    [-4, 4],
  ],
  elevation: 0.4,
})
const trees = ['a', 'b', 'c'].map((name, index) =>
  TreeNode.parse({ id: `tree_frame_${name}`, parentId: site.id, position: [index, 0, 0] }),
)

function sceneRecord(extra: AnyNode[] = []): Record<AnyNodeId, AnyNode> {
  const all: AnyNode[] = [site, building, level, slab, ...trees, ...extra]
  return Object.fromEntries(
    all.map((node) => [
      node.id,
      'children' in node
        ? { ...node, children: all.filter((c) => c.parentId === node.id).map((c) => c.id) }
        : node,
    ]),
  ) as Record<AnyNodeId, AnyNode>
}

/** What GeometrySystem hands a builder: a resolver and the parent, never `sceneNodes`. */
function viewportContext(
  node: AnyNode,
  nodes: Record<AnyNodeId, AnyNode>,
  extra: Partial<GeometryContext> = {},
): Partial<GeometryContext> {
  return {
    resolve: ((id: AnyNodeId) => nodes[id]) as GeometryContext['resolve'],
    parent: node.parentId ? nodes[node.parentId as AnyNodeId] : null,
    children: [],
    siblings: [],
    ...extra,
  }
}

describe('the Site record a garden node is built from', () => {
  const before = useScene.getState()
  afterEach(() => useScene.setState(before, true))

  test('every node of a Site built in one frame shares the frame record and one ground read', () => {
    useScene.getState().setScene(sceneRecord(), [site.id])
    const frame = useScene.getState().nodes as Record<AnyNodeId, AnyNode>
    const records = trees.map((tree) => {
      const node = frame[tree.id]!
      return siteContextNodes(node, viewportContext(node, frame, { frameNodes: frame }))
    })
    expect(records.every((record) => record === frame)).toBe(true)
    const grounds = records.map((record) => resolveSiteGround(site.id, record))
    expect(new Set(grounds).size).toBe(1)
    expect(grounds[0]!.heightAt(0, 0)).toBe(0.4)
  })

  test('without the frame record each node still gets its own walk of the Site, as before', () => {
    const nodes = sceneRecord()
    const tree = nodes[trees[0]!.id]!
    const walked = siteContextNodes(tree, viewportContext(tree, nodes))
    expect(walked).not.toBe(nodes)
    expect(Object.keys(walked).sort()).toEqual(Object.keys(nodes).sort())
    expect(resolveSiteGround(site.id, walked).heightAt(0, 0)).toBe(0.4)
  })

  test('a node or Site that is not the frame’s own is walked, so a gesture is never lost', () => {
    const nodes = sceneRecord()
    const tree = nodes[trees[0]!.id]!
    // The node as dragged: an effective copy the record does not hold, which the viewport's
    // resolver answers with in place of the committed node.
    const dragged = { ...tree, position: [9, 0, 9] } as AnyNode
    const forDragged = siteContextNodes(dragged, {
      ...viewportContext(dragged, nodes, { frameNodes: nodes }),
      resolve: ((id: AnyNodeId) =>
        id === dragged.id ? dragged : nodes[id]) as GeometryContext['resolve'],
    })
    expect(forDragged).not.toBe(nodes)
    expect(forDragged[tree.id]).toBe(dragged)

    // A caller that substitutes the parent gets that parent's subtree, not the record.
    const movedSite = { ...nodes[site.id]!, name: 'moved' } as AnyNode
    const forMovedSite = siteContextNodes(
      tree,
      viewportContext(tree, nodes, { frameNodes: nodes, parent: movedSite }),
    )
    expect(forMovedSite).not.toBe(nodes)
    expect(forMovedSite[site.id]).toBe(movedSite)

    // A node whose parent is not a Site keeps its one-node record.
    const onLevel = { ...tree, parentId: level.id } as AnyNode
    const forLevel = siteContextNodes(onLevel, {
      ...viewportContext(onLevel, nodes, { frameNodes: nodes }),
      parent: nodes[level.id],
    })
    expect(Object.keys(forLevel)).toEqual([tree.id])
  })

  test('a frame record its owner may still edit in place is walked, and its ground read afresh', () => {
    const upper = LevelNode.parse({ id: 'level_frame_upper', parentId: building.id, level: 1 })
    const deck = SlabNode.parse({
      id: 'slab_frame_deck',
      parentId: upper.id,
      polygon: slab.polygon,
      elevation: 1.6,
    })
    const draft = structuredClone(sceneRecord([upper, deck]))
    const tree = draft[trees[0]!.id]!
    const built = () => siteContextNodes(tree, viewportContext(tree, draft, { frameNodes: draft }))
    expect(built()).not.toBe(draft)
    expect(resolveSiteGround(site.id, built()).heightAt(2, 2)).toBe(0.4)

    // Same record, same building object: only the read itself can notice.
    ;(draft[building.id] as BuildingNode).groundLevelId = upper.id
    expect(resolveSiteGround(site.id, built()).heightAt(2, 2)).toBe(4.1)
    expect(resolveSiteGround(site.id, draft).heightAt(2, 2)).toBe(4.1)
  })

  test('a captured build keeps reading its snapshot, whatever frame record rides along', () => {
    const nodes = sceneRecord()
    const other = sceneRecord()
    const tree = nodes[trees[0]!.id]!
    const captured = siteContextNodes(
      tree,
      viewportContext(tree, nodes, { sceneNodes: nodes, frameNodes: other }),
    )
    expect(captured).not.toBe(other)
    expect(captured[slab.id]).toBe(nodes[slab.id])
  })

  test('the viewport names one committed record twice: it is still shared, not copied', () => {
    useScene.getState().setScene(sceneRecord(), [site.id])
    const frame = useScene.getState().nodes as Record<AnyNodeId, AnyNode>
    const tree = frame[trees[0]!.id]!
    const ctx = viewportContext(tree, frame, { sceneNodes: frame, frameNodes: frame })
    expect(siteContextNodes(tree, ctx)).toBe(frame)
  })

  test('a rock follows the live stroke in the viewport and the saved ground in a captured build', () => {
    const rock = RockNode.parse({
      id: 'rock_frame_context',
      parentId: site.id,
      polygon: [
        [6, 6],
        [10, 6],
        [10, 10],
        [6, 10],
      ],
      height: 2.4,
    })
    const nodes = { [site.id]: site, [rock.id]: rock } as Record<AnyNodeId, AnyNode>
    const field = createTerrainField({ cols: 65, rows: 65, spacing: 0.5 })
    field.heights.fill(Math.round(5 / field.step))
    useLiveTerrain.getState().begin(site.id, field)
    const foot = (extra: Partial<GeometryContext>) => {
      const built = buildRockGeometry(rock, viewportContext(rock, nodes, extra), undefined, false)
      const { geometry } = built.getObjectByName('rock-body-near') as Mesh
      geometry.computeBoundingBox()
      return geometry.boundingBox!.min.y
    }
    try {
      // The Site has no saved field, so its saved ground is the flat one.
      const rise = 5 - FLAT_GROUND_Y
      const saved = foot({ sceneNodes: nodes })
      expect(foot({ sceneNodes: nodes, frameNodes: nodes }) - saved).toBeCloseTo(rise, 2)
      expect(foot({}) - saved).toBeCloseTo(rise, 2)
    } finally {
      useLiveTerrain.getState().endAll()
    }
  })
})
