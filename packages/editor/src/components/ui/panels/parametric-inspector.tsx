'use client'

import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  getIntentTopConfig,
  getNodeIntentHeightFieldKey,
  getNodeTopBinding,
  type IconRef,
  isNodeDuplicable,
  matchActivePreset,
  nodeRegistry,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  resolveParamBounds,
  resolveParamHost,
  useLiveNodeOverrides,
  usePascalI18n,
  useScene,
  type ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Icon } from '@iconify/react'
import { ArrowUp, Copy, Move, Trash2 } from 'lucide-react'
import { type ComponentType, lazy, Suspense, useCallback, useEffect, useMemo, useRef } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { duplicateNodeAndPickUp } from '../../editor/duplicate-node'
import { resolveMoveActionNode } from '../../../lib/direct-manipulation'
import { registryMoveDisabled } from '../../../lib/node-action-movement'
import { commitParametricNodeFields } from '../../../lib/parametric-node-update'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { collectZoneContentIds } from '@pascal-app/viewer/ui'
import useEditor from '../../../store/use-editor'
import { IconRefImage } from '../icon-ref'
import { ActionButton, ActionGroup } from '../controls/action-button'
import { PanelSection } from '../controls/panel-section'
import { ParametricFieldControl } from './parametric-field-control'
import { previewMultiNodeFields } from './multi-field-value'
import { InspectorFooterContext, PanelWrapper } from './panel-wrapper'
import { inspectorActionDescriptor, inspectorGroupDescriptor } from '../../../i18n/node-messages'
import { subjectInSentence, useNodeSubject } from '../../../lib/node-subject'
import { IntentHeightRow } from './intent-binding-controls'

/**
 * Auto-derived right-panel inspector for any registry-backed node.
 *
 * Reads `definition.parametrics` from the registry and renders one
 * `<PanelSection>` per group, one control per field. Field kinds supported:
 * - `number` → SliderControl with min/max/step/unit from the descriptor
 * - `enum`   → dark-themed `<select>`
 * - `color`  → native color picker + hex input
 * - `vec3`   → three SliderControls for X / Y / Z
 *
 * Generic Actions section appends Move / Delete based on `capabilities`.
 *
 * Phase 4 will expand this with per-field `customEditor` support and a
 * `parametrics.customPanel?` escape hatch for kinds whose parametric editor
 * can't be auto-generated (topology editors etc.).
 */
