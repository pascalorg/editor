import { allowedAssetUrl } from '@pascal-app/core'
import { DefaultLoadingManager } from 'three'
import { getViewerConfig } from './viewer-config'

/** What a refused loader request is answered with: decoded in place, never fetched. */
export const REFUSED_LOADER_URL = 'data:,'

function pageLocation(): { href?: string; origin?: string } | undefined {
  return (globalThis as { location?: { href?: string; origin?: string } }).location
}

function parse(url: string | undefined): URL | null {
  if (!url) return null
  try {
    return new URL(url, pageLocation()?.href)
  } catch {
    return null
  }
}

function originOf(url: string | undefined): string | null {
  return parse(url)?.origin ?? null
}

/**
 * Whether a three.js loader may request `url`. A model file names its own
 * buffers and images, so a model that passed the asset allowlist can still
 * point at any address; this holds those nested requests to the same
 * allowlist. Inline `data:` and `blob:` URLs make no network request, and the
 * page's own origin and the configured asset and decoder bases are the
 * deployment's own.
 */
export function isAllowedLoaderUrl(url: string): boolean {
  if (url.startsWith('data:') || url.startsWith('blob:')) return true
  if (allowedAssetUrl(url) !== undefined) return true
  const resolved = parse(url)
  if (!resolved || resolved.origin === 'null') return false
  if (allowedAssetUrl(resolved.href) !== undefined) return true
  const config = getViewerConfig()
  const trusted = [
    pageLocation()?.origin,
    originOf(config.assetsBaseUrl),
    originOf(config.decoders.dracoPath),
    originOf(config.decoders.basisPath),
  ]
  return trusted.includes(resolved.origin)
}

// useGLTF, useTexture and every loader built without a manager share this one,
// so the refusal runs before any of them makes a request.
DefaultLoadingManager.setURLModifier((url) => (isAllowedLoaderUrl(url) ? url : REFUSED_LOADER_URL))
