import { expect, onTestFinished, test } from 'bun:test'
import { isItemAnimationActive, subscribeItemPlayback } from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import { AnimationClip, Group, LoopOnce, NumberKeyframeTrack } from 'three'
import { type ScriptedClipActions, useClipActions } from './scripted-clips'

test('clip playback releases the idle batch before movement and rejoins at its held pose', async () => {
  const id = 'item_clip_test'
  const root = { current: new Group() }
  const clips = [
    new AnimationClip('open', 1, [new NumberKeyframeTrack('.position[x]', [0, 1], [0, 3])]),
  ]
  let actions: ScriptedClipActions = {}
  function Driver() {
    actions = useClipActions(clips, root, id)
    return null
  }
  const globals = ['cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  onTestFinished(() => {
    globals.forEach((key, index) => {
      if (saved[index]) Object.defineProperty(globalThis, key, saved[index]!)
      else Reflect.deleteProperty(globalThis, key)
    })
  })
  globalThis.cancelAnimationFrame ??= () => {}
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const renderer = await create(<Driver />)
  const transitions: [boolean, number][] = []
  const unsubscribe = subscribeItemPlayback((key) => {
    if (key === id) transitions.push([isItemAnimationActive(key), root.current.position.x])
  })
  try {
    const action = actions.open!
    action.clampWhenFinished = true
    action.setLoop(LoopOnce, 1)
    await renderer.advanceFrames(1, 0.1)
    expect(transitions).toEqual([])
    action.play()
    await renderer.advanceFrames(1, 0.5)
    expect(root.current.position.x).toBe(1.5)
    expect(transitions).toEqual([[true, 0]])
    await renderer.advanceFrames(2, 0.5)
    expect(transitions).toEqual([
      [true, 0],
      [false, 3],
    ])
  } finally {
    unsubscribe()
    await renderer.unmount()
  }
})
