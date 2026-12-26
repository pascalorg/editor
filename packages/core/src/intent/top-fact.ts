import { equal } from '../document/values'
import { surfaceHostOf } from '../registry/surface-host'
import type { Binding } from '../schema/intent'
import type { AnyNode } from '../schema/types'
import { heightParameter, type IntentGet, projectDerivedParts } from './derived'
import { topFollowOf } from './top-follow'

type Fields = Readonly<Record<string, unknown>>

/**
 * What a node's top is, whole: what it follows and the height and shape it has, by the fields that
 * its kind says make it up (`params.height`: one entry of a field). Restored together or not at all.
 */
export type TopFact = Fields

const read = (node: Fields, path: string): unknown => {
  const [field, entry] = path.split('.') as [string, string?]
  return entry ? (node[field] as Fields | undefined)?.[entry] : node[field]
}

const factAt = (node: AnyNode, paths: readonly string[]): TopFact =>
  Object.fromEntries(paths.map((path) => [path, read(node as unknown as Fields, path)]))

export function topFact(node: AnyNode, get: IntentGet): TopFact {
  const parameter = heightParameter(node, get)
  return factAt(
    node,
    surfaceHostOf(node)?.topFields ?? (parameter ? ['top', `params.${parameter}`] : []),
  )
}

/** The fields by which a person says what a top is: of one that follows something, not those it shows. */
export function chosenTopFields(node: Pick<AnyNode, 'type'>, follows: boolean): readonly string[] {
  const { topFields = [], topShown = [] } = surfaceHostOf(node as AnyNode) ?? {}
  return follows ? topFields.filter((field) => !topShown.includes(field)) : topFields
}

/** Whether nobody chose another top: one that follows is as high as what it follows makes it. */
export function sameTop(node: AnyNode, now: TopFact, then: TopFact, get: IntentGet): boolean {
  // A free value is authored. Only a link can have a derived value.
  if ((now.top && !(now.top as Binding).target) || (then.top && !(then.top as Binding).target))
    return equal(now, then)
  const [link, was] = [now.top, then.top].map((top) => projectDerivedParts('top', top, ['value']))
  const same = (path: string) => path === 'top' || equal(now[path], then[path])
  if (link && was) return equal(link, was) && chosenTopFields(node, true).every(same)
  // One that lost what it followed keeps the top it showed: that is nobody's choice either.
  if (link || (was && get((was as Binding).target))) return false
  return Object.keys(then).every(same)
}

/** A target can still exist after the surface it offered moved out of reach. */
export function lostTopTarget(
  node: AnyNode,
  link: Binding,
  get: IntentGet,
  nodes: () => Readonly<Record<string, AnyNode>>,
) {
  const target = get(link.target)
  if (!target) return true
  const follow = topFollowOf(node)
  return (
    !!follow &&
    (!follow.datum(node, target, link.feature ?? 'top') ||
      (link.feature === 'underside' && follow.roofHeight(node, target, nodes()) === null))
  )
}

/**
 * The top a history write leaves a node: as this step had it, or as it stands where somebody chose
 * another since the step.
 */
export function restoredTop(
  node: AnyNode,
  restored: TopFact,
  left: TopFact | undefined,
  get: IntentGet,
  current: () => Readonly<Record<string, AnyNode>>,
  source?: () => Readonly<Record<string, AnyNode>> | undefined,
): TopFact {
  const live = factAt(node, Object.keys(restored))
  const link = left?.top as Binding | undefined
  if (
    link?.target &&
    live.top &&
    !(live.top as Binding).target &&
    lostTopTarget(node, link, get, current)
  ) {
    const nodes = source?.()
    const was = nodes?.[node.id]
    if (
      nodes &&
      was &&
      equal(live.top, (topFollowOf(was)?.release(was, nodes) as { top?: unknown })?.top)
    )
      return restored
  }
  return left && !sameTop(node, live, left, get) ? live : restored
}

/** What gives a node this top, whole. */
export function topPatch(node: AnyNode, top: TopFact) {
  const data: Record<string, unknown> = {}
  const removeFields: string[] = []
  for (const [path, value] of Object.entries(top)) {
    const [field, entry] = path.split('.') as [string, string?]
    const current = (node as unknown as Fields)[field]
    const next = entry ? { ...(current as Fields), [entry]: value } : value
    if (equal(next, current)) continue
    if (next === undefined) removeFields.push(field)
    else data[field] = next
  }
  return { data, removeFields }
}
