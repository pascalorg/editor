import { allowedAssetUrl } from '@pascal-app/core'
import { LoaderUtils } from 'three'

type GltfDocument = Record<string, unknown> & {
  buffers?: Array<{ uri?: unknown }>
  images?: Array<{ uri?: unknown }>
}

/** Satisfies both three's and three-stdlib's (drei's) plugin types. */
type NamedPlugin = { name: string; beforeRoot?: () => Promise<void> | null }

type NestedUriParser = {
  json: GltfDocument
  options: { path: string }
}

export class GltfNestedUrlRefused extends Error {
  constructor() {
    super('glTF names a buffer or image URL the asset allowlist refuses')
    this.name = 'GltfNestedUrlRefused'
  }
}

/**
 * Whether the URL GLTFLoader would request for `uri` passes the asset allowlist.
 * Inline `data:` URIs make no request. Everything else is checked as the exact
 * string the loader hands the browser, so a relative URI passes only where it
 * lands on the model's own (already allowed) base.
 */
function nestedUrlAllowed(uri: unknown, path: string): boolean {
  if (uri === undefined) return true
  if (typeof uri !== 'string') return false
  const requested = LoaderUtils.resolveURL(uri, path)
  if (/^data:/i.test(requested)) return true
  return allowedAssetUrl(requested) !== undefined
}

function namesDisallowedUrl({ json, options }: NestedUriParser): boolean {
  const entries = [...(json.buffers ?? []), ...(json.images ?? [])]
  return entries.some((entry) => !nestedUrlAllowed(entry?.uri, options.path ?? ''))
}

/**
 * Refuses, before the parser issues any request, a glTF whose buffers or images
 * name a URL the asset allowlist would refuse. The outer model URL is checked
 * where it is set; this applies the same rule to the files the model names.
 */
export function refuseDisallowedGltfUrls(parser: NestedUriParser): NamedPlugin {
  if (namesDisallowedUrl(parser)) throw new GltfNestedUrlRefused()
  return { name: 'PASCAL_refuse_disallowed_urls' }
}

/**
 * Like {@link refuseDisallowedGltfUrls}, but the glTF loads as an empty scene
 * instead of failing. React Three Fiber reports every load error, even one an
 * error boundary catches, and a scan has no boundary of its own.
 */
export function emptyGltfNamingDisallowedUrls(parser: NestedUriParser): NamedPlugin {
  if (namesDisallowedUrl(parser)) {
    console.warn(`[viewer] ${new GltfNestedUrlRefused().message}; loading it as an empty scene`)
    const { json } = parser
    for (const key of Object.keys(json)) delete json[key]
    Object.assign(json, { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }] })
  }
  return { name: 'PASCAL_empty_disallowed_urls' }
}