export function ParametricInspector({
  footer,
  nodeId,
  onClose,
}: { footer?: React.ReactNode; nodeId?: AnyNodeId; onClose?: () => void } = {}) {
  const i18n = usePascalI18n()
  const selectedIdFromSelection = useViewer((s) => s.selection.selectedIds[0]) as
    | AnyNodeId
    | undefined
  const selectedId = nodeId ?? selectedIdFromSelection
  const setSelection = useViewer((s) => s.setSelection)
  // A sub-target (placement row or part) belongs to the selected owner only.
  const selectedSubId = useViewer((s) => s.selectedSubId)
  const subId = selectedId === selectedIdFromSelection ? selectedSubId : null
  // Field controls belong to one owner and sub-target: a new target remounts them, which
  // cancels a gesture in flight on its own target instead of handing it to the new one.
  const fieldScope = `${selectedId ?? ''}|${subId ?? ''}`
  const moveDisabled = useScene((s) => {
    const node = selectedId ? s.nodes[selectedId] : undefined
    return node ? registryMoveDisabled(node) : false
  })
  const canDuplicate = useScene((s) => {
    const node = selectedId ? s.nodes[selectedId] : undefined
    return Boolean(node?.parentId && isNodeDuplicable(node))
  })
  const parentId = useScene((s) => {
    const node = selectedId ? s.nodes[selectedId] : undefined
    const pid = node?.parentId as AnyNodeId | null | undefined
    return pid && s.nodes[pid] ? pid : null
  })
  // Subscribe only to the *type* — a string primitive that doesn't change
  // when slider values change. Without this, every updateNode tick during
  // a drag re-renders the entire panel + every field + every SliderControl.
  // Per-field subscriptions live on FieldRenderer below.
  const nodeType = useScene((s) => (selectedId ? (s.nodes[selectedId]?.type ?? null) : null))

  // What the panel shows (the selected row or part) and what Move and Delete act on (the
  // node), each by its class when the kind names classes.
  const targetSubject = useNodeSubject(selectedId, subId)
  const nodeSubject = useNodeSubject(selectedId)

  const def = nodeType ? nodeRegistry.get(nodeType) : undefined
  const parametrics = def?.parametrics
  const target = parametrics?.target as ParametricTarget<AnyNode> | undefined
  const targetContext = useMemo<ParametricTargetContext>(
    () => ({
      sceneApi: createSceneApi(useScene),
      subId,
      select: (id) => setSelection({ selectedIds: [id] }),
    }),
    [subId, setSelection],
  )
  // The target's structure, compared by value so slider previews and unrelated edits
  // re-render nothing; the groups are rebuilt only when the field set changes.
  const targetSignature = useScene((s) => {
    const node = target && selectedId ? s.nodes[selectedId] : undefined
    if (!(node && target)) return ''
    return JSON.stringify([
      target.groups(node, targetContext),
      target.actions?.(node, targetContext).map((action) => action.label),
    ])
  })
  const targetView = useMemo(() => {
    void targetSignature
    const node = target && selectedId ? useScene.getState().nodes[selectedId] : undefined
    if (!(node && target)) return null
    return {
      groups: target.groups(node, targetContext),
      actions: target.actions?.(node, targetContext) ?? [],
    }
  }, [target, selectedId, targetContext, targetSignature])

  const handleUpdate = useCallback(
    (patch: Partial<AnyNode>) => {
      if (!selectedId) return
      commitParametricNodeFields(selectedId, patch)
    },
    [selectedId],
  )

  const clearSelection = useCallback(() => {
    if (onClose) {
      onClose()
      return
    }
    setSelection({ selectedIds: [] })
  }, [onClose, setSelection])

  const handleMove = useCallback(() => {
    if (!selectedId) return
    const sceneNodes = useScene.getState().nodes
    const node = sceneNodes[selectedId]
    if (!node) return
    sfxEmitter.emit('sfx:item-pick')
    useEditor.getState().setMovingNode(resolveMoveActionNode(node, sceneNodes) as any)
    clearSelection()
  }, [selectedId, clearSelection])

  const handleDuplicate = useCallback(() => {
    if (!selectedId) return
    const node = useScene.getState().nodes[selectedId]
    if (!node) return
    duplicateNodeAndPickUp(node)
  }, [selectedId])

  const handleSelectParent = useCallback(() => {
    if (!selectedId) return
    if (target && subId) {
      setSelection({ selectedIds: [selectedId], selectedSubId: null })
      return
    }
    if (!parentId) return
    setSelection({ selectedIds: [parentId], selectedSubId: null })
  }, [selectedId, target, subId, parentId, setSelection])

  const handleDelete = useCallback(
    (withZoneContent = false) => {
      if (!selectedId) return
      const scene = useScene.getState()
      const node = scene.nodes[selectedId]
      if (!node) return

      const ids =
        withZoneContent && node.type === 'zone'
          ? [selectedId, ...collectZoneContentIds(scene.nodes, node as ZoneNode)]
          : [selectedId]

      sfxEmitter.emit('sfx:structure-delete')
      scene.deleteNodes(Array.from(new Set(ids)))
      clearSelection()
    },
    [selectedId, clearSelection],
  )

  const intentTopFieldKey = useScene((s) => {
    if (subId !== null || !selectedId) return undefined
    const node = s.nodes[selectedId]
    if (!node || !nodeRegistry.get(node.type)?.intent?.top) return undefined
    return getNodeIntentHeightFieldKey(node, s.nodes)
  })

  if (!selectedId || !def || !parametrics) return null

  // `parametrics.customPanel` escape hatch — kind owns its panel
  // entirely (loaded lazily so the bundle isn't eager). Used by kinds
  // whose editor has non-parametric concerns (slab holes list, ceiling
  // height presets, etc.) until per-field `customEditor` + missing
  // field kinds (list/action/computed) graduate the auto-derived
  // panel to cover them.
  if (parametrics.customPanel) {
    const CustomPanel = resolveCustomPanel(parametrics.customPanel)
    // Custom panels render their own `<PanelWrapper>` and don't thread a
    // `footer` prop, so hand the host footer down via context.
    return (
      <InspectorFooterContext.Provider value={footer}>
        <Suspense fallback={null}>
          <CustomPanelSlot Component={CustomPanel} nodeId={selectedId} />
        </Suspense>
      </InspectorFooterContext.Provider>
    )
  }

  const presentation = def.presentation
  const title = targetSubject ? i18n._(targetSubject) : (nodeType ?? '')
  const kind = nodeSubject ? subjectInSentence(nodeSubject, i18n) : (nodeType ?? '')
  const iconNode = renderIcon(presentation?.icon)
  const canMove = !!def.capabilities.movable && !moveDisabled
  // With a row or part shown, the node-wide actions say they act on the whole element.
  const wholeElementScope = !!(target && subId)
  const canSelectParent = Boolean(wholeElementScope || parentId)
  const canDelete = def.capabilities.deletable !== false
  const isZone = nodeType === 'zone'

  const groups = (targetView?.groups ?? parametrics.groups) as ParamGroup<AnyNode>[]
  const actions = [...(parametrics.actions ?? []), ...(targetView?.actions ?? [])] as ParamAction<AnyNode>[]
  const actionCount =
    (canMove ? 1 : 0) +
    (canDuplicate ? 1 : 0) +
    (canSelectParent ? 1 : 0) +
    (canDelete ? 1 : 0) +
    actions.length
  const intentTopHandled = Boolean(
    intentTopFieldKey &&
      groups.some((group) =>
        group.fields.some((field) => field.kind === 'number' && String(field.key) === intentTopFieldKey),
      ),
  )

  return (
    <PanelWrapper
      footer={footer}
      icon={iconNode}
      intentTopHandled={intentTopHandled}
      onClose={clearSelection}
      title={title}
      width={320}
    >
      {groups.map((group, gi) => (
        <PanelSection
          defaultExpanded={group.defaultExpanded}
          key={`${fieldScope}-${group.label}-${gi}`}
          title={i18n._(inspectorGroupDescriptor(group.label))}
        >
          {group.fields.map((field, fi) =>
            target ? (
              <TargetFieldRenderer
                context={targetContext}
                field={field as ParamField<AnyNode>}
                key={`field-${fieldScope}-${gi}-${fi}-${String(field.key)}`}
                nodeId={selectedId}
                target={target}
              />
            ) : (
              <FieldRenderer
                key={`field-${fieldScope}-${gi}-${fi}-${String(field.key)}`}
                field={field as ParamField<AnyNode>}
                nodeId={selectedId}
                onUpdate={handleUpdate}
              />
            ),
          )}
        </PanelSection>
      ))}
      {parametrics.trailingSection && (
        <InspectorExtension nodeId={selectedId} loader={parametrics.trailingSection} />
      )}
      {(canMove || canDuplicate || canSelectParent || canDelete || actions.length > 0) && (
        <PanelSection title={i18n._({ id: 'editor.panels.parametricInspector.actions', message: 'Actions' })}>
          <ActionGroup className={isZone ? 'flex-col' : actionCount > 2 ? 'grid grid-cols-2 gap-2' : undefined}>
            {canMove && (
              <ActionButton
                icon={<Move className="h-4 w-4" />}
                label={
                  wholeElementScope
                    ? i18n._({ id: 'editor.panels.parametricInspector.moveWholeKind', message: 'Move whole {kind}', values: { kind } })
                    : i18n._({ id: 'editor.panels.parametricInspector.moveKind', message: 'Move {kind}', values: { kind } })
                }
                onClick={handleMove}
              />
            )}
            {canDuplicate && (
              <ActionButton
                icon={<Copy className="h-4 w-4" />}
                label={i18n._({ id: 'editor.panels.parametricInspector.duplicate', message: 'Duplicate' })}
                onClick={handleDuplicate}
              />
            )}
            {canSelectParent && (
              <ActionButton
                icon={<ArrowUp className="h-4 w-4" />}
                label={i18n._({ id: 'editor.panels.parametricInspector.selectParent', message: 'Select parent' })}
                onClick={handleSelectParent}
              />
            )}
            {actions.map((action, i) => (
              <ParamActionButton action={action} key={`paramaction-${i}`} nodeId={selectedId} />
            ))}
            {canDelete &&
              (isZone ? (
                <>
                  <ActionButton
                    className="w-full flex-none"
                    icon={<Trash2 className="h-4 w-4 text-red-600 dark:text-red-400" />}
                    label={i18n._({ id: 'editor.panels.parametricInspector.deleteKind', message: 'Delete {kind}', values: { kind } })}
                    onClick={() => handleDelete(false)}
                  />
                  <ActionButton
                    className="w-full flex-none"
                    icon={<Trash2 className="h-4 w-4 text-red-600 dark:text-red-400" />}
                    label={i18n._({ id: 'editor.panels.parametricInspector.deleteWithContents', message: 'Delete with contents' })}
                    onClick={() => handleDelete(true)}
                  />
                </>
              ) : (
                <ActionButton
                  className="border-red-500/40 text-red-700 dark:text-red-200 hover:bg-red-500/15"
                  icon={<Trash2 className="h-4 w-4" />}
                  label={
                    wholeElementScope
                      ? i18n._({ id: 'editor.panels.parametricInspector.deleteWholeKind', message: 'Delete whole {kind}', values: { kind } })
                      : i18n._({ id: 'editor.panels.parametricInspector.deleteKind', message: 'Delete {kind}', values: { kind } })
                  }
                  onClick={() => handleDelete()}
                />
              ))}
          </ActionGroup>
        </PanelSection>
      )}
    </PanelWrapper>
  )
}

