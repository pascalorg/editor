import { expect, test } from 'bun:test'
import {
  type AnyNode,
  FREE_ELEMENT_CLASSES,
  HELD_ELEMENT_CLASSES,
  isElementNode,
  SceneDocument,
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
      else expect(FREE_ELEMENT_CLASSES).toContain(node.type)
    }
    for (const node of elements) {
      const result = build(node)
      if (result) expect(() => validateGeometryResult(result)).not.toThrow()
    }
  },
)
