import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { emitter } from '@pascal-app/core'
import { configureViewer } from '@pascal-app/viewer'

type FakeContext = { id: string }

let activeContext: FakeContext = { id: 'first' }
let initialState: 'loaded' | 'loading' = 'loaded'
let throwOnPlay = false
const instances: FakeHowl[] = []

class FakeHowl {
  loadCallbacks: Array<() => void> = []
  loop = false
  src: string | undefined
  stateValue: 'loaded' | 'loading' | 'unloaded' = initialState
  unloadCount = 0
  playCount = 0
  stopCount = 0
  fadeCalls: Array<[number, number, number, number | undefined]> = []
  stereoCalls: Array<[number, number | undefined]> = []
  volumeCalls: Array<[number, number | undefined]> = []

  constructor(options: { loop?: boolean; src?: string[] }) {
    this.loop = options.loop ?? false
    this.src = options.src?.[0]
    instances.push(this)
  }

  play() {
    this.playCount++
    if (throwOnPlay) throw new DOMException('stale graph', 'InvalidAccessError')
    return 1
  }

  volume(value: number, id?: number) {
    this.volumeCalls.push([value, id])
    return this
  }

  fade(from: number, to: number, duration: number, id?: number) {
    this.fadeCalls.push([from, to, duration, id])
    return this
  }

  once(event: string, callback: () => void) {
    if (event === 'load') {
      this.loadCallbacks.push(callback)
      return this
    }
    callback()
    return this
  }

  finishLoading() {
    this.stateValue = 'loaded'
    for (const callback of this.loadCallbacks.splice(0)) callback()
  }

  playing() {
    return this.playCount > this.stopCount
  }

  stop() {
    this.stopCount++
    return this
  }

  stereo(value: number, id?: number) {
    this.stereoCalls.push([value, id])
    return this
  }

  rate() {
    return this
  }

  state() {
    return this.stateValue
  }

  unload() {
    this.unloadCount++
    this.stateValue = 'unloaded'
    return null
  }
}

const fakeHowler = {
  get ctx() {
    return activeContext
  },
}

mock.module('howler', () => ({ Howl: FakeHowl, Howler: fakeHowler }))

const sharedSounds = await import('@pascal-app/viewer/sfx')
const howlsOnImport = instances.length

const { useAudioSettings: useAudio } = sharedSounds

const { disposeSFX, playSFX, preloadSFX, startLoopSFX, stopLoopSFX, updateSFXVolumes } =
  await import('./sfx-player')
const { disposeSFXBus, initSFXBus, sfxEmitter, triggerSFX } = await import('./sfx-bus')

beforeEach(() => {
  disposeSFXBus()
  configureViewer({ sfxBaseUrl: '/audios/sfx' })
  activeContext = { id: 'first' }
  initialState = 'loaded'
  useAudio.setState({ masterVolume: 100, muted: false, sfxVolume: 100 })
  throwOnPlay = false
  instances.length = 0
})

afterAll(() => {
  disposeSFXBus()
  configureViewer({})
  mock.restore()
})

