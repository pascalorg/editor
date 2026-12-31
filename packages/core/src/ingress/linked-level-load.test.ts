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
  expect(LevelNode.parse({ ...copy, instanceOf }).instanceOf).toEqual(level.instanceOf)
  expect(resolveLinkedLevelPrototype(nodes, level)).toMatchObject({
    prototype: { id: base.id },
    rotationDeg: 90,
    mirrorAxis: 'x',
  })
  expect(normalizeScene(scene).scene.nodes[copy.id]).toEqual(nodes[copy.id])
  return nodes[copy.id] as LevelNode
}

const link = { prototypeLevelId: base.id, rotationDeg: 90, mirrorAxis: 'x' }

test('a stored id still loads and a public reference takes precedence over a stale id', () => {
  const reference = Object.freeze({
    prototype: { target: base.id, placementId: 'placement_plan' },
    rotationDeg: 90,
    mirrorAxis: 'x',
  })
  expect(loadLink(link).instanceOf).toEqual(link)
  expect(loadLink(reference).instanceOf).toEqual(link)
  expect(loadLink({ ...reference, prototypeLevelId: 'level_old' }).instanceOf).toEqual(link)
  expect(reference).not.toHaveProperty('prototypeLevelId')
})
