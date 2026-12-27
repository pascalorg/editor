import type { MaterialSwatch } from '@pascal-app/core'
import { resolveCdnUrl } from '@pascal-app/viewer'
import type { CSSProperties } from 'react'

/** Where a swatch image stands: only a loaded image may paint (and mask) the swatch. */
export type SwatchImageState = 'loading' | 'loaded' | 'failed'

/**
 * Where a swatch image may be found, in order. A catalog thumbnail is a path:
 * a host that ships the catalog's files (Community) serves it itself, and one
 * that does not (the standalone app) finds it under the asset base, like the
 * 3D material's maps. Anything else is a full URL already.
 */
export function swatchImageCandidates(imageUrl: string): string[] {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(imageUrl)) return [imageUrl]
  const own = imageUrl.startsWith('/') ? imageUrl : `/${imageUrl}`
  const viaAssetBase = resolveCdnUrl(imageUrl)
  return viaAssetBase && viaAssetBase !== own ? [own, viaAssetBase] : [own]
}

/**
 * The CSS that paints a material swatch: the image over its colour, and a tinted
 * albedo multiplied by the colour, as the 3D material tints its map. A loaded
 * image also masks the swatch, so a cut-out thumbnail (a rendered sphere) shows
 * nothing around it. Until the image has loaded — and for good if it fails —
 * the swatch is its flat colour: a mask whose image never arrives would hide
 * the colour too.
 */
export function materialSwatchStyle(
  { color, imageUrl, tinted }: Pick<MaterialSwatch, 'color' | 'imageUrl'> & { tinted?: boolean },
  imageState: SwatchImageState = 'loaded',
): CSSProperties {
  if (!imageUrl || imageState !== 'loaded') return { backgroundColor: color }
  const image = `url(${JSON.stringify(imageUrl)})`
  return {
    backgroundColor: color,
    backgroundImage: image,
    backgroundPosition: 'center',
    backgroundSize: 'cover',
    ...(tinted ? { backgroundBlendMode: 'multiply' } : {}),
    maskImage: image,
    maskPosition: 'center',
    maskSize: 'cover',
    maskRepeat: 'no-repeat',
  }
}

const imageStates = new Map<string, SwatchImageState>()
const listeners = new Set<() => void>()

function imageState(url: string): SwatchImageState {
  const known = imageStates.get(url)
  if (known) return known
  if (typeof Image === 'undefined') return 'loading'
  imageStates.set(url, 'loading')
  const image = new Image()
  const settle = (state: SwatchImageState) => {
    imageStates.set(url, state)
    for (const listener of listeners) listener()
  }
  image.onload = () => settle('loaded')
  image.onerror = () => settle('failed')
  image.src = url
  return 'loading'
}

/**
 * The first candidate that loads, trying each only after the one before it
 * failed; `failed` once none did. Outcomes are kept for the page, so every
 * later swatch of the same material settles at once.
 */
export function swatchImageSource(candidates: readonly string[]): {
  state: SwatchImageState
  url: string | null
} {
  for (const url of candidates) {
    const state = imageState(url)
    if (state === 'loaded') return { state, url }
    if (state === 'loading') return { state, url: null }
  }
  return { state: 'failed', url: null }
}

export function subscribeSwatchImages(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
