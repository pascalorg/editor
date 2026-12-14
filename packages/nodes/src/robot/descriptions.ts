import { AssetUrl, RobotDescriptionRef } from '@pascal-app/core/schema'
import { SAMPLE_ARM_URDF } from './sample-arm'
import { parseUrdf, type RobotDescription } from './urdf'

/** Where a description is: the URDF itself, or a URL to fetch it from, and its mesh package roots. */
export type RobotDescriptionLocation = {
  format: 'urdf'
  text?: string
  /** Where to fetch the URDF, and the base its relative mesh paths resolve against. */
  url?: string
  /** `package://<name>/…` resolves under `packages[name]`. */
  packages?: Record<string, string>
}

export type RobotDescriptionResolver = (
  ref: RobotDescriptionRef,
) => RobotDescriptionLocation | null | Promise<RobotDescriptionLocation | null>

/** The descriptions the robot kind ships (`source: 'pascal'`), by catalog id. */
const SHIPPED: Readonly<Record<string, string>> = { 'sample-arm': SAMPLE_ARM_URDF }

let hostResolver: RobotDescriptionResolver | null = null
// The catalogs the host answers for; null when it did not say, so it may answer for any.
let hostSources: ReadonlySet<string> | null = null
let hostGeneration = 0
const listeners = new Set<() => void>()

/**
 * The host's resolver for the catalogs it knows, set at boot (null removes it). It answers before
 * the built-in rules, even for a reference that carries a URL: a host may sign or move its files.
 * `sources` names the catalogs it answers for (`RobotDescriptionRef.source`); a reference from
 * any other is never put to it. Without `sources` it is asked about every reference, the shipped
 * ones included, so their footprint is not known until they are read.
 */
export function configureRobotDescriptions(
  resolver: RobotDescriptionResolver | null,
  options: { sources?: readonly string[] } = {},
): void {
  hostResolver = resolver
  hostSources = resolver && options.sources ? new Set(options.sources) : null
  hostGeneration++
  for (const listener of [...listeners]) listener()
}

/** Changes whenever the host's resolver does, so what was resolved under the last one is dropped. */
export function robotDescriptionsGeneration(): number {
  return hostGeneration
}

