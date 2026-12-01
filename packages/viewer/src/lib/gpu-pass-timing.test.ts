import { expect, test } from 'bun:test'
import { OrthographicCamera, PerspectiveCamera, RenderTarget } from 'three'
import {
  enterGpuPass,
  installGpuPassTiming,
  leaveGpuPass,
  readGpuPassTimes,
} from './gpu-pass-timing'

function fakeRenderer(trackTimestamp: boolean) {
  const timestamps = new Map<string, number>()
  const renderer = {
    inspector: { beginRender: (_uid: string, _s: unknown, _c: unknown, _t: unknown) => {} },
    backend: { trackTimestamp, timestampQueryPool: { render: { timestamps } } },
  }
  return { renderer, timestamps }
}

const camera = new PerspectiveCamera()
const quad = new OrthographicCamera(-1, 1, 1, -1, 0, 1)
const shadowCamera = new OrthographicCamera(-20, 20, 20, -20, 0.5, 200)
const shadowMap = new RenderTarget(8, 8)
shadowMap.texture.name = 'ShadowMap'

test('splits a resolved frame into scene, shadow, outline and post passes', () => {
  const { renderer, timestamps } = fakeRenderer(true)
  expect(installGpuPassTiming(renderer)).toBe(true)
  const begin = renderer.inspector.beginRender
  const frame = (f: number, entries: Array<[string, unknown, unknown, number]>) => {
    entries.forEach(([pass, cam, target, ms], call) => {
      const uid = `r:${call}:${pass}:f${f}`
      if (pass === 'outline') {
        const previous = enterGpuPass('outline')
        begin(uid, null, cam, target)
        leaveGpuPass(previous)
      } else begin(uid, null, cam, target)
      timestamps.set(uid, ms)
    })
  }
  frame(1, [
    ['shadow', shadowCamera, shadowMap, 3],
    ['scene', camera, null, 20],
    ['outline', camera, null, 2],
    ['outline', quad, null, 1],
    ['post', quad, null, 5],
  ])
  expect(readGpuPassTimes(renderer)).toEqual({ scene: 20, shadow: 3, outline: 3, post: 5 })
  // The same resolve read again (a resolve still in flight) is not a new frame.
  expect(readGpuPassTimes(renderer)).toBeNull()
})

test('installs nothing and reads nothing without timestamp queries', () => {
  const { renderer } = fakeRenderer(false)
  const begin = renderer.inspector.beginRender
  expect(installGpuPassTiming(renderer)).toBe(false)
  expect(renderer.inspector.beginRender).toBe(begin)
  expect(readGpuPassTimes(renderer)).toBeNull()
})
