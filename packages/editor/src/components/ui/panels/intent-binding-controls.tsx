'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type Binding,
  buildBindTopPatch,
  buildPlanBindingEdit,
  buildTopHeightEdit,
  buildUnbindBasePatch,
  buildUnbindPlanPatch,
  buildUnbindTopPatch,
  collectAxisDatums,
  collectVerticalDatums,
  derivedParts,
  formatLinearMeasurement,
  formatNumber,
  getIntentTopConfig,
  getNodeIntentBaseElevation,
  getNodeIntentCurrentHeight,
  getNodeIntentHeightRange,
  getNodeTopBinding,
  type LinearUnit,
  MIN_AXIS_SINE,
  nodeRegistry,
  type PascalI18n,
  type PlanBinding,
  resolveIntent,
  type SnapDatum,
  topFollowOf,
  useLiveNodeOverrides,
  useLocale,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Popover, PopoverContent, PopoverTrigger } from '@pascal-app/viewer/ui'
import { Check, ChevronDown, RotateCcw, Unlink } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { editByHand } from '../../../lib/edit-consent'
import { formatVerticalDatumLabel } from '../../../lib/intent-top-handle'
import { nodeWith, patchWith } from '../../../lib/node-with'
import { cn } from '../../../lib/utils'
import { PanelSection } from '../controls/panel-section'
import { SliderControl } from '../controls/slider-control'
import { previewMultiNodeFields } from './multi-field-value'

function round6(value: number): number {
  const rounded = Math.round(value * 1e6) / 1e6
  return Object.is(rounded, -0) ? 0 : rounded
}

function formatOffsetMagnitude(
  meters: number,
  unit: LinearUnit,
  metricNotation: 'meters' | 'millimeters',
  locale: string,
): string {
  const abs = Math.abs(meters)
  if (unit === 'imperial') return formatLinearMeasurement(abs, 'imperial')
  if (metricNotation === 'millimeters') {
    return `${formatNumber(Math.round(abs * 1000), { locale, min: 0, max: 0 })} mm`
  }
  return `${formatNumber(abs, { locale, min: 2, max: 2 })} m`
}

export function formatIntentDatumChip({
  targetNode,
  feature,
  offset,
  unit,
  metricNotation = 'meters',
  i18n,
  locale,
}: {
  targetNode: AnyNode | undefined
  feature: string
  offset: number
  unit: LinearUnit
  metricNotation?: 'meters' | 'millimeters'
  i18n: PascalI18n
  locale: string
}): string {
  const datumLabel =
    targetNode?.type === 'structural-grid'
      ? i18n._({
          id: 'editor.intent.axisLabel',
          message: 'Axis {label}',
          values: { label: targetNode.label },
        })
      : targetNode
        ? formatVerticalDatumLabel(targetNode, feature, i18n, locale)
        : i18n._({ id: 'editor.intent.missingDatum', message: 'Missing datum' })
  if (Math.abs(offset) <= 1e-4) return datumLabel
  const formattedOffset = formatOffsetMagnitude(offset, unit, metricNotation, locale)
  return offset > 0
    ? i18n._({
        id: 'editor.intent.datumPlusOffset',
        message: '{datum} + {offset}',
        values: { datum: datumLabel, offset: formattedOffset },
      })
    : i18n._({
        id: 'editor.intent.datumMinusOffset',
        message: '{datum} - {offset}',
        values: { datum: datumLabel, offset: formattedOffset },
      })
}

export type IntentDatumOption = {
  target: string
  feature: string
  label: string
  active: boolean
}

const PLAIN_CHIP =
  'inline-flex max-w-full items-center gap-1 rounded-full bg-black/5 px-2.5 py-0.5 font-medium text-[11px] text-muted-foreground transition-colors hover:bg-black/10 hover:text-foreground dark:bg-white/8 dark:hover:bg-white/15'
const BOUND_CHIP =
  'inline-flex max-w-full items-center gap-1 rounded-full bg-indigo-500/12 px-2.5 py-0.5 font-medium text-[11px] text-indigo-700 transition-colors hover:bg-indigo-500/20 dark:bg-indigo-400/15 dark:text-indigo-200 dark:hover:bg-indigo-400/25'

