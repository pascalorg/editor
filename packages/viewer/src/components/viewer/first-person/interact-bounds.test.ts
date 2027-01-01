import { afterEach, beforeEach, expect, test } from 'bun:test'
import { type AnyNode, nodeRegistry, useScene } from '@pascal-app/core'
import { Box3, Group, Raycaster, Vector3 } from 'three'
import { register, setNodes } from './__tests__/walk-world.fixture'
import { targetWithinRay } from './interact-targets'

const restore = nodeRegistry._snapshot()
let asked = 0
beforeEach(() => {
  asked = 0
  register('acme:lever', 'furnish', undefined, {
    interactBounds: (node, nodes) => {
      asked++
      const { reach } = node as unknown as { reach?: number }
      if (!reach) return null
      // As a lift goes as high as its storeys do.
      const high = Object.keys(nodes).length
      return new Box3(new Vector3(-reach, 0, -reach), new Vector3(reach, high, reach))
    },
  })
  register('acme:mute', 'furnish', undefined)
})
afterEach(() => {
  restore()
  useScene.setState({ nodes: {}, installedPlugins: [] })
})

const node = (id: string, type: string, reach?: number) =>
  ({ id, type, object: 'node', visible: true, reach }) as never as AnyNode
const look = (x: number, y: number, far = 20) =>
  new Raycaster(new Vector3(x, y, 10), new Vector3(0, 0, -1), 0, far)

test('a kind that no framework file knows says where it can be reached for', () => {
  const lever = node('lever_a', 'acme:lever', 0.5)
  setNodes(lever)
  const object = new Group()
  const within = (x: number, y: number, far?: number) =>
    targetWithinRay(object, lever, look(x, y, far))
  expect([within(0, 0.5), within(0.6, 0.5), within(0, 1.5), within(0, 0.5, 9)]).toEqual([
    true,
    false,
    false,
    false,
  ])
  // It is asked once, and not at each look.
  expect(asked).toBe(1)
  object.position.x = 5
  expect([within(0, 0.5), within(5, 0.5)]).toEqual([false, true])
  expect(asked).toBe(2)
  // And again once the scene is another one.
  setNodes(lever, node('lever_b', 'acme:lever'))
  expect(within(5, 1.5)).toBe(true)
  expect(asked).toBe(3)
})

test('every look is tried at a kind that does not say', () => {
  const object = new Group()
  for (const silent of [node('lever_b', 'acme:lever'), node('mute_a', 'acme:mute')])
    expect(targetWithinRay(object, silent, look(50, 50, 1))).toBe(true)
})
