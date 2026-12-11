import { isElementNode } from '../schema/element-classes'
import type { Binding, PlanBinding, SurfaceBinding } from '../schema/intent'
import type { ColumnNode } from '../schema/nodes/column'
import type { ElementLike } from '../schema/nodes/element'
import type { ShelfNode } from '../schema/nodes/shelf'
import type { WallNode } from '../schema/nodes/wall'
import type { AnyNode } from '../schema/types'

// Unbound legacy walls keep their existing dirty-mark path.
export function supportsIntent(
  node: unknown,
): node is
  | ElementLike
  | ColumnNode
  | WallNode
  | ShelfNode
  | (AnyNode & { surfaceBinding: SurfaceBinding; surfaceRotation?: number }) {
  return (
    (!!node && typeof node === 'object' && 'surfaceBinding' in node) ||
    isElementNode(node as { type?: unknown } | undefined) ||
    (node as { type?: unknown } | null | undefined)?.type === 'column' ||
    (node as { type?: unknown } | null | undefined)?.type === 'shelf' ||
    ((node as { type?: unknown } | null | undefined)?.type === 'wall' &&
      (node as WallNode).top !== undefined)
  )
}

export type IntentFields = {
  base?: Binding
  top?: Binding
  planBinding?: PlanBinding
  surfaceBinding?: SurfaceBinding
}
export type BindingEntry = { path: string; binding: Binding; feature: string }
export function bindingEntries(node: unknown): BindingEntry[] {
  if (!supportsIntent(node)) return []
  const planBinding = 'planBinding' in node ? node.planBinding : undefined
  const base = isElementNode(node) ? node.base : undefined
  const top = isElementNode(node) || node.type === 'wall' ? node.top : undefined
  const surface = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  return [
    ...(surface ? [{ path: 'surfaceBinding', binding: surface, feature: surface.feature }] : []),
    ...(base ? [{ path: 'base', binding: base, feature: base.feature ?? 'elevation' }] : []),
    ...(top ? [{ path: 'top', binding: top, feature: top.feature ?? 'top' }] : []),
    ...(planBinding
      ? [
          ...(planBinding.primary
            ? [
                {
                  path: 'planBinding.primary',
                  binding: planBinding.primary,
                  feature: planBinding.primary.feature ?? 'axis',
                },
              ]
            : []),
          ...(planBinding.secondary
            ? [
                {
                  path: 'planBinding.secondary',
                  binding: planBinding.secondary,
                  feature: planBinding.secondary.feature ?? 'axis',
                },
              ]
            : []),
        ]
      : []),
  ]
}
export const targetKey = (id: string, feature: string) => `${id}#${feature}`

/** Frame and type dependencies belong to the same index as explicit datum references. */
export function intentDependencies(node: AnyNode): string[] {
  const entries = bindingEntries(node)
  const keys = entries.map(({ binding, feature, path }) =>
    targetKey(binding.target, path === 'surfaceBinding' ? '*' : feature),
  )
  // Display membership follows the level's lifetime through the same deletion index.
  if ('showOnLevels' in node)
    for (const id of node.showOnLevels ?? []) keys.push(targetKey(id, 'elevation'))
  if (!keys.length) return []
  if ('containedIn' in node && node.containedIn) keys.push(targetKey(node.containedIn, 'frame'))
  else if (node.parentId) keys.push(targetKey(node.parentId, 'frame'))
  if ('typeId' in node && node.typeId) keys.push(targetKey(node.typeId, 'parameters'))
  if ('supportSlabId' in node && node.supportSlabId)
    keys.push(targetKey(node.supportSlabId, 'support'))
  return keys
}
