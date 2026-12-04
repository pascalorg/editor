import { strict as assert } from 'node:assert'
import { resolveElementTransform } from '../../lib/element-transform'
import { BuildingNode, LevelNode, SlabNode, WallNode } from '../../schema'
import { ElementNode } from '../../schema/nodes/element'
import { createSceneEnvironment } from '../../store/scene-environment'
import { createSceneStore } from '../../store/use-scene'
import { SceneDocument } from '../scene-document'

const local = { origin: 'local', history: 'record' } as const
const building = BuildingNode.parse({})
const ground = LevelNode.parse({ parentId: building.id, level: 0, height: 3 })
const level = LevelNode.parse({ parentId: building.id, level: 1 })
const slab = SlabNode.parse({
  parentId: ground.id,
  plateRole: 'base',
  polygon: [
    [0, 0],
    [8, 0],
    [8, 8],
    [0, 8],
  ],
  foundation: { type: 'solid', height: 0.5 },
})
const elements = Array.from({ length: 500 }, () =>
  ElementNode.parse({ parentId: level.id, containedIn: level.id, bimClass: 'column' }),
)
const walls = Array.from({ length: 1500 }, () =>
  WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] }),
)
const doc = new SceneDocument()
doc.transact(local, (tx) =>
  tx.createNodes([building, ground, level, slab, ...elements, ...walls].map((node) => ({ node }))),
)

const environment = createSceneEnvironment('element-work-bench')
const store = createSceneStore(environment)
store.document.load(doc.snapshot())
let validations = 0
const parse = ElementNode.safeParse
ElementNode.safeParse = (...args) => {
  validations++
  return parse(...args)
}
try {
  for (const writer of process.argv.includes('--transforms-only') ? [] : ['document', 'store']) {
    const wall = WallNode.parse({ parentId: level.id, start: [0, 0], end: [4, 0] })
    const before = validations
    if (writer === 'document') {
      doc.transact(local, (tx) => tx.createNode(wall))
      doc.transact(local, (tx) => tx.deleteNode(wall.id))
    } else {
      store.getState().createNode(wall)
      store.getState().deleteNode(wall.id)
    }
    assert.equal(
      validations - before,
      0,
      `${writer}: unrelated wall creation/deletion must validate no elements`,
    )
  }
} finally {
  ElementNode.safeParse = parse
  environment.dispose()
}

// Count authored-elevation reads through the same stable record exposed by a document reader.
const nodes = { ...doc.view().nodes }
let elevationComputations = 0
nodes[level.id] = {
  ...level,
  get baseElevation() {
    elevationComputations++
    return level.baseElevation
  },
}
const reader = {
  get: doc.get.bind(doc),
  query: () => Object.values(nodes),
  view: () => ({ ...doc.view(), nodes }),
}
for (const element of elements) resolveElementTransform(reader, { nodeId: element.id })
assert.equal(elevationComputations, 1, '500 transforms must compute level elevations once')
