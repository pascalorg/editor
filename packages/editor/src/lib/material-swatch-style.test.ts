import { afterEach, describe, expect, test } from 'bun:test'
import { getViewerConfig } from '@pascal-app/viewer'
import {
  materialSwatchStyle,
  swatchImageCandidates,
  swatchImageSource,
} from './material-swatch-style'

const swatch = { color: '#f4f1ea', imageUrl: '/material/flat/missing_thumb.webp', tinted: false }
const originalImage = globalThis.Image

/** An `Image` whose loads succeed only for `available` URLs. */
function stubImages(available: string[]) {
  globalThis.Image = class {
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    set src(url: string) {
      queueMicrotask(() => (available.includes(url) ? this.onload?.() : this.onerror?.()))
    }
  } as unknown as typeof Image
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  globalThis.Image = originalImage
})

describe('material swatches', () => {
  test('a thumbnail that is loading or failed leaves the colour showing, unmasked', () => {
    for (const state of ['loading', 'failed'] as const) {
      const style = materialSwatchStyle(swatch, state)
      expect(style).toEqual({ backgroundColor: '#f4f1ea' })
      expect(style.maskImage).toBeUndefined()
    }
  })

  test('a loaded thumbnail paints and masks the swatch', () => {
    const style = materialSwatchStyle(swatch, 'loaded')
    expect(style.backgroundImage).toContain(swatch.imageUrl)
    expect(style.maskImage).toBe(style.backgroundImage)
  })

  test('a catalog path is tried on the host first, then under the asset base', () => {
    const base = getViewerConfig().assetsBaseUrl.replace(/\/$/, '')
    expect(swatchImageCandidates('/material/flat/preset-white_thumb.webp')).toEqual([
      '/material/flat/preset-white_thumb.webp',
      `${base}/material/flat/preset-white_thumb.webp`,
    ])
    expect(swatchImageCandidates('data:image/png;base64,AA')).toEqual(['data:image/png;base64,AA'])
    expect(swatchImageCandidates('https://cdn.test/a.webp')).toEqual(['https://cdn.test/a.webp'])
  })

  test('a host without the file finds it under the asset base', async () => {
    stubImages(['https://assets.test/material/a_thumb.webp'])
    const candidates = ['/material/a_thumb.webp', 'https://assets.test/material/a_thumb.webp']
    expect(swatchImageSource(candidates).state).toBe('loading')
    await settle()
    expect(swatchImageSource(candidates).state).toBe('loading')
    await settle()
    expect(swatchImageSource(candidates)).toEqual({
      state: 'loaded',
      url: 'https://assets.test/material/a_thumb.webp',
    })
  })

  test('a thumbnail found nowhere settles as failed, so the colour stays', async () => {
    stubImages([])
    const candidates = ['/material/b_thumb.webp', 'https://assets.test/material/b_thumb.webp']
    swatchImageSource(candidates)
    await settle()
    swatchImageSource(candidates)
    await settle()
    const { state, url } = swatchImageSource(candidates)
    expect(state).toBe('failed')
    expect(materialSwatchStyle({ ...swatch, imageUrl: url }, state)).toEqual({
      backgroundColor: '#f4f1ea',
    })
  })
})
