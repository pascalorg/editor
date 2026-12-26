import {
  type AnyNode,
  type AnyNodeId,
  type HandleEditPlan,
  type ParametricDescriptor,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { acceptPreview, editByHand } from '../../../lib/edit-consent'
import { nodeWith, patchWith } from '../../../lib/node-with'

export type ReducedFieldValue<T = unknown> =
  | { kind: 'same'; value: T }
  | { kind: 'mixed' }

const MIXED: { kind: 'mixed' } = { kind: 'mixed' }

function fieldValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    return a.every((value, i) => Object.is(value, b[i]))
  }
  return false
}

/**
 * The value every node holds for `key`, or mixed. `fallback` is what a node
 * that omits the key shows (the field's default), so an absent value and an
 * explicit default read as the same.
 */
export function reduceFieldValue(
  nodeIds: readonly string[],
  key: string,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  fallback?: unknown,
): ReducedFieldValue {
  let seen = false
  let shared: unknown
  for (const id of nodeIds) {
    const node = nodes[id]
    if (!node) continue
    const value = (node as Record<string, unknown>)[key] ?? fallback
    if (!seen) {
      seen = true
      shared = value
      continue
    }
    if (!fieldValuesEqual(shared, value)) return MIXED
  }
  if (!seen) return MIXED
  return { kind: 'same', value: shared }
}

export type HeightBoundMode = 'storey' | 'custom'

export function reduceHeightBoundMode(
  nodeIds: readonly string[],
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): ReducedFieldValue<HeightBoundMode> {
  let seen = false
  let shared: HeightBoundMode | undefined
  for (const id of nodeIds) {
    const node = nodes[id]
    if (!node) continue
    const mode: HeightBoundMode = (node as { height?: number }).height == null ? 'storey' : 'custom'
    if (!seen) {
      seen = true
      shared = mode
      continue
    }
    if (mode !== shared) return MIXED
  }
  if (!seen || !shared) return MIXED
  return { kind: 'same', value: shared }
}

export function fieldVisibleForAll(
  nodeIds: readonly string[],
  visibleIf: ((node: AnyNode) => boolean) | undefined,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): boolean {
  if (!visibleIf) return true
  for (const id of nodeIds) {
    const node = nodes[id]
    if (!node || !visibleIf(node)) return false
  }
  return true
}

/** The selected nodes a field edits: every one, unless it names those it `appliesTo`. */
export function fieldTargetIds<T extends string>(
  nodeIds: readonly T[],
  appliesTo: ((node: AnyNode) => boolean) | undefined,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): T[] {
  if (!appliesTo) return [...nodeIds]
  return nodeIds.filter((id) => {
    const node = nodes[id]
    return node ? appliesTo(node) : false
  })
}

export function firstNumericFieldValue(
  nodeIds: readonly string[],
  key: string,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  fallback = 0,
): number {
  for (const id of nodeIds) {
    const node = nodes[id]
    const value = node ? (node as Record<string, unknown>)[key] : undefined
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return fallback
}

export function firstVec3FieldValue(
  nodeIds: readonly string[],
  key: string,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): [number, number, number] {
  for (const id of nodeIds) {
    const node = nodes[id]
    const value = node ? (node as Record<string, unknown>)[key] : undefined
    if (Array.isArray(value) && value.length >= 3) {
      return [Number(value[0]) || 0, Number(value[1]) || 0, Number(value[2]) || 0]
    }
  }
  return [0, 0, 0]
}

export function buildMultiNodePatches(
  nodeIds: readonly AnyNodeId[],
  patchFor: (node: AnyNode) => Partial<AnyNode>,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  parametrics?: Pick<ParametricDescriptor<AnyNode>, 'derive' | 'reconcile'>,
): Array<{ id: AnyNodeId; data: Partial<AnyNode> }> {
  const updates: Array<{ id: AnyNodeId; data: Partial<AnyNode> }> = []
  const followUps: Array<{ id: AnyNodeId; data: Partial<AnyNode> }> = []
  for (const id of nodeIds) {
    const node = nodes[id]
    if (!node) continue
    let patch = patchFor(node)
    if (Object.keys(patch).length === 0) continue
    if (parametrics?.derive) {
      const next = nodeWith(node, patch)
      patch = patchWith(patch, parametrics.derive(next, patch, node, nodes))
    }
    updates.push({ id, data: patch })
  }
  if (parametrics?.reconcile) {
    const proposed = { ...nodes }
    for (const { id, data } of updates) proposed[id] = nodeWith(nodes[id], data)
    for (const { id } of updates) {
      followUps.push(...parametrics.reconcile(nodes[id]!, proposed[id]!, proposed))
    }
  }
  return [...updates, ...followUps]
}

/**
 * Shows fields on nodes without writing them; false when they may not be (`acceptPreview`). `plan`
 * is the edit they are of, where one is planned.
 */
export function previewMultiNodeFields(
  entries: ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>,
  plan?: HandleEditPlan | null,
): boolean {
  if (entries.length === 0) return true
  const update = entries.map(([id, data]) => ({ id, data }))
  if (!acceptPreview(update, plan)) return false
  useLiveNodeOverrides.getState().setMany(entries)
  const scene = useScene.getState()
  for (const [id] of entries) scene.markDirty(id)
  return true
}

export function commitMultiNodeFields(
  nodeIds: readonly AnyNodeId[],
  patchFor: (node: AnyNode) => Partial<AnyNode>,
  parametrics?: Pick<ParametricDescriptor<AnyNode>, 'derive' | 'reconcile'>,
): void {
  const scene = useScene.getState()
  const patches = buildMultiNodePatches(nodeIds, patchFor, scene.nodes, parametrics)
  const keys = new Set<string>()
  for (const patch of patches) {
    for (const key of Object.keys(patch.data)) keys.add(key)
  }
  const live = useLiveNodeOverrides.getState()
  const keyList = [...keys]
  for (const id of nodeIds) {
    if (keyList.length > 0) live.clearFields(id, keyList)
    scene.markDirty(id)
  }
  editByHand(patches)
}
