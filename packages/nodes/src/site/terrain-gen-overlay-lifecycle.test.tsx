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
let root: Root
let restore: () => void

function Probe({ spec }: { spec: SiteTerrainGenOverlay }) {
  shown = useSiteTerrainGenOverlay(spec)
  return null
}

const mount = (spec: SiteTerrainGenOverlay) => act(async () => root.render(<Probe spec={spec} />))

async function loaded(after: DecodedSiteTerrainGenOverlay | null = null) {
  for (let i = 0; i < 200 && (!shown || shown === after); i++) await act(() => Bun.sleep(5))
  const texture = shown?.handle.overlay.albedoTexture
  if (!(shown && texture)) throw new Error('The overlay never loaded')
  const seen = { overlay: shown, disposals: 0 }
  texture.addEventListener('dispose', () => seen.disposals++)
  return seen
}

beforeEach(() => {
  const dom = new Window()
  const replaced = {
    window: dom,
    document: dom.document,
    Image: dom.Image,
    fetch: globalThis.fetch,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const before = Object.keys(replaced).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  )
  Object.assign(globalThis, replaced)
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
  await mount(overlay(ONE_PIXEL_PNG, 1))
  const first = await loaded()
  expect(first.disposals).toBe(0)
  await act(async () => root.unmount())
  expect(first.disposals).toBe(1)
})

test('another overlay disposes the textures it replaces and keeps its own', async () => {
  await mount(overlay(ONE_PIXEL_PNG, 1))
  const first = await loaded()
  await mount(overlay(ONE_PIXEL_PNG, 0.5))
  const second = await loaded(first.overlay)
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
  await Bun.sleep(10)
  expect(shown).toBeNull()
  expect(image.bodyUsed).toBe(false)
})