// One inspector action button. Subscribes to `enabledIf`'s boolean result
// (same pattern as FieldRenderer's `visible`) so the disabled state stays
// live as the scene mutates — `===` on the boolean keeps unrelated ticks
// from re-rendering it. The click handler re-reads the live node so the
// handler always acts on current state.
function ParamActionButton({ action, nodeId }: { action: ParamAction<AnyNode>; nodeId: AnyNodeId }) {
  const i18n = usePascalI18n()
  const disabled = useScene((s) => {
    if (!action.enabledIf) return false
    const n = s.nodes[nodeId]
    return n ? !action.enabledIf(n as AnyNode) : false
  })
  return (
    <ActionButton
      className={disabled ? 'opacity-40 pointer-events-none' : ''}
      icon={
        action.iconSrc ? (
          <img alt="" className="h-4 w-4 shrink-0 object-contain" src={action.iconSrc} />
        ) : undefined
      }
      label={i18n._(inspectorActionDescriptor(action.label))}
      onClick={() => {
        const live = useScene.getState().nodes[nodeId]
        if (live) action.onClick(live as AnyNode)
      }}
    />
  )
}

function renderIcon(ref: IconRef | undefined): React.ReactNode | undefined {
  if (!ref) return undefined
  if (ref.kind === 'url') {
    // No next/image here: the inspector is `'use client'` and next/image
    // drags in server-only requirements. Same 16x16 box the legacy panels use.
    return <IconRefImage className="h-4 w-4 shrink-0" src={ref.src} />
  }
  if (ref.kind === 'iconify') {
    return <Icon height={16} icon={ref.name} width={16} />
  }
  if (ref.kind === 'svg') {
    return (
      <svg height={16} viewBox={ref.viewBox} width={16}>
        <path d={ref.path} fill="currentColor" />
      </svg>
    )
  }
  // `component`: lazy-loaded custom icon component. Suspense-safe.
  const LazyIcon = lazy(ref.module)
  return (
    <Suspense fallback={null}>
      <LazyIcon />
    </Suspense>
  )
}

