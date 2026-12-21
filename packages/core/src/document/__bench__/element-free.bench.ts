import { strict as assert } from 'node:assert'
import { BuildingNode, LevelNode, SiteNode, WallNode } from '../../schema'
import type { AnyNode, AnyNodeId } from '../../schema/types'
import { DocumentIndexes } from '../indexes'
import { SceneDocument } from '../scene-document'

const site = SiteNode.parse({})
const destination = SiteNode.parse({})
const building = BuildingNode.parse({ parentId: site.id })
const level = LevelNode.parse({ parentId: building.id })
const walls = Array.from({ length: 2000 }, () =>
  WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] }),
)
const doc = new SceneDocument()
const local = { origin: 'local', history: 'record' } as const
doc.transact(local, (tx) =>
  tx.createNodes([site, destination, building, level, ...walls].map((node) => ({ node }))),
)
const before = doc.diagnostics.elementValidationPasses
doc.transact(local, (tx) => {
  for (const wall of walls) tx.updateNode(wall.id, { height: 4 })
})
doc.transact(local, (tx) => tx.reparentNode(building.id, destination.id))
assert.equal(
  doc.diagnostics.elementValidationPasses - before,
  0,
  '2,000-wall edits and subtree moves must do no element validation',
)
const indexes = new DocumentIndexes(new Map<AnyNodeId, AnyNode>())
for (const wall of walls) indexes.node(wall, { ...wall, height: 4 })
assert.equal(indexes.elementReferenceWrites, 0, 'wall writes must do no element reference indexing')
