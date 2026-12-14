import { afterEach, expect, test } from 'bun:test'
import type { AnyNode, AnyNodeId } from '../schema/types'
import saved from './__fixtures__/saved-lifted-floor-scene.json'
import useScene from './use-scene'

afterEach(() => {
  useScene.getState().unloadScene()
  useScene.temporal.getState().clear()
})

// A storey saved by the current editor: walls with an explicit height that equals the
// storey-plane follow height on a lifted base plate, and ceilings that stop at the wall
// faces that height gives.
test('a saved scene loads unchanged: load then serialise is the identity', () => {
  const nodes = structuredClone(saved.nodes) as unknown as Record<AnyNodeId, AnyNode>
  useScene.getState().setScene(nodes, saved.rootNodeIds as AnyNodeId[])

  const reloaded = JSON.parse(JSON.stringify(useScene.getState().nodes))
  expect(reloaded).toEqual(saved.nodes)
})
