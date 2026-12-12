import { expect, onTestFinished, test } from 'bun:test'
import {
  activeItemAnimationCount,
  clearActiveItemAnimations,
  isItemAnimationActive,
  subscribeItemPlayback,
} from '@pascal-app/core'
import { create } from '@react-three/test-renderer'
import {
  AnimationClip,
  BoxGeometry,
  type Color,
  Group,
  LoopOnce,
  Mesh,
  NumberKeyframeTrack,
  PerspectiveCamera,
  Scene,
} from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { createWaterReflectorMaterial } from '../../lib/daylight/water-reflector'
import { SCENE_LAYER } from '../../lib/layers'
import { type ScriptedClipActions, useClipActions } from './scripted-clips'

function findReflectorBase(node: unknown): { updateBefore: (frame: unknown) => void } | null {
  const seen = new Set<object>()
  const visit = (value: unknown): { updateBefore: (frame: unknown) => void } | null => {
    if (!value || typeof value !== 'object' || seen.has(value)) return null
    seen.add(value)
    if (
      'reflector' in value &&
      value.reflector &&
      typeof value.reflector === 'object' &&
      'updateBefore' in value.reflector &&
      typeof value.reflector.updateBefore === 'function'
    ) {
      return value.reflector as { updateBefore: (frame: unknown) => void }
    }
    for (const child of Object.values(value)) {
      const hit = visit(child)
      if (hit) return hit
    }
    return null
  }
  return visit(node)
}