/** Hears each change of the host's resolver, so a robot on screen resolves its description again. */
export function subscribeRobotDescriptions(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

const hostAnswers = (source: string) =>
  hostResolver !== null && (hostSources === null || hostSources.has(source))

/**
 * Where a reference's description is: the host's answer when it gives one; else the reference's
 * own URL (with its package roots); else, for `source: 'pascal'`, the shipped URDF; else null. A
 * reference that is not a valid one (a stored node is not parsed when a scene opens) resolves to
 * null without asking anyone.
 */
export async function resolveRobotDescription(
  ref: RobotDescriptionRef,
): Promise<RobotDescriptionLocation | null> {
  const checked = RobotDescriptionRef.safeParse(ref)
  if (!checked.success) return null
  const reference = checked.data
  const answer = hostAnswers(reference.source) ? await hostResolver!(reference) : null
  if (answer) return answer
  if (reference.url) {
    return reference.packages
      ? { format: reference.format, url: reference.url, packages: reference.packages }
      : { format: reference.format, url: reference.url }
  }
  const text = shippedText(reference)
  return text ? { format: 'urdf', text } : null
}

function shippedText(ref: RobotDescriptionRef): string | undefined {
  return ref.source === 'pascal' && Object.hasOwn(SHIPPED, ref.id) ? SHIPPED[ref.id] : undefined
}

const parsed = new Map<string, RobotDescription>()

/** A URDF read once per text: footprints and plans ask for the same description on every call. */
function parseUrdfOnce(text: string): RobotDescription {
  let description = parsed.get(text)
  if (!description) {
    description = parseUrdf(text)
    parsed.set(text, description)
  }
  return description
}

/**
 * The description of a reference known without a host or the network: a shipped one the reference
 * does not point elsewhere for, unless a host may answer for its catalog (one configured without
 * `sources`, or with `pascal` among them). Anything else is only known once resolved and read.
 */
export function shippedRobotDescription(ref: unknown): RobotDescription | null {
  const checked = RobotDescriptionRef.safeParse(ref)
  if (!checked.success || checked.data.url || hostAnswers(checked.data.source)) return null
  const text = shippedText(checked.data)
  return text ? parseUrdfOnce(text) : null
}

/** A URL a robot may not fetch, and why. */
export class RobotAssetRefused extends Error {
  override name = 'RobotAssetRefused'
  constructor(
    readonly url: string,
    readonly reason: string,
  ) {
    super(`${redactRobotUrl(url)} is refused: ${reason}`)
  }
}

/**
 * A URL as diagnostics show it: without its query, fragment or credentials, so a signed URL's
 * token never reaches a log.
 */
export function redactRobotUrl(url: string): string {
  if (url.startsWith('data:')) return 'data:…'
  try {
    const parsed = new URL(url)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.href
  } catch {
    return url.split(/[?#]/)[0] ?? ''
  }
}

/**
 * Why the editor's asset policy refuses a URL, or null when it allows it: the rule the scene's own
 * asset fields are validated with (`AssetUrl`), so a description and its meshes reach only where
 * an item's model could.
 */
export function robotAssetRefusal(url: string): string | null {
  const checked = AssetUrl.safeParse(url)
  return checked.success
    ? null
    : `the asset policy refuses it (${checked.error.issues[0]?.message})`
}

const SCHEME = /^[a-z][a-z\d+.-]*:/i
// Resolves app-relative URLs the way a browser would on any page, then drops the origin again.
const APP_ORIGIN = 'https://app.invalid'

/** `path` against `base` (`new URL` semantics), and whether it stays where `stays` requires. */
function against(
  path: string,
  base: string,
  stays: (resolved: URL, base: URL) => boolean,
): { url: string } | null {
  try {
    const baseUrl = new URL(base, APP_ORIGIN)
    const resolved = new URL(path, baseUrl)
    if (!stays(resolved, baseUrl)) return null
    return {
      url:
        resolved.origin === APP_ORIGIN
          ? `${resolved.pathname}${resolved.search}${resolved.hash}`
          : resolved.href,
    }
  } catch {
    return null
  }
}

/**
 * Where a mesh path in a URDF points, or why it is not fetched: `package://<pkg>/<rel>` under that
 * package's root, and only under it once normalised (no root given: never guessed); a URL with a
 * scheme as written; a relative path against the URDF's URL, on the URDF's own origin (a URDF
 * handed as text has no folder). The result must also pass the editor's asset policy.
 */
export function locateRobotMesh(
  path: string,
  location: { url?: string; packages?: Record<string, string> },
): { url: string } | { reason: string } {
  const target = meshTarget(path, location)
  if ('reason' in target) return target
  const refusal = robotAssetRefusal(target.url)
  return refusal ? { reason: refusal } : target
}

function meshTarget(
  path: string,
  { url, packages }: { url?: string; packages?: Record<string, string> },
): { url: string } | { reason: string } {
  const packaged = /^package:\/\/([^/]+)\/?(.*)$/.exec(path)
  if (packaged) {
    const name = packaged[1]!
    const root = packages && Object.hasOwn(packages, name) ? packages[name] : undefined
    if (!root) return { reason: `no root is given for package ${name}` }
    return (
      against(packaged[2]!, `${root.replace(/\/+$/, '')}/`, (resolved, base) =>
        resolved.href.startsWith(base.href),
      ) ?? { reason: `it leaves the root of package ${name}` }
    )
  }
  if (SCHEME.test(path)) return { url: path }
  if (!url) return { reason: 'it is relative and the description has no URL' }
  return (
    against(
      path,
      url,
      (resolved, base) => resolved.protocol === base.protocol && resolved.host === base.host,
    ) ?? { reason: "it leaves the description's origin" }
  )
}

/** The URL a mesh path in a URDF names (see `locateRobotMesh`), or null when it is not fetched. */
export function resolveRobotMeshUrl(
  path: string,
  location: { url?: string; packages?: Record<string, string> },
): string | null {
  const target = locateRobotMesh(path, location)
  return 'url' in target ? target.url : null
}
