import { expect, test } from 'bun:test'
import { INTERACTION_SOUNDS, SOUNDS } from '@pascal-app/viewer/sfx'

test('every core interaction maps to a viewer cue with its intended gain', () => {
  expect(INTERACTION_SOUNDS).toEqual({
    'door-open': ['doorOpen', 1],
    'door-swing': ['doorSwing', 1],
    'door-close': ['doorClose', 1],
    'window-open': ['doorOpen', 0.6],
    'window-swing': ['doorSwing', 0.6],
    'window-close': ['doorClose', 0.6],
    garage: ['garageDoor', 1],
    'shutters-open': ['shuttersOpen', 1],
    'shutters-close': ['shuttersClose', 1],
    'panel-open': ['shuttersOpen', 0.75],
    'panel-swing': ['doorSwing', 0.45],
    'panel-close': ['shuttersClose', 0.75],
    'switch-on': ['switchOn', 1],
    'switch-off': ['switchOff', 1],
  })
  for (const [name] of Object.values(INTERACTION_SOUNDS)) expect(SOUNDS[name].src).toEndWith('.mp3')
})

test('a fresh import starts no audio, storage access or browser listeners', () => {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      '--eval',
      `
      const { emitter } = await import('@pascal-app/core')
      const { Howler } = await import('howler')
      const before = emitter.all.get('interaction:sound')?.length ?? 0
      let browserWork = 0
      for (const name of ['localStorage', 'sessionStorage']) {
        Object.defineProperty(globalThis, name, {
          configurable: true,
          get() { browserWork++; throw new Error('storage touched during import') },
        })
      }
      globalThis.addEventListener = () => { browserWork++ }
      await import('./index.ts')
      if (browserWork || Howler._howls.length || (emitter.all.get('interaction:sound')?.length ?? 0) !== before)
        throw new Error('SFX import performed browser or audio work')
    `,
    ],
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
})

test('a preload before the first gesture waits for it; playback before it still loads', () => {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      '--eval',
      `
      const target = new EventTarget()
      globalThis.addEventListener = target.addEventListener.bind(target)
      globalThis.removeEventListener = target.removeEventListener.bind(target)
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { userActivation: { hasBeenActive: false }, userAgent: 'test' },
      })
      const { Howler } = await import('howler')
      const sfx = await import('./index.ts')
      sfx.preloadSounds()
      const beforeGesture = Howler._howls.length
      target.dispatchEvent(new Event('pointerdown'))
      const afterGesture = Howler._howls.length
      sfx.disposeSounds()
      sfx.playSound('doorOpen')
      const afterPlay = Howler._howls.length
      console.log(JSON.stringify({ beforeGesture, afterGesture, afterPlay }))
    `,
    ],
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(result.exitCode).toBe(0)
  const counts = JSON.parse(result.stdout.toString().trim().split('\\n').at(-1)!)
  expect(counts.beforeGesture).toBe(0)
  expect(counts.afterGesture).toBeGreaterThan(0)
  expect(counts.afterPlay).toBeGreaterThan(0)
})

test('deferred cues play once after loading, with gesture cleanup and stale-context cancellation', () => {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      '--eval',
      `
      import { mock } from 'bun:test'
      import { strict as assert } from 'node:assert'
      const instances = []
      const howler = { ctx: {} }
      class Howl {
        loaded = false; plays = 0; events = new Map(); stopped = 0
        constructor(options) { this.options = options; instances.push(this) }
        state() { return this.loaded ? 'loaded' : 'loading' }
        once(event, fn) { this.events.set(event, [...(this.events.get(event) ?? []), fn]) }
        emit(event) { const callbacks = this.events.get(event) ?? []; this.events.delete(event); for (const fn of callbacks) fn() }
        load() { this.loaded = true; this.emit('load') }
        play() { this.plays++; return this.plays }
        volume() {} stereo() {} rate() {} fade() {} playing() { return false }
        stop() { this.stopped++ }
        unload() { this.unloaded = true }
      }
      mock.module('howler', () => ({ Howl, Howler: howler }))
      const listeners = new Map()
      globalThis.addEventListener = (name, fn) => { if (['pointerdown', 'keydown'].includes(name)) listeners.set(name, fn) }
      globalThis.removeEventListener = (name) => listeners.delete(name)
      Object.defineProperty(globalThis, 'navigator', { configurable: true,
        value: { userActivation: { hasBeenActive: false } } })
      const sfx = await import('./player.ts')
      const { useAudioSettings } = await import('./audio-settings.ts')
      useAudioSettings.setState({ muted: false })
      const cue = { src: 'first.mp3', minIntervalMs: 0 }
      const loop = { src: 'loop.mp3', loop: true }
      const find = (src) => instances.findLast(x => x.options.src[0].endsWith('/' + src))
      sfx.preloadSounds([cue, loop])
      assert.equal(instances.length, 0)
      assert.equal(listeners.size, 2)
      listeners.get('pointerdown')()
      assert.equal(listeners.size, 0)
      const first = find('first.mp3')
      sfx.playSound(cue)
      assert.equal(first.plays, 0)
      first.load(); first.emit('load')
      assert.equal(first.plays, 1)
      sfx.disposeSounds()
      // No gesture: an explicit remote cue still loads and plays when permitted.
      sfx.preloadSounds([cue])
      sfx.playSound(cue, { source: 'remote' })
      assert.equal(listeners.size, 0)
      const remote = find('first.mp3'); remote.load()
      assert.equal(remote.plays, 1)
      sfx.disposeSounds()
      // A first-use loop also warms immediately and starts once loaded.
      sfx.startSoundLoop(loop)
      const looping = find('loop.mp3'); looping.load()
      assert.equal(looping.plays, 1)
      sfx.stopSoundLoop(); sfx.disposeSounds()
      sfx.preloadSounds([cue]); assert.equal(listeners.size, 2)
      sfx.disposeSounds(); assert.equal(listeners.size, 0)
      sfx.playSound(cue)
      const pending = find('first.mp3')
      sfx.playSound({ src: 'second.mp3' })
      pending.load(); find('second.mp3').load()
      assert.equal(pending.plays, 1)
      assert.equal(find('second.mp3').plays, 1)
      sfx.disposeSounds()
      sfx.playSound(cue)
      const stale = find('first.mp3')
      howler.ctx = {}
      stale.load(); assert.equal(stale.plays, 0)
      sfx.disposeSounds()
      sfx.playSound(cue)
      const disposed = find('first.mp3')
      sfx.disposeSounds(); disposed.load(); assert.equal(disposed.plays, 0)
    `,
    ],
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  expect(result.stderr.toString()).toBe('')
  expect(result.exitCode).toBe(0)
})
