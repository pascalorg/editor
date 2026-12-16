import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  ItemNode,
  nearestSoundEmitter,
  soundEmitterRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { resolveCdnUrl } from '@pascal-app/viewer'
import { useLoader } from '@react-three/fiber'
import { act } from '@react-three/test-renderer'
import {
  AnimationClip,
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  NumberKeyframeTrack,
  Vector3,
} from 'three'
import { installMountedScene, mount, settle } from '../__tests__/harness'
import { itemDefinition } from './definition'
import { createUnavailableItemGltf, ItemGLTFLoader } from './model-loader'
import { ItemRenderer } from './renderer'

installMountedScene({ nodes: [itemDefinition] })

afterEach(() => soundEmitterRegistry.clear())

/** A ceiling fan as the catalog has it: one toggle spinning the model's `On` clip. */
function fan(id: string, effect: Record<string, unknown> = { clips: { on: 'On' }, sound: 'hum' }) {
  return ItemNode.parse({
    id,
    asset: {
      id: 'ceiling-fan',
      name: 'Ceiling fan',
      category: 'appliance',
      src: `/${id}.glb`,
      thumbnail: '',
      dimensions: [0.9, 0.35, 0.9],
      interactive: {
        controls: [{ kind: 'toggle' }],
        effects: [{ kind: 'animation', ...effect }],
      },
    },
  })
}

/**
 * Serves a model whose blades spin in a clip named `clip`, or, when `clip` is null, what the loader
 * hands over for a model it could not fetch.
 */
function serveModel(clip: string | null, others: string[] = []) {
  return spyOn(ItemGLTFLoader.prototype, 'load').mockImplementation((url, onLoad) => {
    if (clip === null) {
      onLoad(createUnavailableItemGltf(url, new Error('404 Not Found')))
      return
    }
    const scene = new Group()
    const blades = new Mesh(new BoxGeometry(0.9, 0.02, 0.1), new MeshStandardMaterial())
    blades.name = 'blades'
    scene.add(blades)
    onLoad({
      scene,
      scenes: [scene],
      animations: [clip, ...others].map(
        (name) =>
          new AnimationClip(name, 1, [
            new NumberKeyframeTrack('blades.rotation[y]', [0, 1], [0, 6]),
          ]),
      ),
      cameras: [],
      asset: { version: '2.0' },
      parser: {},
    } as never)
  })
}

async function mountFan(node: ItemNode, clip: string | null, others: string[] = []) {
  useScene.setState({ nodes: { [node.id]: node } })
  const loader = serveModel(clip, others)
  const url = resolveCdnUrl(node.asset.src)!
  try {
    useLoader.preload(ItemGLTFLoader, url)
    await Promise.resolve()
    const renderer = await mount(<ItemRenderer node={node} />)
    await settle(renderer)
    return {
      renderer,
      switchOn: async (on: boolean) => {
        await act(async () => useInteractive.getState().setControlValue(node.id, 0, on))
        await settle(renderer, 6)
      },
      cleanup: () => {
        useLoader.clear(ItemGLTFLoader, url)
        loader.mockRestore()
      },
    }
  } catch (error) {
    useLoader.clear(ItemGLTFLoader, url)
    loader.mockRestore()
    throw error
  }
}

const under = new Vector3(0, 0, 0)

test('a fan whose clip asks for a hum is heard only while its blades spin', async () => {
  const node = fan('item_humming-fan')
  const { renderer, switchOn, cleanup } = await mountFan(node, 'On')
  try {
    expect(nearestSoundEmitter('hum', under)).toBeNull()
    await switchOn(true)
    expect([...soundEmitterRegistry.keys()]).toEqual([`${node.id}:On`])
    const heard = nearestSoundEmitter('hum', under)
    expect(heard?.level).toBeGreaterThan(0)
    expect(heard?.level).toBeLessThanOrEqual(1)
    await switchOn(false)
    expect(soundEmitterRegistry.size).toBe(0)
    await renderer.unmount()
  } finally {
    cleanup()
  }
})

test('a fan is quiet while it winds down through its off clip, and hums through its idle loop', async () => {
  const node = fan('item_winding-fan', { clips: { on: 'On', off: 'Stop' }, sound: 'hum' })
  const { renderer, switchOn, cleanup } = await mountFan(node, 'On', ['Stop'])
  try {
    await switchOn(true)
    expect([...soundEmitterRegistry.keys()]).toEqual([`${node.id}:On`])
    await switchOn(false)
    expect(soundEmitterRegistry.size).toBe(0)
    await renderer.unmount()
  } finally {
    cleanup()
  }
  // With no off clip, the idle loop plays (and hums) while the switch is off.
  const idle = fan('item_idling-fan', { clips: { on: 'On', loop: 'Idle' }, sound: 'hum' })
  const idling = await mountFan(idle, 'On', ['Idle'])
  try {
    expect([...soundEmitterRegistry.keys()]).toEqual([`${idle.id}:Idle`])
    await idling.renderer.unmount()
    expect(soundEmitterRegistry.size).toBe(0)
  } finally {
    idling.cleanup()
  }
})

test('a spinning clip without a sound stays silent', async () => {
  // A clock's hands or a turntable: ambient motion that never asked to hum.
  const node = fan('item_silent-spinner', { clips: { on: 'On' } })
  const { renderer, switchOn, cleanup } = await mountFan(node, 'On')
  try {
    await switchOn(true)
    expect(soundEmitterRegistry.size).toBe(0)
    expect(nearestSoundEmitter('hum', under)).toBeNull()
    await renderer.unmount()
  } finally {
    cleanup()
  }
})

test('a fan whose model lacks the clip it names stays silent', async () => {
  const node = fan('item_clipless-fan')
  const { renderer, switchOn, cleanup } = await mountFan(node, 'Spin')
  try {
    await switchOn(true)
    expect(soundEmitterRegistry.size).toBe(0)
    await renderer.unmount()
  } finally {
    cleanup()
  }
})

test('a fan whose model failed to load stays silent', async () => {
  const node = fan('item_unloaded-fan')
  const { renderer, switchOn, cleanup } = await mountFan(node, null)
  try {
    // Its switch is on, as the walkthrough would find it, but nothing was drawn to spin.
    await act(async () => useInteractive.getState().initItem(node.id, node.asset.interactive!))
    await switchOn(true)
    expect(useInteractive.getState().items[node.id]?.controlValues[0]).toBe(true)
    expect(soundEmitterRegistry.size).toBe(0)
    await renderer.unmount()
  } finally {
    cleanup()
  }
})
