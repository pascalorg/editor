import type { Texture, TextureLoader } from 'three'
import { adoptKtx2Image } from './ktx2-loader'

/**
 * One decoded image per address and orientation. Each placement of it (repeat, offset, rotation,
 * wrap, slot) is a `Texture` of its own on the same `Source`, so every reader of `map.matrix`
 * keeps its exact transform while `shared-texture-uploads` gives them all one GPU texture.
 */
type Waiting = {
  texture: Texture
  onLoad: (texture: Texture) => void
  onError: (error: unknown) => void
}
type SharedImage = { template: Texture | null; loaded: boolean; waiting: Waiting[] }

/** `flipY` is baked into the uploaded pixels; every other placement property is not. */
export function sharedImageKey(url: string, flipY: boolean | undefined): string {
  return `${url}|${flipY ?? 'default'}`
}

const images = new Map<string, SharedImage>()
const decodes = new Map<string, Promise<Texture>>()

/** Addresses a server answered as gone in this cache generation: not requested a second time. */
const missingTextureUrls = new Set<string>()

/**
 * A texture on the same image. `Texture.copy` marks the `Source` as changed; the image is not,
 * and the static renderer reads `source.version` as an input of every draw that samples it.
 */
export function placeTexture(source: Texture): Texture {
  if (typeof source.clone !== 'function') return source
  const { version } = source.source
  const placed = source.clone()
  source.source.version = version
  return placed
}

/** `load` runs once per key. A failed one is forgotten, so the next request asks again. */
function decodeOnce(key: string, load: () => Promise<Texture>): Promise<Texture> {
  const known = decodes.get(key)
  if (known) return known
  const decode = load()
  decodes.set(key, decode)
  decode.catch(() => {
    if (decodes.get(key) === decode) decodes.delete(key)
  })
  return decode
}

/**
 * Whether a load error says the address holds nothing, for good. three's `FileLoader`, which
 * fetches KTX2 maps, rejects with an error carrying the fetch `response`: a 404 or a 410 there
 * is such an answer. Anything else may pass (a 503, a 429, a dropped connection), and is asked
 * again. `ImageLoader` hands over the image element's bare `error` event, which has no status,
 * so a failed image is never remembered: its 404 cannot be told from its 503.
 */
function isPermanentMiss(error: unknown): boolean {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status
  return status === 404 || status === 410
}

function sameAddress(rawUrl: string, resolvedUrl: string): boolean {
  if (typeof location === 'undefined') return false
  try {
    return new URL(rawUrl, location.href).href === new URL(resolvedUrl, location.href).href
  } catch {
    return false
  }
}

export function loadWithOriginFallback(
  rawUrl: string,
  resolvedUrl: string,
  flipY: boolean | undefined,
  loadFrom: (target: string) => Promise<Texture>,
  isCurrent: () => boolean,
  onTransientMiss: () => void,
): Promise<Texture> {
  // One answer per missing address: a map the CDN does not have is named by every placement,
  // slot and material that uses it, and each used to ask again (a dev server takes ~750 ms per
  // miss).
  const loadOnce = (target: string) => {
    if (missingTextureUrls.has(target)) {
      return Promise.reject(new Error(`Texture already failed to load: ${target}`))
    }
    return decodeOnce(sharedImageKey(target, flipY), () => loadFrom(target)).catch((error) => {
      if (isCurrent()) {
        if (isPermanentMiss(error)) missingTextureUrls.add(target)
        else onTransientMiss()
      }
      throw error
    })
  }
  // A catalog map ships in the app's public folder before the asset CDN has it
  // (a branch, a deploy ahead of the CDN): a CDN miss retries the app's own copy.
  // Not when the CDN is the app's own origin, where the retry is the same request.
  if (resolvedUrl === rawUrl || !rawUrl.startsWith('/') || sameAddress(rawUrl, resolvedUrl)) {
    return loadOnce(resolvedUrl)
  }
  return loadOnce(resolvedUrl).catch((error) => {
    if (!isCurrent()) throw error
    return loadOnce(rawUrl)
  })
}

/**
 * `TextureLoader.load` with one request per key. The texture is returned at once, and each caller
 * hears about its own when the image lands. Until then it stays at version 0, which three draws
 * with its default texture; above that it expects an image.
 */
export function loadSharedImage(
  loader: TextureLoader,
  url: string,
  key: string,
  onLoad: Waiting['onLoad'],
  onError: Waiting['onError'],
): Texture {
  const known = images.get(key)
  if (known?.template) {
    const texture = placeTexture(known.template)
    if (known.loaded) onLoad(texture)
    else {
      texture.version = 0
      known.waiting.push({ texture, onLoad, onError })
    }
    return texture
  }

  const image: SharedImage = { template: null, loaded: false, waiting: [] }
  images.set(key, image)
  const forget = () => {
    if (images.get(key) === image) images.delete(key)
  }
  try {
    const first = loader.load(
      url,
      (loaded) => {
        image.loaded = true
        if (image.template) adoptKtx2Image(image.template)
        onLoad(loaded)
        for (const { texture, onLoad: landed } of image.waiting.splice(0)) {
          adoptKtx2Image(texture)
          texture.version++
          landed(texture)
        }
      },
      undefined,
      (error) => {
        forget()
        onError(error)
        for (const { onError: failed } of image.waiting.splice(0)) failed(error)
      },
    )
    // The caller configures `first` for its own placement. The others start from three's defaults.
    image.template = placeTexture(first)
    return first
  } catch (error) {
    forget()
    throw error
  }
}

/** Placements in flight still hear about their image. New ones ask for it again. */
export function clearSharedImages(): void {
  images.clear()
  decodes.clear()
  missingTextureUrls.clear()
}
