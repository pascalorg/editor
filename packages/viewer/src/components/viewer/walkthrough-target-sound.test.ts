import { afterEach, expect, jest, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  DoorNode,
  emitter,
  type InteractiveState,
  nodeRegistry,
  registerNode,
  toggleDoorOpenState,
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
  useInteractive.setState({ doors: {}, doorAnimations: {} })
  for (const id of Object.keys(useInteractive.getState().mechanisms))
    useInteractive.getState().removeMechanism(id as AnyNodeId)
  useScene.setState({ nodes: {} } as never)
  nodeRegistry._reset()
})

test('closing a mechanism that reports when it lands swings, then latches when it settles', async () => {
  const gate = openable(true)
  // E: the sound, then the switch, as the walkthrough runs them.
  playTargetSound({ id: gate.id as AnyNodeId, type: 'mechanism' } as never)
  useInteractive.getState().setMechanism(gate.id as AnyNodeId, false)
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

test('a close sent back open before it lands never latches', async () => {
  const gate = openable(true)
  const target = { id: gate.id as AnyNodeId, type: 'mechanism' } as never
  playTargetSound(target)
  useInteractive.getState().setMechanism(gate.id as AnyNodeId, false)
  // E again before the leaves land: they swing open.
  playTargetSound(target)
  useInteractive.getState().setMechanism(gate.id as AnyNodeId, true)
  expect(sounds).toEqual(['door-swing', 'door-open'])

  emitter.emit('mechanism:settled', { nodeId: gate.id as AnyNodeId })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(sounds).toEqual(['door-swing', 'door-open'])
})

test('close, open, close before landing: one latch, when the last close lands', async () => {
  const gate = openable(true)
  const target = { id: gate.id as AnyNodeId, type: 'mechanism' } as never
  const press = (on: boolean) => {
    playTargetSound(target)
    useInteractive.getState().setMechanism(gate.id as AnyNodeId, on)
  }
  press(false)
  press(true)
  press(false)
  expect(sounds).toEqual(['door-swing', 'door-open', 'door-swing'])

  emitter.emit('mechanism:settled', { nodeId: gate.id as AnyNodeId })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(sounds).toEqual(['door-swing', 'door-open', 'door-swing', 'door-close'])
})

function walkthroughDoor(doorType: 'hinged' | 'sliding' = 'hinged') {
  const door = DoorNode.parse({ doorType })
  const id = door.id
  const field = doorType === 'sliding' ? 'operationState' : 'swingAngle'
  useScene.setState({ nodes: { [id]: door } })
  emitter.on('interaction:sound', onSound)
  const pose = (value: number) => useInteractive.getState().setDoorOpenState(id, { [field]: value })
  function press(value: number) {
    pose(value)
    // Walkthrough chooses the sound before it starts the transient motion.
    playTargetSound({ id, type: 'door' })
    toggleDoorOpenState(id, { persist: false })
    return useInteractive.getState().doorAnimations[id]?.to
  }
  async function land() {
    const state = useInteractive.getState()
    const motion = state.doorAnimations[id]
    if (!motion) throw new Error('Expected a door in motion')
    state.cancelDoorAnimation(id)
    pose(motion.to)
    emitter.emit('door:animation-completed', { doorId: id, field })
    await Promise.resolve()
  }
  return { id, press, land, pose }
}

for (const [kind, open] of [
  ['hinged', Math.PI / 2],
  ['sliding', 1],
] as const) {
  test(`a ${kind} door reopening just below halfway never latches`, async () => {
    const door = walkthroughDoor(kind)
    expect(door.press(open)).toBe(0)
    expect(door.press(open / 2 - 0.001)).toBe(open)
    await door.land()
    expect(sounds).toEqual(['door-swing', 'door-open'])
  })

  test(`a ${kind} door toggled shut at halfway latches only its last close`, async () => {
    const door = walkthroughDoor(kind)
    door.press(open)
    door.press(open / 4)
    expect(door.press(open / 2)).toBe(0)
    expect(sounds).toEqual(['door-swing', 'door-open', 'door-swing'])
    await door.land()
    expect(sounds).toEqual(['door-swing', 'door-open', 'door-swing', 'door-close'])
  })
}

test('reopening a door without a second sound request also cancels the latch', async () => {
  const door = walkthroughDoor()
  door.press(Math.PI / 2)
  door.pose(Math.PI / 8)
  toggleDoorOpenState(door.id, { persist: false })
  await door.land()
  expect(sounds).toEqual(['door-swing'])
})

test('a deleted door cannot latch on a late completion', async () => {
  const door = walkthroughDoor()
  door.press(Math.PI / 2)
  useScene.setState({ nodes: {} })
  await door.land()
  expect(sounds).toEqual(['door-swing'])
})

test('a stalled door cannot latch on the sound timeout', async () => {
  jest.useFakeTimers()
  try {
    const door = walkthroughDoor()
    door.press(Math.PI / 2)
    jest.advanceTimersByTime(3000)
    await Promise.resolve()
    expect(sounds).toEqual(['door-swing'])
  } finally {
    jest.useRealTimers()
  }
})