// Cache lazy custom panel components by their loader so React.lazy isn't
// re-invoked across renders.
const customPanelCache = new WeakMap<() => Promise<unknown>, ComponentType<{ node: AnyNode }>>()

/** Mount the registered inspector controls wherever a live node is inspected. */
export function InspectorExtension({
  nodeId,
  loader,
}: {
  nodeId: AnyNodeId
  loader: Parameters<typeof resolveCustomPanel>[0]
}) {
  const Component = resolveCustomPanel(loader)
  return (
    <Suspense fallback={null}>
      <CustomPanelSlot Component={Component} nodeId={nodeId} />
    </Suspense>
  )
}

function resolveCustomPanel(
  loader: () => Promise<{ default: ComponentType<any> }>,
): ComponentType<{ node: AnyNode }> {
  const cached = customPanelCache.get(loader)
  if (cached) return cached
  const Comp = lazy(loader)
  customPanelCache.set(loader, Comp as ComponentType<{ node: AnyNode }>)
  return Comp as ComponentType<{ node: AnyNode }>
}

// Subscribe to the full node only where the custom panel contract needs it.
// Keeping this below ParametricInspector preserves the inspector's narrow
// per-field subscriptions while ensuring lazy panels receive their live node.
function CustomPanelSlot({
  Component,
  nodeId,
}: {
  Component: ComponentType<{ node: AnyNode }>
  nodeId: AnyNodeId
}) {
  const node = useScene((s) => s.nodes[nodeId])
  if (!node) return null
  return <Component node={node as AnyNode} />
}