describe('SFX audio context lifecycle', () => {
  test('editor startup warms assets without playing and repeated init does not duplicate delivery', () => {
    initSFXBus()
    const warmed = [...instances]
    expect(warmed.length).toBeGreaterThan(0)
    expect(warmed.every((sound) => sound.playCount === 0)).toBe(true)
    initSFXBus()
    expect(instances).toHaveLength(warmed.length)
    triggerSFX('sfx:item-place')
    expect(instances.reduce((sum, sound) => sum + sound.playCount, 0)).toBe(1)
  })

  test('a one-shot requested before loading plays once when loaded', () => {
    initialState = 'loading'
    initSFXBus()
    triggerSFX('sfx:item-place')
    expect(instances.every((sound) => sound.playCount === 0)).toBe(true)
    for (const sound of instances) sound.finishLoading()
    expect(instances.reduce((sum, sound) => sum + sound.playCount, 0)).toBe(1)
    for (const sound of instances) sound.finishLoading()
    expect(instances.reduce((sum, sound) => sum + sound.playCount, 0)).toBe(1)
    triggerSFX('sfx:structure-build')
    expect(instances.reduce((sum, sound) => sum + sound.playCount, 0)).toBe(2)
  })

  test('muted startup neither starts audio nor consumes a later fresh cue', () => {
    useAudio.setState({ muted: true })
    initSFXBus()
    triggerSFX('sfx:item-place')
    expect(instances.every((sound) => sound.playCount === 0)).toBe(true)
    useAudio.setState({ muted: false })
    updateSFXVolumes()
    triggerSFX('sfx:item-place')
    expect(instances.reduce((sum, sound) => sum + sound.playCount, 0)).toBe(1)
  })

  test('cleanup detaches delivery and unloads resources once, then remount plays once', () => {
    initSFXBus()
    const warmed = [...instances]
    disposeSFXBus()
    disposeSFXBus()
    triggerSFX('sfx:item-place')
    expect(warmed.every((sound) => sound.playCount === 0 && sound.unloadCount === 1)).toBe(true)
    initSFXBus()
    triggerSFX('sfx:item-place')
    expect(instances.reduce((sum, sound) => sum + sound.playCount, 0)).toBe(1)
  })

  test('reuses the preloaded cache while the Howler context is unchanged', () => {
    preloadSFX()
    const initialCount = instances.length

    playSFX('itemDelete')

    expect(instances).toHaveLength(initialCount)
  })

  test('rebuilds every cached Howl before playing against a new context', () => {
    preloadSFX()
    const oldSounds = [...instances]
    const initialCount = instances.length
    activeContext = { id: 'second' }

    playSFX('itemDelete')

    expect(oldSounds.every((sound) => sound.unloadCount === 1)).toBe(true)
    expect(instances.length).toBe(initialCount * 2)
    expect(instances.slice(initialCount).some((sound) => sound.playCount === 1)).toBe(true)
  })

  test('contains a stale graph failure and backs off instead of rebuilding per cue', () => {
    preloadSFX()
    const initialCount = instances.length
    throwOnPlay = true

    expect(() => playSFX('menuHover')).not.toThrow()
    expect(instances.slice(0, initialCount).every((sound) => sound.unloadCount === 1)).toBe(true)

    throwOnPlay = false
    playSFX('menuHover')
    expect(instances.length).toBe(initialCount)
  })

  test('does not queue spatial mutations while a sound is still loading', () => {
    initialState = 'loading'

    playSFX('itemDelete', { source: 'remote', stereo: 0.65, volumeMultiplier: 0.25 })

    expect(instances.every((sound) => sound.playCount === 0)).toBe(true)
    expect(instances.every((sound) => sound.stereoCalls.length === 0)).toBe(true)
    expect(instances.every((sound) => sound.volumeCalls.length === 0)).toBe(true)
  })

  test('disposes idempotently and recreates sounds after remount', () => {
    preloadSFX()
    const initialCount = instances.length

    disposeSFX()
    disposeSFX()
    playSFX('itemDelete')

    expect(instances.length).toBe(initialCount * 2)
  })

  test('does not let an emitted SFX failure escape an editor callback', () => {
    initSFXBus()
    throwOnPlay = true

    expect(() => triggerSFX('sfx:item-delete')).not.toThrow()
  })

  test('applies bounded gain and stereo positioning to a remote cue', () => {
    playSFX('itemDelete', { source: 'remote', stereo: 0.65, volumeMultiplier: 0.25 })

    const played = instances.find((sound) => sound.playCount === 1)
    expect(played?.volumeCalls[0]?.[0]).toBeGreaterThanOrEqual(0.225)
    expect(played?.volumeCalls[0]?.[0]).toBeLessThanOrEqual(0.25)
    expect(played?.stereoCalls).toEqual([[0.65, 1]])
  })

  test('keeps local feedback audible after the same remote cue', () => {
    playSFX('itemDelete', { source: 'remote', volumeMultiplier: 0.25 })
    playSFX('itemDelete')

    expect(instances.reduce((total, sound) => total + sound.playCount, 0)).toBe(2)
  })

  test('keeps one faded terrain loop active and stops it on release', () => {
    startLoopSFX('terrainRaise')
    const raise = instances.find((sound) => sound.loop && sound.playCount === 1)

    expect(raise?.volumeCalls[0]).toEqual([0, 1])
    expect(raise?.fadeCalls).toEqual([[0, 0.2, 90, 1]])

    startLoopSFX('terrainRaise')
    expect(raise?.playCount).toBe(1)

    stopLoopSFX()
    expect(raise?.stopCount).toBe(1)
    expect(raise?.fadeCalls.at(-1)).toEqual([0.2, 0, 90, 1])
  })

  test('maps each terrain verb to a distinct loop through the SFX bus', () => {
    initSFXBus()

    for (const verb of ['raise', 'lower', 'flatten', 'smooth'] as const) {
      sfxEmitter.emit('sfx:terrain-sculpt-start', verb)
      sfxEmitter.emit('sfx:terrain-sculpt-stop')
    }

    expect(
      instances.filter((sound) => sound.loop && sound.playCount === 1).map((sound) => sound.src),
    ).toEqual([
      '/audios/sfx/terrain_raise.mp3',
      '/audios/sfx/terrain_lower.mp3',
      '/audios/sfx/terrain_flatten.mp3',
      '/audios/sfx/terrain_smooth.mp3',
    ])
  })

  test('fades an active terrain loop out when sound is muted', () => {
    startLoopSFX('terrainLower')
    const lower = instances.find((sound) => sound.loop && sound.playCount === 1)

    useAudio.setState({ muted: true })
    updateSFXVolumes()

    expect(lower?.fadeCalls.at(-1)).toEqual([0.2, 0, 90, 1])
    expect(lower?.stopCount).toBe(1)
  })

  test('starts a requested terrain loop when its asset finishes loading', () => {
    initialState = 'loading'
    startLoopSFX('terrainRaise')
    const raise = instances.find((sound) => sound.src === '/audios/sfx/terrain_raise.mp3')

    expect(raise?.playCount).toBe(0)

    raise?.finishLoading()

    expect(raise?.playCount).toBe(1)
  })

  test('does not start a terrain loop after the sculpt press was released', () => {
    initialState = 'loading'
    startLoopSFX('terrainLower')
    const lower = instances.find((sound) => sound.src === '/audios/sfx/terrain_lower.mp3')

    stopLoopSFX()
    lower?.finishLoading()

    expect(lower?.playCount).toBe(0)
  })

  test('turn cues play at the master and effects volume, and not in a muted tab', () => {
    const cues = ['sfx:turn-done', 'sfx:turn-failed', 'sfx:turn-needs-input'] as const
    useAudio.setState({ masterVolume: 50, muted: true, sfxVolume: 40 })
    initSFXBus()

    for (const cue of cues) triggerSFX(cue)
    expect(instances.every((sound) => sound.playCount === 0)).toBe(true)

    useAudio.setState({ muted: false })
    for (const cue of cues) triggerSFX(cue)

    const played = instances.filter((sound) => sound.playCount === 1)
    expect(played.map((sound) => sound.src)).toEqual([
      '/audios/sfx/turn_done.mp3',
      '/audios/sfx/turn_failed.mp3',
      '/audios/sfx/turn_needs_input.mp3',
    ])
    for (const sound of played) {
      expect(sound.volumeCalls.find(([, id]) => id === 1)?.[0]).toBeCloseTo(0.2)
    }
  })
})