test('clip playback marks item animations active before movement and clears at rest', async () => {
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
    clearActiveItemAnimations()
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

test('stationary water reflector refreshes during actual clip playback and captures final resting pose', async () => {
  const id = 'item_reflector_playback_test'
  const root = { current: new Group() }
  const clips = [
    new AnimationClip('open', 2, [new NumberKeyframeTrack('.position[x]', [0, 2], [0, 4])]),
  ]
  let actions: ScriptedClipActions = {}
  function Driver() {
    actions = useClipActions(clips, root, id)
    return null
  }
  const globals = ['cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  onTestFinished(() => {
    clearActiveItemAnimations()
    globals.forEach((key, index) => {
      if (saved[index]) Object.defineProperty(globalThis, key, saved[index]!)
      else Reflect.deleteProperty(globalThis, key)
    })
  })
  globalThis.cancelAnimationFrame ??= () => {}
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

  const source = new MeshStandardNodeMaterial({
    transparent: true,
    opacity: 0.72,
    roughness: 0.03,
    metalness: 0,
  })
  const mesh = new Mesh(new BoxGeometry(10, 0.2, 10), source)
  const attached = createWaterReflectorMaterial({ source, mesh, topLocalY: 0.1 })
  const baseReflector = findReflectorBase(attached.material.emissiveNode)
  expect(baseReflector).not.toBeNull()

  const scene = new Scene()
  const cam = new PerspectiveCamera(50, 1.6, 0.1, 100)
  cam.position.set(0, 5, 10)
  cam.lookAt(0, 0, 0)
  cam.updateMatrixWorld()
  cam.layers.enableAll()
  expect(cam.layers.isEnabled(SCENE_LAYER)).toBe(true)

  let renderCalls = 0
  let currentRT: unknown = null
  let currentMRT: unknown = null
  const mockRenderer = {
    toneMappingExposure: 1,
    coordinateSystem: 2001,
    autoClear: false,
    getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(640, 360),
    getRenderTarget: () => currentRT,
    setRenderTarget: (rt: unknown) => {
      currentRT = rt
    },
    getMRT: () => currentMRT,
    setMRT: (mrt: unknown) => {
      currentMRT = mrt
    },
    getClearColor: (target: Color) => target.setHex(0),
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => {
      renderCalls++
    },
  }
  const update = (frameId: number) =>
    baseReflector!.updateBefore({
      scene,
      camera: cam,
      renderer: mockRenderer,
      material: attached.material,
      frameId,
    })

  const renderer = await create(<Driver />)
  try {
    // Initial stationary capture then settled reuse
    update(1)
    update(2)
    expect(renderCalls).toBe(1)

    // Play a 2s one-shot animation and advance multiple frames while camera is stationary.
    const action = actions.open!
    action.clampWhenFinished = true
    action.setLoop(LoopOnce, 1)
    action.play()

    let frameId = 2
    for (let i = 0; i < 6; i++) {
      await renderer.advanceFrames(1, 0.25)
      update(++frameId)
    }
    // Frame 12: age since last capture reaches 5 -> reflector recaptures while active.
    const duringPlaybackCalls = renderCalls
    expect(duringPlaybackCalls).toBeGreaterThan(1)

    // Finish the clip and return to rest.
    await renderer.advanceFrames(4, 0.25)
    expect(isItemAnimationActive(id)).toBe(false)
    expect(root.current.position.x).toBe(4)

    // One capture for the final resting pose, then settled frames reuse it.
    update(++frameId)
    const afterRestCalls = renderCalls
    expect(afterRestCalls).toBe(duringPlaybackCalls + 1)
    update(++frameId)
    update(++frameId)
    expect(renderCalls).toBe(afterRestCalls)
  } finally {
    attached.dispose()
    await renderer.unmount()
  }
})

test('stationary water reflector captures resting pose when a one-shot clip completes in a single frame', async () => {
  const id = 'item_reflector_single_frame_test'
  const root = { current: new Group() }
  const clips = [
    new AnimationClip('open', 0.25, [new NumberKeyframeTrack('.position[x]', [0, 0.25], [0, 4])]),
  ]
  let actions: ScriptedClipActions = {}
  function Driver() {
    actions = useClipActions(clips, root, id)
    return null
  }
  const globals = ['cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const
  const saved = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  onTestFinished(() => {
    clearActiveItemAnimations()
    globals.forEach((key, index) => {
      if (saved[index]) Object.defineProperty(globalThis, key, saved[index]!)
      else Reflect.deleteProperty(globalThis, key)
    })
  })
  globalThis.cancelAnimationFrame ??= () => {}
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

  const source = new MeshStandardNodeMaterial({
    transparent: true,
    opacity: 0.72,
    roughness: 0.03,
    metalness: 0,
  })
  const mesh = new Mesh(new BoxGeometry(10, 0.2, 10), source)
  const attached = createWaterReflectorMaterial({ source, mesh, topLocalY: 0.1 })
  const baseReflector = findReflectorBase(attached.material.emissiveNode)
  expect(baseReflector).not.toBeNull()

  const scene = new Scene()
  const cam = new PerspectiveCamera(50, 1.6, 0.1, 100)
  cam.position.set(0, 5, 10)
  cam.lookAt(0, 0, 0)
  cam.updateMatrixWorld()
  cam.layers.enableAll()

  let renderCalls = 0
  let currentRT: unknown = null
  let currentMRT: unknown = null
  const mockRenderer = {
    toneMappingExposure: 1,
    coordinateSystem: 2001,
    autoClear: false,
    getDrawingBufferSize: (out: { set: (w: number, h: number) => void }) => out.set(640, 360),
    getRenderTarget: () => currentRT,
    setRenderTarget: (rt: unknown) => {
      currentRT = rt
    },
    getMRT: () => currentMRT,
    setMRT: (mrt: unknown) => {
      currentMRT = mrt
    },
    getClearColor: (target: Color) => target.setHex(0),
    getClearAlpha: () => 1,
    setClearColor: () => {},
    clear: () => {},
    render: () => {
      renderCalls++
    },
  }
  const update = (frameId: number) =>
    baseReflector!.updateBefore({
      scene,
      camera: cam,
      renderer: mockRenderer,
      material: attached.material,
      frameId,
    })

  const renderer = await create(<Driver />)
  try {
    update(1)
    update(2)
    expect(renderCalls).toBe(1)

    const action = actions.open!
    action.clampWhenFinished = true
    action.setLoop(LoopOnce, 1)
    action.play()

    await renderer.advanceFrames(1, 0.5)
    expect(isItemAnimationActive(id)).toBe(false)
    expect(activeItemAnimationCount()).toBe(0)
    expect(root.current.position.x).toBe(4)

    update(3)
    expect(renderCalls).toBe(2)
    update(4)
    update(5)
    expect(renderCalls).toBe(2)
  } finally {
    attached.dispose()
    await renderer.unmount()
  }
})