// ─── Per-field renderers ─────────────────────────────────────────────

interface FieldRendererProps {
  field: ParamField<AnyNode>
  nodeId: AnyNodeId
  onUpdate: (patch: Partial<AnyNode>) => void
}

function FieldRenderer({ field, nodeId, onUpdate }: FieldRendererProps) {
  const key = String(field.key)
  // Subscribe only to this field's value. Zustand compares with ===, so when
  // another field on the same node changes (which produces a new node object
  // reference), this primitive value stays equal and the field doesn't
  // re-render. Vec3 arrays get a new reference only when the array itself
  // changes — same outcome.
  const value = useScene((s) => {
    const n = s.nodes[nodeId]
    if (!n) return undefined
    if (field.kind === 'preset') {
      return matchActivePreset(n, field.presets, field.match === 'key' ? key : undefined)
    }
    return (n as Record<string, unknown>)[key]
  })
  // visibleIf may consult other fields on the node — subscribe to its boolean
  // result so we re-evaluate when relevant.
  const visible = useScene((s) => {
    const { visibleIf, appliesTo } = field as {
      visibleIf?: (n: AnyNode) => boolean
      appliesTo?: (n: AnyNode) => boolean
    }
    if (!(visibleIf || appliesTo)) return true
    const n = s.nodes[nodeId]
    return n ? (visibleIf?.(n as AnyNode) ?? true) && (appliesTo?.(n as AnyNode) ?? true) : false
  })
  const nodeKind = useScene((s) => s.nodes[nodeId]?.type)
  const resolvedBounds = useScene(
    useShallow((s) => {
      if (field.kind !== 'number') return { min: undefined, max: undefined }
      if (!field.bounds) return { min: field.min, max: field.max }
      const n = s.nodes[nodeId]
      return resolveParamBounds(field, n, n ? resolveParamHost(n, s.nodes) : null)
    }),
  )
  const previewKeys = useRef<string[]>([])
  const clearPreview = useCallback(() => {
    if (previewKeys.current.length === 0) return
    useLiveNodeOverrides.getState().clearFields(nodeId, previewKeys.current)
    previewKeys.current = []
    useScene.getState().markDirty(nodeId)
  }, [nodeId])
  useEffect(() => clearPreview, [clearPreview])
  const preview = useCallback(
    (patch: Partial<AnyNode>) => {
      previewKeys.current = Object.keys(patch)
      previewMultiNodeFields([[nodeId, patch]])
    },
    [nodeId],
  )
  const commit = useCallback(
    (patch: Partial<AnyNode>) => {
      clearPreview()
      onUpdate(patch)
    },
    [clearPreview, onUpdate],
  )
  const isIntentTopField = useScene((s) => {
    const node = s.nodes[nodeId]
    if (!node || !nodeRegistry.get(node.type)?.intent?.top) return false
    return getNodeIntentHeightFieldKey(node, s.nodes) === key
  })
  const showIntentTopRow = useScene((s) => {
    if (!isIntentTopField) return false
    const node = s.nodes[nodeId]
    if (!node) return false
    return Boolean(getNodeTopBinding(node) || getIntentTopConfig(node)?.resetToDefault?.(node, s.nodes))
  })
  if (!visible) return null

  if (field.kind === 'custom') {
    return <CustomFieldRenderer Comp={field.component} nodeId={nodeId} onUpdate={onUpdate} />
  }

  if (isIntentTopField && showIntentTopRow && field.kind === 'number') {
    return (
      <IntentHeightRow
        label={field.label}
        nodeId={nodeId}
        onUpdate={onUpdate}
        resolvedHeight={typeof value === 'number' ? value : undefined}
      />
    )
  }

  const isContinuous = field.kind === 'number' || field.kind === 'vec3'
  return (
    <ParametricFieldControl
      field={field}
      max={resolvedBounds.max}
      min={resolvedBounds.min}
      nodeKind={nodeKind}
      onCancel={isContinuous ? clearPreview : undefined}
      onChange={isContinuous ? preview : onUpdate}
      onCommit={isContinuous ? commit : undefined}
      value={value}
    />
  )
}

