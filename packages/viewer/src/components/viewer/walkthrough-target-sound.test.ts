import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  type InteractiveState,
  nodeRegistry,
  registerNode,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { playTargetSound } from './live-walkthrough-controller'

const sounds: string[] = []
const onSound = (sound: string) => sounds.push(sound)

/** A kind whose mechanism opens like a door; `settles` when its kind reports its parts landing. */
function openable(settles: boolean): AnyNode {
  const kind = `test:openable-${crypto.randomUUID()}`
  registerNode({
    kind,
    schemaVersion: 1,
    category: 'structure',
    defaults: () => ({}),
    capabilities: {
      mechanism: {
        verb: 'open',
        icon: 'door',
        ...(settles ? { settles: true } : {}),
        has: () => true,
        isOn: (node: AnyNode, state: InteractiveState) =>
          Boolean(state.mechanisms[node.id as AnyNodeId]),
        set: (node: AnyNode, on: boolean) =>
          useInteractive.getState().setMechanism(node.id as AnyNodeId, on),
      },
    },
  } as never)
  const node = { object: 'node', id: `${kind}_1`, type: kind, name: 'Gate' } as unknown as AnyNode
  useScene.setState({ nodes: { [node.id]: node } } as never)
  // Open, so E closes it.
  useInteractive.getState().setMechanism(node.id as AnyNodeId, true)
  emitter.on('interaction:sound', onSound)
  return node
}

afterEach(() => {
  emitter.off('interaction:sound', onSound)
  sounds.length = 0
  for (const id of Object.keys(useInteractive.getState().mechanisms))
    useInteractive.getState().removeMechanism(id as AnyNodeId)
  useScene.setState({ nodes: {} } as never)
  nodeRegistry._reset()
})

test('closing a mechanism that reports when it lands swings, then latches when it settles', async () => {
  const gate = openable(true)
  playTargetSound({ id: gate.id as AnyNodeId, type: 'mechanism' } as never)
  expect(sounds).toEqual(['door-swing'])

  emitter.emit('mechanism:settled', { nodeId: 'other_1' as AnyNodeId })
  await Promise.resolve()
  expect(sounds).toEqual(['door-swing'])

  emitter.emit('mechanism:settled', { nodeId: gate.id as AnyNodeId })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(sounds).toEqual(['door-swing', 'door-close'])
})

test('a mechanism that does not report its landing still closes with one sound at once', () => {
  const other = openable(false)
  playTargetSound({ id: other.id as AnyNodeId, type: 'mechanism' } as never)
  expect(sounds).toEqual(['door-close'])
})
