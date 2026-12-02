import { describe, expect, test } from 'bun:test'
import { AnyNode, type RobotNode } from '@pascal-app/core'
import { builtinPlugin } from '@pascal-app/nodes'

const definition = builtinPlugin.nodes!.find((candidate) => candidate.kind === 'robot')!

describe('moving a robot', () => {
  test('the generic move keeps its stored height, whatever surface the pointer crosses', () => {
    const drone = AnyNode.parse({
      type: 'robot',
      parentId: 'level_a',
      position: [1, 2.5, 1],
    }) as unknown as RobotNode
    const resolve = definition.capabilities.movable!.resolvePosition!
    // The mover proposes the plan position with a tabletop's lift in its Y.
    expect(resolve({ node: drone, position: [4, 3.4, -2], nodes: { [drone.id]: drone } })).toEqual([
      4, 2.5, -2,
    ])
  })
})