function CustomFieldRenderer({
  Comp,
  nodeId,
  onUpdate,
}: {
  Comp: ComponentType<{ node: AnyNode; onUpdate: (patch: Partial<AnyNode>) => void }>
  nodeId: AnyNodeId
  onUpdate: (patch: Partial<AnyNode>) => void
}) {
  // Subscribe to the full node — the custom editor may read any
  // field. Tools that don't want this churn should write narrower
  // selectors inside Comp itself.
  const node = useScene((s) => s.nodes[nodeId])
  if (!node) return null
  return <Comp node={node} onUpdate={onUpdate} />
}

// A target field reads its value through the descriptor, previews slider drags as live
// overrides (E-007) and hands each finished edit to the descriptor as one commit.
function TargetFieldRenderer({
  context,
  field,
  nodeId,
  target,
}: {
  context: ParametricTargetContext
  field: ParamField<AnyNode>
  nodeId: AnyNodeId
  target: ParametricTarget<AnyNode>
}) {
  const key = String(field.key)
  const value = useScene((s) => {
    const node = s.nodes[nodeId]
    return node ? target.value(node, key, context) : undefined
  })
  const previewKeys = useRef<string[]>([])
  const clearPreview = useCallback(() => {
    if (previewKeys.current.length === 0) return
    useLiveNodeOverrides.getState().clearFields(nodeId, previewKeys.current)
    previewKeys.current = []
    useScene.getState().markDirty(nodeId)
  }, [nodeId])
  // A preview never outlives its field (selection change or inspector unmount).
  useEffect(() => clearPreview, [clearPreview])
  const preview = useCallback(
    (patch: Partial<AnyNode>) => {
      const node = useScene.getState().nodes[nodeId]
      const fields = node ? target.preview(node, patch as ParamValues, context) : null
      if (!fields) return
      previewKeys.current = Object.keys(fields)
      previewMultiNodeFields([[nodeId, fields]])
    },
    [nodeId, target, context],
  )
  const commit = useCallback(
    (patch: Partial<AnyNode>) => {
      clearPreview()
      const node = useScene.getState().nodes[nodeId]
      if (node) target.commit(node, patch as ParamValues, context)
    },
    [clearPreview, nodeId, target, context],
  )
  const nodeKind = useScene((s) => s.nodes[nodeId]?.type)
  const isIntentTopField = useScene((s) => {
    if (context.subId !== null) return false
    const node = s.nodes[nodeId]
    if (!node || !nodeRegistry.get(node.type)?.intent?.top) return false
    return getNodeIntentHeightFieldKey(node, s.nodes) === key
  })
  const showIntentTopRow = useScene((s) => {
    if (!isIntentTopField) return false
    const node = s.nodes[nodeId]
    if (!node) return false
    return Boolean(getNodeTopBinding(node) || getIntentTopConfig(node)?.resetToDefault?.(node, s.nodes))
  })
  const resolvedBounds = useScene(
    useShallow((s) => {
      if (field.kind !== 'number') return { min: undefined, max: undefined }
      if (!field.bounds) return { min: field.min, max: field.max }
      const n = s.nodes[nodeId]
      return resolveParamBounds(field, n, n ? resolveParamHost(n, s.nodes) : null)
    }),
  )
  if (isIntentTopField && showIntentTopRow && field.kind === 'number') {
    return (
      <IntentHeightRow
        label={field.label}
        nodeId={nodeId}
        onCancel={clearPreview}
        onCommit={(patch) => {
          clearPreview()
          if (patch) useScene.getState().updateNode(nodeId, patch)
        }}
        onPreview={(patch) => {
          previewKeys.current = Object.keys(patch)
          previewMultiNodeFields([[nodeId, patch as Record<string, unknown>]])
        }}
        resolvedHeight={typeof value === 'number' ? value : (field.default ?? 1)}
      />
    )
  }
  return (
    <ParametricFieldControl
      field={field}
      max={resolvedBounds.max}
      min={resolvedBounds.min}
      onCancel={clearPreview}
      onChange={preview}
      nodeKind={nodeKind}
      onCommit={commit}
      value={value}
    />
  )
}
