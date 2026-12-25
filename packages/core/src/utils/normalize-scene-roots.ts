import { finishSteps } from '../ingress/steps'
import { ELEMENT_BASE_KINDS, isNativeConstruction } from '../schema/element-base-kinds'
import { isElementIn, isElementType } from '../schema/element-classes'

/** Preserve root order while removing invalid entries and recovering independent elements/types. */
export function normalizeSceneRoots<Id extends string>(
  nodes: Readonly<Record<string, unknown>>,
  rootNodeIds: readonly Id[],
): Id[] {
  return finishSteps(normalizeSceneRootSteps(nodes, rootNodeIds))
}

export function* normalizeSceneRootSteps<Id extends string>(
  nodes: Readonly<Record<string, unknown>>,
  rootNodeIds: readonly Id[],
  kinds = ELEMENT_BASE_KINDS,
): Generator<void, Id[]> {
  const independent = (node: { type?: string } | undefined) =>
    isElementType(node) || (isElementIn(node, kinds) && !isNativeConstruction(node))
  const nodeAt = (id: string) =>
    Object.hasOwn(nodes, id)
      ? (nodes[id] as { type?: string; parentId?: unknown } | undefined)
      : undefined
  const included = new Set<string>()
  const candidates: Id[] = []
  let hasSite = false
  for (const id of rootNodeIds) {
    yield
    const node = nodeAt(id)
    if (!node || node.parentId != null || included.has(id)) continue
    included.add(id)
    candidates.push(id)
    if (node.type === 'site') hasSite = true
  }
  const roots: Id[] = []
  for (const id of candidates) {
    yield
    const kind = nodeAt(id)?.type ?? ''
    if (!hasSite || kind === 'site' || independent(nodeAt(id))) roots.push(id)
  }
  const missing: Id[] = []
  for (const id in nodes) {
    yield
    const node = nodeAt(id)
    if (!included.has(id) && node?.parentId == null && independent(node)) missing.push(id as Id)
  }
  return roots.concat(missing.sort())
}
