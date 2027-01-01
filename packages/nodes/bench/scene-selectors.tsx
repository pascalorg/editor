// Run from packages/nodes with bun bench/scene-selectors.tsx
import assert from 'node:assert/strict'
import {
  type AnyNode,
  GutterNode,
  gutterRunNodes,
  queryNodes,
  RoofNode,
  RoofSegmentNode,
  useScene,
  useSceneNodeSelector,
  WallNode,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { useLayoutEffect } from 'react'
import { useGutterRun } from '../src/gutter/use-gutter-eave-y'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
globalThis.cancelAnimationFrame ??= () => {}

const roof = RoofNode.parse({})
const host = RoofSegmentNode.parse({ parentId: roof.id, roofType: 'flat' })
const other = RoofSegmentNode.parse({ parentId: roof.id, roofType: 'flat', wallHeight: 4 })
const gutter = GutterNode.parse({
  parentId: host.id,
  roofSegmentId: host.id,
  position: [0, 0, 2],
  length: 4,
})
const neighbour = GutterNode.parse({
  parentId: other.id,
  roofSegmentId: other.id,
  position: [2, 0, 0],
  length: 4,
  rotation: Math.PI / 2,
})
host.children = [gutter.id]
roof.children = [host.id, other.id]
const walls = Array.from({ length: 1000 }, (_, i) =>
  WallNode.parse({ id: `wall_unrelated_${i}`, start: [i, 0], end: [i, 1] }),
)
const doc = useScene.document
let attempts = 0
let recomputations = 0
let publications = 0
let last: unknown
function usePublication(value: unknown) {
  useLayoutEffect(() => {
    publications++
    last = value
  }, [value])
}
function query(broad: boolean) {
  return (nodes: Record<string, AnyNode>) => {
    attempts++
    const ids = queryNodes(nodes, { type: 'gutter', parentId: other.id }).map((node) => node.id)
    const result = broad ? Object.keys(nodes).length : ids.join(' ')
    recomputations++
    return result
  }
}
const select = query(false)
const all = query(true)
function Query() {
  usePublication(useSceneNodeSelector(select))
  return null
}
function Mixed() {
  usePublication(useSceneNodeSelector(all))
  return null
}

// Count roof lookups in the real sibling walk, calibrated against one fresh walk.
let roofReads = 0
const observedHost = {
  ...host,
  get parentId() {
    roofReads++
    return host.parentId
  },
}
function Run() {
  usePublication(useGutterRun(gutter, observedHost).sharedEaveY)
  return null
}

for (const Consumer of [Query, Run, Mixed]) {
  useScene.setState({
    nodes: Object.fromEntries([roof, host, other, gutter, ...walls].map((node) => [node.id, node])),
    rootNodeIds: [roof.id, ...walls.map((wall) => wall.id)],
  })
  roofReads = 0
  gutterRunNodes(gutter, observedHost, doc.view().nodes)
  const perWalk = roofReads
  assert.ok(perWalk > 0)
  attempts = recomputations = publications = roofReads = 0
  const renderer = await create(<Consumer />)
  try {
    assert.ok((recomputations || roofReads) && publications)
    attempts = recomputations = publications = roofReads = 0
    const before = doc.diagnostics.nodeEnumerations
    for (const wall of walls.slice(0, 32)) {
      await act(async () => {
        doc.transact({ origin: 'local', history: 'ignore' }, (tx) => {
          tx.updateNode(wall.id, { name: 'Unrelated' })
        })
      })
    }
    console.log(Consumer.name, {
      enumerations: doc.diagnostics.nodeEnumerations - before,
      ...(Consumer !== Run && { attempts }),
      recomputations: Consumer === Run ? roofReads / perWalk : recomputations,
      publications,
    })
    const published = publications
    await act(async () => {
      doc.transact({ origin: 'local', history: 'ignore' }, (tx) => tx.createNode(neighbour))
    })
    assert.ok(publications > published, 'Inserting a neighbour must still publish')
    assert.equal(
      last,
      Consumer === Run ? other.wallHeight : Consumer === Query ? neighbour.id : doc.nodeCount,
    )
  } finally {
    await renderer.unmount()
  }
}