export function IntentDatumChip({
  slot,
  label,
  options,
  onSelect,
  onUnbind,
  unbindLabel,
  reset,
}: {
  slot: string
  label: string
  options: readonly IntentDatumOption[]
  onSelect: (datum: SnapDatum) => void
  /** Absent while nothing is attached: the chip then offers what there is to attach to. */
  onUnbind?: () => void
  unbindLabel?: string
  reset?: { label: string; onSelect: () => void }
}) {
  const i18n = usePascalI18n()
  const [open, setOpen] = useState(false)

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger asChild>
        <button
          className={onUnbind ? BOUND_CHIP : PLAIN_CHIP}
          data-intent-attach={onUnbind ? undefined : slot}
          data-intent-chip={onUnbind ? slot : undefined}
          type="button"
        >
          <span className="truncate">{label}</span>
          <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56 p-1.5" side="left" sideOffset={8}>
        <div className="flex flex-col gap-0.5" role="menu">
          {options.map((option) => (
            <button
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-full px-2.5 py-1.5 text-left text-xs transition-colors',
                option.active
                  ? 'bg-indigo-500/15 font-medium text-indigo-700 dark:bg-indigo-400/20 dark:text-indigo-200'
                  : 'text-muted-foreground hover:bg-black/6 hover:text-foreground dark:hover:bg-white/10',
              )}
              data-intent-datum={`${option.target}#${option.feature}`}
              key={`${option.target}#${option.feature}`}
              onClick={() => {
                onSelect({ target: option.target, feature: option.feature })
                setOpen(false)
              }}
              role="menuitem"
              type="button"
            >
              <span className="truncate">{option.label}</span>
              {option.active ? <Check className="h-3 w-3 shrink-0" /> : null}
            </button>
          ))}
          {onUnbind ? <div className="my-1 h-px bg-border/60" /> : null}
          {reset ? (
            <button
              className="flex w-full items-center gap-2 rounded-full px-2.5 py-1.5 text-left text-muted-foreground text-xs transition-colors hover:bg-black/6 hover:text-foreground dark:hover:bg-white/10"
              data-intent-reset={slot}
              onClick={() => {
                reset.onSelect()
                setOpen(false)
              }}
              role="menuitem"
              type="button"
            >
              <RotateCcw className="h-3 w-3 shrink-0" />
              <span>{reset.label}</span>
            </button>
          ) : null}
          {onUnbind ? (
            <button
              className="flex w-full items-center gap-2 rounded-full px-2.5 py-1.5 text-left text-muted-foreground text-xs transition-colors hover:bg-black/6 hover:text-foreground dark:hover:bg-white/10"
              data-intent-unbind={slot}
              onClick={() => {
                onUnbind()
                setOpen(false)
              }}
              role="menuitem"
              type="button"
            >
              <Unlink className="h-3 w-3 shrink-0" />
              <span>{unbindLabel ?? i18n._({ id: 'editor.intent.unbind', message: 'Unbind' })}</span>
            </button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function previewPatchWithTopValue(
  node: AnyNode,
  patch: Partial<AnyNode>,
  baseElevation: number,
  heightValue: number,
): Partial<AnyNode> {
  const top = (patch as { top?: Binding }).top
  if (!top || !derivedParts(node).top) return patch
  return patchWith(patch, { top: { ...top, value: round6(baseElevation + heightValue) } })
}

export interface IntentHeightRowProps {
  nodeId: AnyNodeId
  label?: string
  resolvedHeight?: number
  baseElevation?: number
  onPreview?: (patch: Partial<AnyNode>) => void
  onCommit?: (patch?: Partial<AnyNode>) => void
  onCancel?: () => void
  onUpdate?: (patch: Partial<AnyNode>) => void
  onUnboundPreview?: (height: number) => void
  onUnboundCommit?: (height: number) => void
  className?: string
}

/**
 * Shared Height row generated from `def.intent.top` metadata for any kind.
 *
 * - Default (unbound, at kind default): renders one plain `SliderControl` with zero chips or extra rows.
 * - Unbound with a definition-declared reset (e.g. custom-height wall -> "Follows level"): renders the
 *   same single `SliderControl` with an inline rounded-full reset button.
 * - Bound (`node.top` set): renders the same single `SliderControl` with a datum chip
 *   ("Level 3 top + 0.20 m"), registry-driven datum menu, Unbind action (freezing the resolved
 *   height exactly), offset editing, and physical-limit clamp feedback.
 */
export function IntentHeightRow({
  nodeId,
  label,
  resolvedHeight,
  baseElevation,
  onPreview,
  onCommit,
  onCancel,
  onUpdate,
  onUnboundPreview,
  onUnboundCommit,
  className,
}: IntentHeightRowProps) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const nodes = useScene((s) => s.nodes)
  const sceneNode = nodes[nodeId]
  const liveOverride = useLiveNodeOverrides((s) => s.get(nodeId))
  const node = useMemo<AnyNode | undefined>(() => {
    if (!sceneNode) return undefined
    if (!liveOverride || Object.keys(liveOverride).length === 0) return sceneNode
    return nodeWith(sceneNode, liveOverride)
  }, [sceneNode, liveOverride])

  const [clampLimit, setClampLimit] = useState<'min' | 'max' | null>(null)
  useEffect(() => {
    setClampLimit(null)
  }, [nodeId])

  const ownPreviewKeysRef = useRef<string[]>([])
  const clearOwnPreview = useCallback(() => {
    if (ownPreviewKeysRef.current.length === 0) return
    useLiveNodeOverrides.getState().clearFields(nodeId, ownPreviewKeysRef.current)
    ownPreviewKeysRef.current = []
    useScene.getState().markDirty(nodeId)
  }, [nodeId])
  useEffect(() => clearOwnPreview, [clearOwnPreview])

  const publishPreview = useCallback(
    (patch: Partial<AnyNode>) => {
      if (onPreview) {
        onPreview(patch)
        return
      }
      if (!previewMultiNodeFields([[nodeId, patch]])) return
      const keys = Object.keys(patch)
      ownPreviewKeysRef.current = [...new Set([...ownPreviewKeysRef.current, ...keys])]
    },
    [onPreview, nodeId],
  )

  const handleCancel = useCallback(() => {
    clearOwnPreview()
    onCancel?.()
  }, [clearOwnPreview, onCancel])

  const effectiveBase = useMemo(
    () => (node ? (baseElevation ?? getNodeIntentBaseElevation(node, nodes)) : 0),
    [node, nodes, baseElevation],
  )
  const effectiveHeight = useMemo(
    () => (resolvedHeight ?? (node ? getNodeIntentCurrentHeight(node, nodes) : 0)),
    [resolvedHeight, node, nodes],
  )
  const range = useMemo(
    () =>
      node
        ? getNodeIntentHeightRange(node, nodes, { surface: 'inspector' })
        : { min: 0.1, max: 1000 },
    [node, nodes],
  )

  const heightText = node
    ? getIntentTopConfig(node)?.heightText?.(node, nodes, (meters) =>
        formatLinearMeasurement(meters, unit, metricNotation),
      )
    : null

  const top = sceneNode ? getNodeTopBinding(sceneNode) : undefined
  const resetAction = useMemo(() => {
    if (!sceneNode) return null
    return getIntentTopConfig(sceneNode)?.resetToDefault?.(sceneNode, nodes) ?? null
  }, [sceneNode, nodes])

  const datumOptions = useMemo<IntentDatumOption[]>(() => {
    if (!sceneNode) return []
    const datums = collectVerticalDatums(nodes, sceneNode.id, { forField: 'top' })
    return datums
      .filter((datum) => datum.localElevation - effectiveBase >= range.min - 1e-6)
      .map((datum) => ({
        target: datum.target,
        feature: datum.feature,
        label: formatVerticalDatumLabel(datum.targetNode, datum.feature, i18n, locale),
        active: Boolean(
          top && datum.target === top.target && datum.feature === (top.feature ?? 'top'),
        ),
      }))
  }, [sceneNode, top, nodes, effectiveBase, range.min, i18n, locale])

  const applyCommit = useCallback(
    (patch: Partial<AnyNode>) => {
      clearOwnPreview()
      if (onUpdate) onUpdate(patch)
      else editByHand([{ id: nodeId, data: patch }])
    },
    [clearOwnPreview, onUpdate, nodeId],
  )

  const handleChange = useCallback(
    (nextHeight: number) => {
      const liveNodes = useScene.getState().nodes
      const liveNode = liveNodes[nodeId]
      if (!liveNode) return
      const liveBase = baseElevation ?? getNodeIntentBaseElevation(liveNode, liveNodes)
      const isBound = getNodeTopBinding(liveNode) !== undefined
      if (!isBound && onUnboundPreview) {
        onUnboundPreview(nextHeight)
        return
      }
      const edit = buildTopHeightEdit({
        node: liveNode,
        nodes: liveNodes,
        requestedHeight: nextHeight,
        baseElevation: liveBase,
      })
      if (edit.clamped) setClampLimit(edit.clampedLimit)
      publishPreview(previewPatchWithTopValue(liveNode,edit.patch,liveBase,edit.value))
    },
    [nodeId, baseElevation, onUnboundPreview, publishPreview],
  )

  const handleCommit = useCallback(
    (finalHeight: number) => {
      const liveNodes = useScene.getState().nodes
      const liveNode = liveNodes[nodeId]
      if (!liveNode) return
      const liveBase = baseElevation ?? getNodeIntentBaseElevation(liveNode, liveNodes)
      const isBound = getNodeTopBinding(liveNode) !== undefined
      if (!isBound && onUnboundCommit) {
        onUnboundCommit(finalHeight)
        return
      }
      const edit = buildTopHeightEdit({
        node: liveNode,
        nodes: liveNodes,
        requestedHeight: finalHeight,
        baseElevation: liveBase,
      })
      if (edit.clamped) setClampLimit(edit.clampedLimit)
      if (onCommit) {
        clearOwnPreview()
        onCommit(edit.patch)
      } else {
        applyCommit(edit.patch)
      }
    },
    [nodeId, baseElevation, onCommit, onUnboundCommit, clearOwnPreview, applyCommit],
  )

  const handleSelectDatum = useCallback(
    (datum: SnapDatum) => {
      const liveNodes = useScene.getState().nodes
      const liveNode = liveNodes[nodeId]
      if (!liveNode) return
      const liveBase = baseElevation ?? getNodeIntentBaseElevation(liveNode, liveNodes)
      const patch = buildBindTopPatch({
        node: liveNode,
        nodes: liveNodes,
        datum,
        baseElevation: liveBase,
      })
      if (!patch) return
      setClampLimit(null)
      applyCommit(patch)
    },
    [nodeId, baseElevation, applyCommit],
  )

  const handleUnbind = useCallback(() => {
    const liveNodes = useScene.getState().nodes
    const liveNode = liveNodes[nodeId]
    if (!liveNode) return
    setClampLimit(null)
    const liveHeight = resolvedHeight ?? getNodeIntentCurrentHeight(liveNode, liveNodes)
    const patch = buildUnbindTopPatch({
      node: liveNode,
      nodes: liveNodes,
      resolvedHeight: liveHeight,
    })
    applyCommit(patch)
  }, [nodeId, resolvedHeight, applyCommit])

  const handleClamp = useCallback(
    (info: { requested: number; clamped: number; limit: 'min' | 'max' } | null) => {
      setClampLimit(info?.limit ?? null)
    },
    [],
  )

  if (!sceneNode) return null

  const clampMessage =
    clampLimit === 'min'
      ? i18n._({
          id: 'editor.intent.clampedMin',
          message: 'Clamped to minimum {value}',
          values: { value: formatOffsetMagnitude(range.min, unit, metricNotation, locale) },
        })
      : clampLimit === 'max'
        ? i18n._({
            id: 'editor.intent.clampedMax',
            message: 'Clamped to maximum {value}',
            values: { value: formatOffsetMagnitude(range.max, unit, metricNotation, locale) },
          })
        : null

  const topFeature = top?.feature ?? 'top'
  const reset = resetAction && {
    label: i18n._(resetAction.label),
    onSelect: () => {
      setClampLimit(null)
      applyCommit(resetAction.patch)
    },
  }
  const offers = top
    ? []
    : datumOptions.filter(({ target, feature }) => {
        const candidate = nodes[target as AnyNodeId]
        return (
          candidate &&
          topFollowOf(sceneNode)?.datum(sceneNode, candidate, feature) === 'offer'
        )
      })
  const chip = top ? (
    <IntentDatumChip
      label={formatIntentDatumChip({
        targetNode: nodes[top.target as AnyNodeId],
        feature: topFeature,
        offset: top.offset,
        unit,
        metricNotation,
        i18n,
        locale,
      })}
      onSelect={handleSelectDatum}
      onUnbind={handleUnbind}
      options={datumOptions}
      reset={reset || undefined}
      slot="top"
      unbindLabel={
        topFeature === 'underside'
          ? i18n._({ id: 'editor.intent.detach', message: 'Detach' })
          : undefined
      }
    />
  ) : offers.length || reset ? (
    <span className="inline-flex max-w-full items-center gap-1">
      {offers.length ? (
        <IntentDatumChip
          label={i18n._({ id: 'editor.intent.followRoof', message: 'Follow a roof…' })}
          onSelect={handleSelectDatum}
          options={offers}
          slot="top"
        />
      ) : null}
      {reset ? (
        <button
          className={PLAIN_CHIP}
          data-intent-reset="top"
          onClick={reset.onSelect}
          type="button"
        >
          <RotateCcw className="h-3 w-3 shrink-0 opacity-70" />
          <span className="truncate">{reset.label}</span>
        </button>
      ) : null}
    </span>
  ) : undefined

  return (
    <SliderControl
      chip={chip}
      clampMessage={clampMessage}
      className={className}
      label={label ?? i18n._({ id: 'editor.intent.height', message: 'Height' })}
      max={range.max}
      min={range.min}
      onCancel={handleCancel}
      onChange={handleChange}
      onClamp={handleClamp}
      onCommit={handleCommit}
      precision={2}
      previewWhileTyping={!top}
      restoreOnCommit={false}
      step={0.1}
      unit="m"
      value={effectiveHeight}
      valueText={heightText ? i18n._(heightText) : undefined}
    />
  )
}

/**
 * Generated height row injected into a matching `<PanelSection sectionId="...">`
 * for any custom-panel kind whose `def.intent.top` declares `inspectorSection`.
 */
export function IntentSectionTopRow({
  nodeId,
  sectionId,
  topHandledByParametrics = false,
}: {
  nodeId: AnyNodeId | null
  sectionId: string
  topHandledByParametrics?: boolean
}) {
  const node = useScene((s) => (nodeId ? s.nodes[nodeId] : undefined))
  if (!nodeId || topHandledByParametrics || !node) return null
  const topConfig = getIntentTopConfig(node)
  if (!topConfig || topConfig.inspectorSection !== sectionId) return null
  if (topConfig.showInspectorRow && !topConfig.showInspectorRow(node)) return null
  return <IntentHeightRow nodeId={nodeId} />
}

let nextBindingPreviewOwner = 0

/**
 * Resolves a candidate base or plan binding patch without writing the scene
 * store, publishing rigid transforms and live overrides to the transient channel.
 */
function publishIntentBindingPreview(
  owner: string,
  nodeId: AnyNodeId,
  patch: Partial<AnyNode>,
): boolean {
  const doc = useScene.document
  const current = doc.get(nodeId)
  if (!current) return false
  const candidate = nodeWith(current, patch)
  let resolvedPatch: Record<string, unknown> = { ...(patch as Record<string, unknown>) }
  try {
    const patches = resolveIntent(
      {
        get: (id) => (id === nodeId ? candidate : doc.get(id as AnyNodeId)),
        ids: () => [nodeId],
        byKind: (type) => doc.byKind(type),
        followers: () => [],
      },
      [nodeId],
    )
    const own = patches.find((entry) => entry.id === nodeId)
    if (own) {
      resolvedPatch = { ...resolvedPatch, ...(own.data as Record<string, unknown>) }
    }
  } catch {
    return false
  }
  const nextPosition = Array.isArray(resolvedPatch.position)
    ? (resolvedPatch.position as [number, number, number])
    : undefined
  const deforms = 'params' in resolvedPatch || 'height' in resolvedPatch
  const rawRotation = 'rotation' in current ? current.rotation : 0
  const yaw = Array.isArray(rawRotation)
    ? (rawRotation[1] ?? 0)
    : typeof rawRotation === 'number'
      ? rawRotation
      : 0
  doc.transient.publish(
    owner,
    {
      overrides: { [nodeId]: resolvedPatch },
      ...(nextPosition && !deforms
        ? { transforms: { [nodeId]: { position: nextPosition, rotation: yaw } } }
        : {}),
    },
    { transfer: true },
  )
  if (deforms) useScene.getState().markDirty(nodeId)
  return deforms
}

/**
 * Generated inspector sections rendered inside `PanelWrapper` for any single selected node
 * whose `def.intent` declares `top`, `base`, or `plan` — visible ONLY when a binding (or
 * custom-default reset) is active and not already hosted in a field or matching section.
 */
export function IntentActiveBindingsSection({
  nodeIds,
  topHandledByParametrics = false,
}: {
  nodeIds: readonly AnyNodeId[]
  topHandledByParametrics?: boolean
}) {
  const i18n = usePascalI18n()
  const locale = useLocale()
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const selectedId = nodeIds.length === 1 ? nodeIds[0] : undefined
  const nodes = useScene((s) => s.nodes)
  const node = selectedId ? nodes[selectedId] : undefined
  const def = node ? nodeRegistry.forNode(node) : undefined
  const liveOverride = useLiveNodeOverrides((s) => (selectedId ? s.get(selectedId) : undefined))

  const previewOwnerRef = useRef<string | null>(null)
  const deformedPreviewNodeRef = useRef<AnyNodeId | null>(null)
  const getPreviewOwner = useCallback(() => {
    previewOwnerRef.current ??= `intent-binding-preview:${++nextBindingPreviewOwner}`
    return previewOwnerRef.current
  }, [])
  const clearBindingPreview = useCallback(() => {
    if (previewOwnerRef.current) {
      useScene.document.transient.clear(previewOwnerRef.current)
    }
    if (deformedPreviewNodeRef.current) {
      const id = deformedPreviewNodeRef.current
      deformedPreviewNodeRef.current = null
      if (useScene.getState().nodes[id]) useScene.getState().markDirty(id)
    }
  }, [])
  useEffect(() => clearBindingPreview, [clearBindingPreview, selectedId])

  const previewBindingPatch = useCallback(
    (targetId: AnyNodeId, patch: Partial<AnyNode>) => {
      const deformed = publishIntentBindingPreview(getPreviewOwner(), targetId, patch)
      if (deformed) deformedPreviewNodeRef.current = targetId
    },
    [getPreviewOwner],
  )
  const commitBindingPatch = useCallback(
    (targetId: AnyNodeId, patch: Partial<AnyNode>) => {
      clearBindingPreview()
      editByHand([{ id: targetId, data: patch }])
    },
    [clearBindingPreview],
  )

  const topConfig = node ? getIntentTopConfig(node) : null
  const topBinding = node && topConfig ? getNodeTopBinding(node) : undefined
  const topReset = node && topConfig && !topBinding ? topConfig.resetToDefault?.(node, nodes) : null
  const showFallbackTopSection = Boolean(
    node &&
      topConfig &&
      !topHandledByParametrics &&
      !topConfig.inspectorSection &&
      (!topConfig.showInspectorRow || topConfig.showInspectorRow(node)) &&
      (topBinding || topReset),
  )

  const baseBinding =
    node && def?.intent?.base && 'base' in node
      ? ((node as { base?: Binding }).base ?? undefined)
      : undefined
  const planBinding =
    node && def?.intent?.plan && 'planBinding' in node ? node.planBinding : undefined

  const baseDatumOptions = useMemo<IntentDatumOption[]>(() => {
    if (!(node && baseBinding)) return []
    return collectVerticalDatums(nodes, node.id, { forField: 'base' }).map((datum) => ({
      target: datum.target,
      feature: datum.feature,
      label: formatVerticalDatumLabel(datum.targetNode, datum.feature, i18n, locale),
      active:
        datum.target === baseBinding.target && datum.feature === (baseBinding.feature ?? 'elevation'),
    }))
  }, [node, baseBinding, nodes, i18n, locale])

  const axisDatums = useMemo(
    () => (node && planBinding ? collectAxisDatums(nodes, node.id) : []),
    [node, planBinding, nodes],
  )

  if (!(node && def?.intent && (showFallbackTopSection || baseBinding || planBinding))) return null

  const axisOptionsFor = (currentTarget: string, otherTarget?: string): IntentDatumOption[] => {
    const otherAxis = otherTarget
      ? axisDatums.find((entry) => entry.target === otherTarget)?.axis
      : undefined
    return axisDatums
      .filter((entry) => {
        if (entry.target === otherTarget) return false
        if (!otherAxis) return true
        const det = entry.axis.n[0] * otherAxis.n[1] - entry.axis.n[1] * otherAxis.n[0]
        return Math.abs(det) >= MIN_AXIS_SINE
      })
      .map((entry) => ({
        target: entry.target,
        feature: 'axis',
        label: i18n._({
          id: 'editor.intent.axisLabel',
          message: 'Axis {label}',
          values: { label: entry.node.label },
        }),
        active: entry.target === currentTarget,
      }))
  }

  const shownBaseBinding = (liveOverride?.base as Binding | undefined) ?? baseBinding
  const shownPlanBinding = (liveOverride?.planBinding as PlanBinding | undefined) ?? planBinding

  return (
    <>
      {showFallbackTopSection ? (
        <PanelSection title={i18n._({ id: 'editor.intent.topBinding', message: 'Top binding' })}>
          <IntentHeightRow nodeId={node.id} />
        </PanelSection>
      ) : null}

      {baseBinding ? (
        <PanelSection title={i18n._({ id: 'editor.intent.baseBinding', message: 'Base binding' })}>
          <SliderControl
            chip={
              <IntentDatumChip
                label={formatIntentDatumChip({
                  targetNode: nodes[(shownBaseBinding ?? baseBinding).target as AnyNodeId],
                  feature: (shownBaseBinding ?? baseBinding).feature ?? 'elevation',
                  offset: (shownBaseBinding ?? baseBinding).offset,
                  unit,
                  metricNotation,
                  i18n,
                  locale,
                })}
                onSelect={(datum) =>
                  commitBindingPatch(node.id, {
                    base: { target: datum.target, feature: datum.feature, offset: baseBinding.offset },
                  } as Partial<AnyNode>)
                }
                onUnbind={() =>
                  commitBindingPatch(
                    node.id,
                    buildUnbindBasePatch(
                      node as AnyNode & { position?: readonly [number, number, number] },
                    ),
                  )
                }
                options={baseDatumOptions}
                slot="base"
              />
            }
            label={i18n._({ id: 'editor.intent.baseOffset', message: 'Base offset' })}
            onCancel={clearBindingPreview}
            onChange={(nextOffset) =>
              previewBindingPatch(node.id, {
                base: { ...baseBinding, offset: nextOffset },
              } as Partial<AnyNode>)
            }
            onCommit={(nextOffset) =>
              commitBindingPatch(node.id, {
                base: { ...baseBinding, offset: nextOffset },
              } as Partial<AnyNode>)
            }
            precision={2}
            restoreOnCommit={false}
            step={0.05}
            unit="m"
            value={baseBinding.offset}
          />
        </PanelSection>
      ) : null}

      {planBinding ? (
        <PanelSection title={i18n._({ id: 'editor.intent.planBinding', message: 'Grid binding' })}>
          <SliderControl
            chip={
              <IntentDatumChip
                label={formatIntentDatumChip({
                  targetNode: nodes[(shownPlanBinding ?? planBinding).primary.target as AnyNodeId],
                  feature: 'axis',
                  offset: (shownPlanBinding ?? planBinding).primary.offset,
                  unit,
                  metricNotation,
                  i18n,
                  locale,
                })}
                onSelect={(datum) =>
                  commitBindingPatch(node.id, {
                    planBinding: {
                      ...planBinding,
                      primary: { target: datum.target, feature: 'axis', offset: 0 },
                    },
                  } as Partial<AnyNode>)
                }
                onUnbind={() =>
                  commitBindingPatch(
                    node.id,
                    buildUnbindPlanPatch(
                      node as AnyNode & { position?: readonly [number, number, number] },
                    ),
                  )
                }
                options={axisOptionsFor(planBinding.primary.target, planBinding.secondary?.target)}
                slot="plan-primary"
              />
            }
            label={i18n._({ id: 'editor.intent.axisOffset', message: 'Axis offset' })}
            onCancel={clearBindingPreview}
            onChange={(nextOffset) =>
              previewBindingPatch(
                node.id,
                buildPlanBindingEdit({ planBinding, slot: 'primary', value: nextOffset }),
              )
            }
            onCommit={(nextOffset) =>
              commitBindingPatch(
                node.id,
                buildPlanBindingEdit({ planBinding, slot: 'primary', value: nextOffset }),
              )
            }
            precision={2}
            restoreOnCommit={false}
            step={0.05}
            unit="m"
            value={planBinding.primary.offset}
          />
          {planBinding.secondary ? (
            <SliderControl
              chip={
                <IntentDatumChip
                  label={formatIntentDatumChip({
                    targetNode: nodes[
                      ((shownPlanBinding?.secondary ?? planBinding.secondary).target) as AnyNodeId
                    ],
                    feature: 'axis',
                    offset: (shownPlanBinding?.secondary ?? planBinding.secondary).offset,
                    unit,
                    metricNotation,
                    i18n,
                    locale,
                  })}
                  onSelect={(datum) =>
                    commitBindingPatch(node.id, {
                      planBinding: {
                        ...planBinding,
                        secondary: { target: datum.target, feature: 'axis', offset: 0 },
                      },
                    } as Partial<AnyNode>)
                  }
                  onUnbind={() =>
                    commitBindingPatch(
                      node.id,
                      buildUnbindPlanPatch(
                        node as AnyNode & { position?: readonly [number, number, number] },
                      ),
                    )
                  }
                  options={axisOptionsFor(planBinding.secondary.target, planBinding.primary.target)}
                  slot="plan-secondary"
                />
              }
              label={i18n._({
                id: 'editor.intent.secondAxisOffset',
                message: 'Second axis offset',
              })}
              onCancel={clearBindingPreview}
              onChange={(nextOffset) =>
                previewBindingPatch(
                  node.id,
                  buildPlanBindingEdit({ planBinding, slot: 'secondary', value: nextOffset }),
                )
              }
              onCommit={(nextOffset) =>
                commitBindingPatch(
                  node.id,
                  buildPlanBindingEdit({ planBinding, slot: 'secondary', value: nextOffset }),
                )
              }
              precision={2}
              restoreOnCommit={false}
              step={0.05}
              unit="m"
              value={planBinding.secondary.offset}
            />
          ) : (
            <SliderControl
              label={i18n._({ id: 'editor.intent.alongAxis', message: 'Along axis' })}
              onCancel={clearBindingPreview}
              onChange={(nextAlong) =>
                previewBindingPatch(
                  node.id,
                  buildPlanBindingEdit({ planBinding, slot: 'along', value: nextAlong }),
                )
              }
              onCommit={(nextAlong) =>
                commitBindingPatch(
                  node.id,
                  buildPlanBindingEdit({ planBinding, slot: 'along', value: nextAlong }),
                )
              }
              precision={2}
              restoreOnCommit={false}
              step={0.1}
              unit="m"
              value={planBinding.along ?? 0}
            />
          )}
        </PanelSection>
      ) : null}
    </>
  )
}
