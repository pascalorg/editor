import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  ColumnNode,
  LevelNode,
  nodeRegistry,
  registerNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { renderPlugin } from '../render'
import { mountCompiler } from './compiled-scene'

afterEach(() => useLiveNodeOverrides.getState().clearAll())

// A preview may give a node another construction. The page and the workers then build that one.
test('a column previewed as a box is a box, whoever builds it', async () => {
  const restore = nodeRegistry._snapshot()
  let here = 0
  for (const definition of renderPlugin.nodes!) {
    if (definition.kind !== 'column' && definition.kind !== 'element') continue
    const geometry = definition.compiledGeometry!
    registerNode({
      ...definition,
      compiledGeometry: {
        ...geometry,
        build: (input: Parameters<typeof geometry.build>[0]) => {
          here++
          // Long enough to be sent to a worker once one is there.
          Bun.sleepSync(3)
          return geometry.build(input)
        },
      },
    } as never)
  }
  const level = LevelNode.parse({ id: 'level_a', level: 0, children: ['column_a'] })
  const column = ColumnNode.parse({ id: 'column_a', parentId: level.id, height: 4 })
  useScene.getState().setScene(
    {
      [level.id]: level,
      [column.id]: column,
    } as never,
    [level.id] as never,
  )
  const cancel = globalThis.cancelAnimationFrame
  globalThis.cancelAnimationFrame ??= () => {}
  const view = await mountCompiler(<></>)
  try {
    const { identity } = view.engine.compiler
    const height = () => {
      let top = 0
      for (const key of identity.nodes.get(column.id) ?? [])
        top = Math.max(top, identity.slots.get(key)!.primitive.part.bounds[4])
      return top
    }
    await view.settle()
    expect(height()).toBeCloseTo(4)
    let away = 0
    for (let turn = 0; turn < 40 && away < 2; turn++) {
      const before = here
      useLiveNodeOverrides.getState().set(column.id as AnyNodeId, {
        shapeSource: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
        params: { width: 1, height: 1, depth: 1 },
        rotation: [0, 0, 0],
      })
      await view.settle()
      expect(height()).toBeCloseTo(1)
      if (turn && here === before) away++
      useLiveNodeOverrides.getState().clear(column.id as AnyNodeId)
      await view.settle()
      expect(height()).toBeCloseTo(4)
      await Bun.sleep(20)
    }
    expect(away).toBe(2)
  } finally {
    await view.renderer.unmount()
    restore()
    if (!cancel) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
  }
}, 20_000)
