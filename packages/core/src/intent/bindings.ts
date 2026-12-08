import { isElementNode } from '../schema/element-classes'
import type { Binding, PlanBinding } from '../schema/intent'
import type { AnyNode } from '../schema/types'

export type IntentFields = { base?: Binding; top?: Binding; planBinding?: PlanBinding }
export type BindingEntry = { path: string; binding: Binding; feature: string }
export function bindingEntries(node: unknown): BindingEntry[] {
  if (!isElementNode(node as { type?: unknown } | undefined)) return []
  const { base, top, planBinding } = node as IntentFields
  return [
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
  if (!entries.length) return []
  const keys = entries.map(({ binding, feature }) => targetKey(binding.target, feature))
  if ('containedIn' in node && node.containedIn) keys.push(targetKey(node.containedIn, 'frame'))
  else if (node.parentId) keys.push(targetKey(node.parentId, 'frame'))
  if ('typeId' in node && node.typeId) keys.push(targetKey(node.typeId, 'parameters'))
  if ('supportSlabId' in node && node.supportSlabId)
    keys.push(targetKey(node.supportSlabId, 'support'))
  return keys
}
