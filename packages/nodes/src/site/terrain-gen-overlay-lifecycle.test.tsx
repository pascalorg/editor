import { afterEach, beforeEach, expect, test } from 'bun:test'
import type { SiteTerrainGenOverlay } from '@pascal-app/core'
import { Window } from 'happy-dom'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { type DecodedSiteTerrainGenOverlay, useSiteTerrainGenOverlay } from './terrain-gen-overlay'

const ONE_PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

const overlay = (url: string, strength: number): SiteTerrainGenOverlay => ({
  originX: 0,
  originZ: 0,
  spanX: 8,
  spanZ: 8,
  width: 1,
  height: 1,
  albedoUrl: url,
  albedoStrength: strength,
})

let shown: DecodedSiteTerrainGenOverlay | null = null
/** Kept with each new spec: the overlay it replaces is still shown in its first render. */
let replaced: DecodedSiteTerrainGenOverlay | null = null
let arrival = Promise.withResolvers<void>()
let root: Root
let restore: () => void

function Probe({ spec }: { spec: SiteTerrainGenOverlay }) {
  shown = useSiteTerrainGenOverlay(spec)
  if (shown && shown !== replaced) arrival.resolve()
  return null
}

const mount = (spec: SiteTerrainGenOverlay) =>
  act(async () => {
    replaced = shown
    arrival = Promise.withResolvers()
    root.render(<Probe spec={spec} />)
  })

/** Shows the overlay of `spec`, and is done when its textures are there. */
async function loaded(spec: SiteTerrainGenOverlay) {
  await mount(spec)
  // The bytes are decoded off React's queue, and `act` holds a render back until it is over.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false })
  await arrival.promise
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const texture = shown?.handle.overlay.albedoTexture
  if (!(shown && texture)) throw new Error('The overlay never loaded')
  const seen = { overlay: shown, disposals: 0 }
  texture.addEventListener('dispose', () => seen.disposals++)
  return seen
}

beforeEach(() => {
  const dom = new Window()
  const globals = {
    window: dom,
    document: dom.document,
    Image: dom.Image,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const before = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, globals)
  shown = null
  root = createRoot(dom.document.createElement('div') as unknown as HTMLElement)
  restore = () => {
    for (const [key, descriptor] of before) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

afterEach(async () => {
  await act(async () => root.unmount())
  restore()
})

test('leaving the site disposes its overlay textures once', async () => {
  const first = await loaded(overlay(ONE_PIXEL_PNG, 1))
  expect(first.disposals).toBe(0)
  await act(async () => root.unmount())
  expect(first.disposals).toBe(1)
})

test('another overlay disposes the textures it replaces and keeps its own', async () => {
  const first = await loaded(overlay(ONE_PIXEL_PNG, 1))
  const second = await loaded(overlay(ONE_PIXEL_PNG, 0.5))
  expect(first.disposals).toBe(1)
  expect(second.disposals).toBe(0)
  await act(async () => root.unmount())
  expect([first.disposals, second.disposals]).toEqual([1, 1])
})

test('an overlay that arrives after the site has gone makes no texture', async () => {
  const image = await fetch(ONE_PIXEL_PNG)
  const answer = Promise.withResolvers<Response>()
  globalThis.fetch = (() => answer.promise) as unknown as typeof fetch
  await mount(overlay('https://assets.example/ground.png', 1))
  await act(async () => root.unmount())
  answer.resolve(image)
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  expect(shown).toBeNull()
  expect(image.bodyUsed).toBe(false)
})
