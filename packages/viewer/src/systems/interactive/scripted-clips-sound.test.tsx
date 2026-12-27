import { afterEach, expect, test } from 'bun:test'
import {
  type AnyNodeId,
  type Interactive,
  nearestSoundEmitter,
  soundEmitterRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { act, create } from '@react-three/test-renderer'
import { useRef } from 'react'
import { AnimationClip, type Group, NumberKeyframeTrack, Vector3 } from 'three'
import { ScriptedClips, useClipActions } from './scripted-clips'

afterEach(() => {
  soundEmitterRegistry.clear()
  useInteractive.setState({ items: {} })
})

const spin = new AnimationClip('spin', 1, [
  new NumberKeyframeTrack('blades.rotation[y]', [0, 1], [0, 6]),
])
const tick = new AnimationClip('tick', 1, [
  new NumberKeyframeTrack('blades.rotation[z]', [0, 1], [0, 6]),
])

function AuthoredObject({ nodeId, interactive }: { nodeId: AnyNodeId; interactive: Interactive }) {
  const root = useRef<Group>(null)
  const actions = useClipActions([spin, tick], root)
  return (
    <group ref={root}>
      <mesh name="blades" />
      <ScriptedClips actions={actions} interactive={interactive} nodeId={nodeId} />
    </group>
  )
}

test('an authored clip hums while its control plays it, only when it asks to', async () => {
  const nodeId = 'item_authored-fan' as AnyNodeId
  // The fan's spin asked for a hum; the clock's tick did not.
  const interactive: Interactive = {
    controls: [
      { kind: 'toggle', label: 'spin', default: false },
      { kind: 'toggle', label: 'tick', default: false },
    ],
    effects: [
      { kind: 'animation', mode: 'ambient', control: 0, clips: { on: 'spin' }, sound: 'hum' },
      { kind: 'animation', mode: 'ambient', control: 1, clips: { on: 'tick' } },
    ],
  }
  useInteractive.getState().initItem(nodeId, interactive)
  const renderer = await create(<AuthoredObject interactive={interactive} nodeId={nodeId} />)
  const frame = () => act(async () => renderer.advanceFrames(1, 1 / 60))
  const set = (control: number, on: boolean) =>
    act(async () => useInteractive.getState().setControlValue(nodeId, control, on))
  const at = new Vector3()

  await frame()
  expect(nearestSoundEmitter('hum', at)).toBeNull()

  await set(1, true)
  await frame()
  expect(soundEmitterRegistry.size).toBe(0)

  await set(0, true)
  await frame()
  expect([...soundEmitterRegistry.keys()]).toEqual([`${nodeId}:spin`])
  expect(nearestSoundEmitter('hum', at)?.level).toBe(1)
  // It knows its storey, so a listener on another level does not hear it through the floor.
  const nodes = useScene.getState().nodes
  useScene.setState({
    nodes: {
      ...nodes,
      level_up: { id: 'level_up', type: 'level', parentId: null },
      [nodeId]: { id: nodeId, type: 'item', parentId: 'level_up' },
    } as never,
  })
  try {
    expect(soundEmitterRegistry.get(`${nodeId}:spin`)?.levelId?.()).toBe('level_up')
    expect(nearestSoundEmitter('hum', at, undefined, 'level_ground')).toBeNull()
    expect(nearestSoundEmitter('hum', at, undefined, 'level_up')?.level).toBe(1)
  } finally {
    useScene.setState({ nodes })
  }

  await set(0, false)
  await frame()
  expect(soundEmitterRegistry.size).toBe(0)

  await set(0, true)
  await renderer.unmount()
  expect(soundEmitterRegistry.size).toBe(0)
})
