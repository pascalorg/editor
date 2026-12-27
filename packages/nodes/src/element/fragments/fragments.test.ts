import { expect, test } from 'bun:test'
import {
  type AnyNode,
  elementBaseKind,
  FREE_ELEMENT_CLASSES,
  HELD_ELEMENT_CLASSES,
  isElementNode,
  isNativeSlab,
  nodeRegistry,
  registerNode,
  SceneDocument,
  SlabNode,
} from '@pascal-app/core'
import { validateGeometryResult } from '@pascal-app/core/geometry'
import { createBuiltinGeometryBuilder } from '../../geometry'
import { ELEMENT_FRAGMENTS } from './index'

test.each(Object.keys(ELEMENT_FRAGMENTS) as (keyof typeof ELEMENT_FRAGMENTS)[])(
  'the %s fragment reloads unchanged and every element builds its geometry',
  (id) => {
    const snapshot = ELEMENT_FRAGMENTS[id].build().doc.snapshot()
    const reloaded = new SceneDocument()
    reloaded.load(JSON.parse(JSON.stringify(snapshot)))
    expect(reloaded.snapshot().nodes).toEqual(snapshot.nodes)

    const nodes = snapshot.nodes as Record<string, AnyNode>
    const build = createBuiltinGeometryBuilder(nodes)
    const elements = Object.values(nodes).filter((node) => isElementNode(node))
    expect(elements.length).toBeGreaterThan(10)
    for (const node of elements) {
      if ('bimClass' in node) expect(HELD_ELEMENT_CLASSES).toContain(node.bimClass as never)
      else if (elementBaseKind(node.type)) {
        expect(HELD_ELEMENT_CLASSES).toContain(node.type as never)
        expect(node).not.toHaveProperty('polygon')
      } else expect(FREE_ELEMENT_CLASSES).toContain(node.type)
    }
    for (const node of elements) {
      const result = build(node)
      if (result) expect(() => validateGeometryResult(result)).not.toThrow()
    }
  },
)

import { slabRenderDefinition } from '../../slab/definition.render'
import { elementRenderDefinition } from '../definition.render'

test('the rack floor inherits one general product and its move leaves its sibling and opening intact', () => {
  const restore = nodeRegistry._snapshot()
  try {
    registerNode(elementRenderDefinition)
    registerNode(slabRenderDefinition)
    const { doc, host, sibling, opening } = ELEMENT_FRAGMENTS['rack-hall'].build()
    expect(host.type).toBe('slab')
    expect(host).not.toHaveProperty('polygon')
    expect(host).not.toHaveProperty('shapeSource')
    expect(isNativeSlab(host)).toBe(false)
    expect(nodeRegistry.forNode(host)?.kind).toBe('element')
    expect(nodeRegistry.forNode(SlabNode.parse({ polygon: [] }))?.kind).toBe('slab')
    const original = doc.snapshot()
    doc.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(host.id, { position: [2, 0, 4] }),
    )
    expect(doc.get(host.id)).toMatchObject({
      type: 'slab',
      typeId: host.typeId,
      position: [2, 0, 4],
    })
    expect(doc.get(sibling.id)).toEqual(original.nodes[sibling.id])
    expect(doc.get(opening.id)).toEqual(original.nodes[opening.id])
    expect(Object.keys(doc.view().nodes)).toHaveLength(Object.keys(original.nodes).length)
    doc.history.undo()
    expect(doc.snapshot().nodes).toEqual(original.nodes)
    doc.history.redo()
    expect(doc.get(host.id)).toMatchObject({ position: [2, 0, 4] })
  } finally {
    restore()
  }
})