describe('public viewer SFX entry', () => {
  test('importing the public entry creates no Howl instances', () => {
    expect(howlsOnImport).toBe(0)
  })

  test('resolves the default and configured SFX origins at playback time', () => {
    configureViewer({})
    sharedSounds.playSound('menuClick')
    expect(
      instances.some((s) => s.src === 'https://editor.pascal.app/audios/sfx/menu_click.mp3'),
    ).toBe(true)
    const previous = [...instances]
    configureViewer({ sfxBaseUrl: 'https://sounds.example/custom/' })
    sharedSounds.playSound('switchOn')
    expect(previous.every((s) => s.unloadCount === 1)).toBe(true)
    expect(instances.find((s) => s.playCount === 1 && s.src?.endsWith('switch_on.mp3'))?.src).toBe(
      'https://sounds.example/custom/switch_on.mp3',
    )
    configureViewer({ sfxBaseUrl: '/audios/sfx' })
    sharedSounds.playSound('switchOff')
    expect(
      instances.find((s) => s.playCount === 1 && s.src === '/audios/sfx/switch_off.mp3'),
    ).toBeDefined()
  })

  test('interaction subscriptions share delivery and detach independently and idempotently', () => {
    const first = sharedSounds.initInteractionSounds()
    const second = sharedSounds.initInteractionSounds()
    emitter.emit('interaction:sound', 'switch-on')
    expect(instances.filter((s) => s.playCount === 1)).toHaveLength(1)
    first()
    first()
    emitter.emit('interaction:sound', 'switch-off')
    expect(instances.filter((s) => s.playCount === 1)).toHaveLength(2)
    second()
    emitter.emit('interaction:sound', 'garage')
    expect(instances.filter((s) => s.playCount === 1)).toHaveLength(2)
  })

  test('interaction playback uses window and panel gains and the shared mute', () => {
    const stop = sharedSounds.initInteractionSounds()
    emitter.emit('interaction:sound', 'window-swing')
    const swing = instances.find((s) => s.src === '/audios/sfx/door_swing.mp3')
    expect(swing?.volumeCalls.find(([, id]) => id === 1)?.[0]).toBeCloseTo(0.6)
    emitter.emit('interaction:sound', 'panel-open')
    const panel = instances.find((s) => s.src === '/audios/sfx/shutters_open.mp3')
    expect(panel?.volumeCalls.find(([, id]) => id === 1)?.[0]).toBeCloseTo(0.75)
    useAudio.getState().setMuted(true)
    emitter.emit('interaction:sound', 'switch-on')
    expect(instances.find((s) => s.src === '/audios/sfx/switch_on.mp3')?.playCount).toBe(0)
    stop()
  })

  test('viewer and editor UI cues reuse the same Howl cache and settings store', () => {
    preloadSFX()
    const count = instances.length
    sharedSounds.playSound('menuHover')
    playSFX('menuHover')
    expect(instances).toHaveLength(count)
    expect(instances.find((s) => s.src === '/audios/sfx/menu_hover.mp3')?.playCount).toBe(2)
  })
})
