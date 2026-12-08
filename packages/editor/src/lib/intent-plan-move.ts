import {
  type AnyNode,
  defaultI18n,
  nodeRegistry,
  type PascalI18n,
  type PlanBindingSnapResult,
  resolvePlanBindingSnap,
} from '@pascal-app/core'
import useAlignmentGuides, { type PlanBindingSnapMarker } from '../store/use-alignment-guides'

export function formatPlanBindingSnapLabel(
  snap: PlanBindingSnapResult,
  i18n: PascalI18n = defaultI18n,
): string | undefined {
  if (snap.kind === 'unbind') {
    return i18n._({ id: 'editor.intent.unbindPreview', message: 'Unbind' })
  }
  const labels = snap.axes.map((axis) => axis.label.trim()).filter(Boolean)
  if (labels.length >= 2) {
    return i18n._({
      id: 'editor.intent.axesCrossingLabel',
      message: 'Axes {first} · {second}',
      values: { first: labels[0]!, second: labels[1]! },
    })
  }
  if (labels.length === 1) {
    return i18n._({
      id: 'editor.intent.axisLabel',
      message: 'Axis {label}',
      values: { label: labels[0]! },
    })
  }
  return undefined
}

export function planBindingSnapToMarker(
  snap: PlanBindingSnapResult,
  i18n: PascalI18n = defaultI18n,
): PlanBindingSnapMarker {
  return {
    point: snap.point,
    kind: snap.kind,
    datums: snap.datums,
    label: formatPlanBindingSnapLabel(snap, i18n),
    lines: snap.axes.map((axis) => ({
      from: axis.start,
      to: axis.end,
    })),
  }
}

/**
 * Resolves a plan-binding snap for any kind whose definition declares `intent.plan`.
 * Returns `null` when the kind does not opt into plan intent or an unbound node is off-axis.
 */
export function resolveIntentPlanMoveSnap({
  node,
  nodes,
  point,
  levelId,
  enabled,
}: {
  node: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  point: readonly [number, number]
  levelId?: string | null
  enabled: boolean
}): PlanBindingSnapResult | null {
  if (!nodeRegistry.get(node.type)?.intent?.plan) return null
  if (!enabled) {
    const existing = 'planBinding' in node ? node.planBinding : undefined
    if (!existing) return null
    return {
      point: [point[0], point[1]],
      datums: [],
      axes: [],
      planBinding: undefined,
      kind: 'unbind',
      willUnbind: true,
      distance: Number.POSITIVE_INFINITY,
    }
  }
  return resolvePlanBindingSnap({
    node,
    nodes,
    point,
    levelId,
  })
}

export function publishIntentPlanSnap(
  snap: PlanBindingSnapResult | null,
  i18n: PascalI18n = defaultI18n,
): void {
  if (!snap) {
    useAlignmentGuides.getState().setBindingSnap(null)
    return
  }
  useAlignmentGuides.getState().setBindingSnap(planBindingSnapToMarker(snap, i18n))
}

/**
 * Builds the `planBinding` portion of a move commit patch (zero dialogs):
 * - Snapped to 1 or 2 axes -> writes `planBinding`.
 * - Previously bound node dropped off-axis -> clears `planBinding` (`undefined`).
 * - Unbound node dropped off-axis -> returns `{}` (no binding written).
 */
export function buildIntentPlanCommitPatch(
  node: AnyNode,
  snap: PlanBindingSnapResult | null,
): Partial<AnyNode> {
  if (!nodeRegistry.get(node.type)?.intent?.plan) return {}
  if (snap?.planBinding) {
    return { planBinding: snap.planBinding } as Partial<AnyNode>
  }
  const hasExisting = 'planBinding' in node && node.planBinding !== undefined
  if (snap?.willUnbind || hasExisting) {
    return { planBinding: undefined } as Partial<AnyNode>
  }
  return {}
}
