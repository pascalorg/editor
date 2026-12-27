import { afterEach, expect, test } from 'bun:test'
import { Group, Scene, Vector3 } from 'three'
import { rebuiltInteractive } from '../../lib/geometry-script-node'
import { GeometryArtifactManifest } from '../../schema'
import {
  nearestSoundEmitter,
  registerSoundEmitter,
  soundEmitterRegistry,
} from './sound-emitter-registry'

afterEach(() => soundEmitterRegistry.clear())

function placed(scene: Scene, x: number) {
  const object = new Group()
  object.position.set(x, 0, 0)
  scene.add(object)
  scene.updateMatrixWorld(true)
  return object
}

test('the walker hears the nearest shown object playing the sound', () => {
  const scene = new Scene()
  const near = placed(scene, 2)
  const far = placed(scene, 5)
  registerSoundEmitter('far', { sound: 'hum', object: far, level: () => 1 })
  registerSoundEmitter('near', { sound: 'hum', object: near, level: () => 0.5 })
  expect(nearestSoundEmitter('hum', new Vector3())).toEqual({ distance: 2, level: 0.5 })

  // Hidden, a clip faded out, or an object no longer in the scene: not heard.
  near.visible = false
  expect(nearestSoundEmitter('hum', new Vector3())?.distance).toBe(5)
  scene.visible = false
  expect(nearestSoundEmitter('hum', new Vector3())).toBeNull()
  scene.visible = true
  scene.remove(far)
  expect(nearestSoundEmitter('hum', new Vector3())).toBeNull()
  near.visible = true
  registerSoundEmitter('near', { sound: 'hum', object: near, level: () => 0 })
  expect(nearestSoundEmitter('hum', new Vector3())).toBeNull()
})

test('a sound on another level is not heard through the floor; one outdoors always is', () => {
  const scene = new Scene()
  // A fan upstairs, right overhead, and one on the walker's level further off.
  const upstairs = placed(scene, 1)
  const here = placed(scene, 4)
  registerSoundEmitter('up', {
    sound: 'hum',
    object: upstairs,
    level: () => 1,
    levelId: () => 'level_1',
  })
  registerSoundEmitter('here', {
    sound: 'hum',
    object: here,
    level: () => 1,
    levelId: () => 'level_0',
  })
  const heard = (listener: string | null) =>
    nearestSoundEmitter('hum', new Vector3(), undefined, listener)?.distance
  expect(heard('level_0')).toBe(4)
  expect(heard('level_1')).toBe(1)
  // Outdoors (no level known), every level's sound carries.
  expect(heard(null)).toBe(1)
  // A sound with no level (a fan in the garden) is heard from any level.
  registerSoundEmitter('up', { sound: 'hum', object: upstairs, level: () => 1 })
  expect(heard('level_0')).toBe(1)
})

test('removing an emitter leaves one registered after it under the same key', () => {
  const scene = new Scene()
  const object = placed(scene, 1)
  const first = registerSoundEmitter('fan:On', { sound: 'hum', object, level: () => 1 })
  registerSoundEmitter('fan:On', { sound: 'hum', object, level: () => 0.25 })
  first()
  expect(nearestSoundEmitter('hum', new Vector3())?.level).toBe(0.25)
})

test('a rebuilt authored object keeps the sound its clip asked for', () => {
  const manifest = GeometryArtifactManifest.parse({
    bounds: { min: [0, 0, 0], max: [1, 1, 1] },
    triangles: 12,
    animations: [
      { name: 'loop', duration: 1 },
      { name: 'tick', duration: 1 },
    ],
  })
  const source = { manifest } as never
  const first = rebuiltInteractive(manifest, { asset: { interactive: undefined } as never, source })
  const humming = {
    ...first!,
    effects: first!.effects.map((effect) =>
      effect.kind === 'animation' && effect.clips.loop === 'loop'
        ? { ...effect, sound: 'hum' as const }
        : effect,
    ),
  }
  const again = rebuiltInteractive(manifest, { asset: { interactive: humming } as never, source })
  const sounds = again!.effects.map((effect) =>
    effect.kind === 'animation' ? [effect.clips.loop ?? effect.clips.on, effect.sound] : null,
  )
  expect(sounds).toEqual([
    ['loop', 'hum'],
    ['tick', undefined],
  ])
})
