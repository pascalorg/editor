import { expect, test } from 'bun:test'
import { resolveLinkedLevelPrototype } from '../lib/level-instance'
import { type AnyNode, BuildingNode, LevelNode } from '../schema'
import { normalizeScene } from './normalize-scene'

const base = LevelNode.parse({ id: 'level_base', parentId: 'building_home', level: 0, height: 3 })
const copy = LevelNode.parse({ id: 'level_copy', parentId: 'building_home', level: 1, height: 3 })
const building = BuildingNode.parse({ id: base.parentId, children: [base.id, copy.id] })

function loadLink(instanceOf: Record<string, unknown>) {
  const snapshot = {
    nodes: {
      [building.id]: building,
      [base.id]: base,
      [copy.id]: { ...copy, instanceOf },
    },
    rootNodeIds: [building.id],
  }
  const { scene } = normalizeScene(snapshot)
  const nodes = scene.nodes as Record<string, AnyNode>
  const level = LevelNode.parse(nodes[copy.id])
  expect(resolveLinkedLevelPrototype(nodes, level)).toMatchObject({
    prototype: { id: base.id },
    rotationDeg: 90,
    mirrorAxis: 'x',
  })
  expect(normalizeScene(scene).scene.nodes[copy.id]).toEqual(nodes[copy.id])
  return nodes[copy.id] as LevelNode
}

test('loads stored linked levels with the former prototype id, without changing the saved snapshot', () => {
  const legacy = Object.freeze({ prototypeLevelId: base.id, rotationDeg: 90, mirrorAxis: 'x' })
  expect(loadLink(legacy).instanceOf).toEqual({
    prototype: { target: base.id },
    rotationDeg: 90,
    mirrorAxis: 'x',
  })
  expect(legacy).not.toHaveProperty('prototype')
})

test('an explicit reference wins over a stale prototype id and retains optional reference fields', () => {
  const prototype = { target: base.id, placementId: 'placement_plan' }
  const link = { prototype, rotationDeg: 90, mirrorAxis: 'x' }
  expect(loadLink(link).instanceOf).toEqual(link)
  expect(loadLink({ ...link, prototypeLevelId: 'level_old' }).instanceOf).toEqual(link)
})
