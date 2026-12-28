'use client'

import {
  type AnyNode,
  type AnyNodeId,
  areSemanticValuesEqual,
  collectVerticalDatums,
  createSceneApi,
  getEffectiveNode,
  getIntentTopConfig,
  getNodeIntentHeightFieldKey,
  getNodeTopBinding,
  type IconRef,
  isNativeWall,
  isScriptedNode,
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
  useLocale,
  usePascalI18n,
  useScene,
  leaveInspectedField,
  useInspectedField,
  useInteractive,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { Icon } from '@iconify/react'
import { ArrowUp, Copy, Move, Trash2 } from 'lucide-react'
import { type ComponentType, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { patchWith } from '../../../lib/node-with'
import { canPickUpCopy, duplicateNodeAndPickUp } from '../../editor/duplicate-node'
import { resolveMoveActionNode } from '../../../lib/direct-manipulation'
import { deleteByHand, editByHand } from '../../../lib/edit-consent'
import { registryMoveDisabled } from '../../../lib/node-action-movement'
import { commitParametricNodeFields } from '../../../lib/parametric-node-update'
import { sfxEmitter } from '../../../lib/sfx-bus'
import { wholeOf } from '../../../lib/whole-node'
import useDrawingView from '../../../store/use-drawing-view'
import useEditor from '../../../store/use-editor'
import { IconRefImage } from '../icon-ref'
import { ActionButton, ActionGroup } from '../controls/action-button'
import { PanelSection } from '../controls/panel-section'
import { FinishSwatch } from '../controls/finish-swatch'
import { AuthoredParams } from './authored-params'
import { ParametricFieldControl } from './parametric-field-control'
import { endItemEdit, useOpenHandleGroup } from './parametric-list-field'
import { GeometryNotice } from './geometry-notice'
import { getNodeDisplay } from './node-display'
import { previewMultiNodeFields } from './multi-field-value'
import { InspectorFooterContext, PanelWrapper } from './panel-wrapper'
import {
  inspectorActionDescriptor,
  inspectorFieldLabel,
  inspectorGroupDescriptor,
  inspectorText,
} from '../../../i18n/node-messages'
import { subjectInSentence, useNodeSubject } from '../../../lib/node-subject'
import { IntentHeightRow } from './intent-binding-controls'

const NO_VIEW: Readonly<Record<string, unknown>> = {}

/**
 * The target's groups with their list rows acting on the scene as it is when they are pressed. The
 * groups are kept while they read the same, and a row can read the same and stand for something
 * else by then (a hole moved, or changed for another of its size).
 */
function withLiveRows(
  target: ParametricTarget<AnyNode>,
  nodeId: AnyNodeId,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  const groupsNow = () => {
    const node = useScene.getState().nodes[nodeId]
    return node ? target.groups(node, context) : []
  }
  const listNow = (field: string) => {
    for (const group of groupsNow())
      for (const entry of group.fields)
        if (entry.kind === 'list' && entry.key === field) return entry
  }
  const rowNow = (field: string, item: string) =>
    listNow(field)?.items.find(({ key }) => key === item)
  return groupsNow().map((group) => ({
    ...group,
    fields: group.fields.map((field) =>
      field.kind !== 'list'
        ? field
        : {
            ...field,
            onReorder:
              field.onReorder &&
              ((item: string, to: number) => listNow(field.key)?.onReorder?.(item, to)),
            add: field.add?.map((entry, index) => ({
              ...entry,
              onClick: () => listNow(field.key)?.add?.[index]?.onClick(),
            })),
            items: field.items.map((item) => ({
              ...item,
              onSelect: item.onSelect && (() => rowNow(field.key, item.key)?.onSelect?.()),
              onRemove: item.onRemove && (() => rowNow(field.key, item.key)?.onRemove?.()),
            })),
          },
    ),
  }))
}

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
  embedded = false,
  footer,
  nodeId,
  onClose,
}: {
  /** The sections alone, for a panel that shows them under controls of its own. */
  embedded?: boolean
  footer?: React.ReactNode
  nodeId?: AnyNodeId
  onClose?: () => void
} = {}) {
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
    return !!node && canPickUpCopy(node)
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

  // The node's own name and picture, for a kind titled by them.
  const ownDisplay = useScene(
    useShallow((s) => {
      const node = selectedId ? s.nodes[selectedId] : undefined
      return node && nodeRegistry.forNode(node)?.parametrics?.titledByNode
        ? getNodeDisplay(node, i18n)
        : null
    }),
  )

  const def = useScene((s) => {
    const node=selectedId ? s.nodes[selectedId] : undefined
    return node ? nodeRegistry.forNode(node) : undefined
  })
  const parametrics = def?.parametrics
  const descriptor = parametrics?.target
  const target = descriptor?.groups ? descriptor as ParametricTarget<AnyNode> : undefined
  const unit = useViewer((s) => s.unit)
  const metricNotation = useViewer((s) => s.metricNotation)
  const locale = useLocale()
  const drawingType = useDrawingView((s) => s.drawingType)
  const focusedId = useViewer((s) => s.focusedUnitId) as AnyNodeId | null
  const [viewState, setViewState] = useState<{ scope: string; values: Record<string, unknown> }>({
    scope: '',
    values: {},
  })
  const view = viewState.scope === fieldScope ? viewState.values : NO_VIEW
  const targetContext = useMemo<ParametricTargetContext>(
    () => ({
      view,
      setView: (patch) =>
        setViewState((state) => ({
          scope: fieldScope,
          values: { ...(state.scope === fieldScope ? state.values : {}), ...patch },
        })),
      sceneApi: createSceneApi(useScene),
      subId,
      select: (id) => setSelection({ selectedIds: [id] }),
      display: { unit, metricNotation, locale, i18n, drawingType, focusedId },
    }),
    [subId, setSelection, unit, metricNotation, locale, i18n, drawingType, focusedId, view, fieldScope],
  )
  // A hole or trim edit belongs to the node whose rows show it.
  useEffect(() => {
    if (!selectedId) return
    return () => endItemEdit(selectedId)
  }, [selectedId])
  // The target's structure, compared by value so slider previews and unrelated edits
  // re-render nothing; the groups are rebuilt only when the field set changes.
  const targetSignature = useScene((s) => {
    const node = descriptor && selectedId ? s.nodes[selectedId] : undefined
    if (!(node && descriptor)) return ''
    return JSON.stringify([
      target?.groups(node, targetContext),
      descriptor.actions?.(node, targetContext).map((action) => action.label),
    ])
  })
  // An action can say what the node is doing now (where a lift stands), which no scene edit tells.
  const runningSignature = useInteractive(() => {
    const node = descriptor?.actions && selectedId ? useScene.getState().nodes[selectedId] : undefined
    if (!node) return ''
    return JSON.stringify(descriptor?.actions?.(node, targetContext).map((action) => action.label))
  })
  const targetView = useMemo(() => {
    void targetSignature
    void runningSignature
    const node = descriptor && selectedId ? useScene.getState().nodes[selectedId] : undefined
    if (!(node && descriptor)) return null
    return {
      groups: target && withLiveRows(target, selectedId!, targetContext),
      actions: (descriptor.actions?.(node, targetContext) ?? []).map((action, index) => ({
        ...action,
        onClick: (live: AnyNode) => {
          const now = descriptor.actions?.(live, targetContext)[index]
          if (now && JSON.stringify(now.label) === JSON.stringify(action.label)) now.onClick(live)
        },
      })),
    }
  }, [descriptor, target, selectedId, targetContext, targetSignature, runningSignature])
  useOpenHandleGroup(selectedId, targetView?.groups)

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
    (withContents = false) => {
      if (!selectedId) return
      const scene = useScene.getState()
      const node = scene.nodes[selectedId]
      if (!node) return

      const contents = withContents ? deletableContents(nodeRegistry.forNode(node)) : null
      const ids = [selectedId, ...(contents?.(node, scene.nodes) ?? [])]

      // A piece goes back to its whole, and what sat on a piece (a dormer on a roof plane) to that.
      const on = node.parentId as AnyNodeId | null
      const back = wholeOf(selectedId) ?? (on && wholeOf(on) ? on : null)
      sfxEmitter.emit('sfx:structure-delete')
      deleteByHand(Array.from(new Set(ids)))
      if (back && useScene.getState().nodes[back]) setSelection({ selectedIds: [back] })
      else clearSelection()
    },
    [selectedId, clearSelection, setSelection],
  )

  const intentTopFieldKey = useScene((s) => {
    if (subId !== null || !selectedId) return undefined
    const node = s.nodes[selectedId]
    if (!node || !nodeRegistry.forNode(node)?.intent?.top) return undefined
    return getNodeIntentHeightFieldKey(node, s.nodes)
  })

  if (!selectedId || !def || !parametrics) return null

  // `parametrics.customPanel` escape hatch — kind owns its panel
  // entirely (loaded lazily so the bundle isn't eager). Used by kinds
  // whose editor has concerns no field kind covers.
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
  const title = ownDisplay?.label ?? (targetSubject ? i18n._(targetSubject) : (nodeType ?? ''))
  const kind = nodeSubject ? subjectInSentence(nodeSubject, i18n) : (nodeType ?? '')
  const iconNode = ownDisplay?.icon ?? renderIcon(presentation?.icon)
  const canMove = !!def.capabilities.movable && !moveDisabled
  // With a row or part shown, the node-wide actions say they act on the whole element.
  const wholeElementScope = !!(target && subId)
  const canSelectParent = Boolean(wholeElementScope || parentId)
  const canDelete = def.capabilities.deletable !== false
  const hasContents = !!deletableContents(def)

  const groups = (targetView?.groups ?? parametrics.groups) as ParamGroup<AnyNode>[]
  const actions = [...(parametrics.actions ?? []), ...(targetView?.actions ?? [])] as ParamAction<AnyNode>[]
  // A section keeps its place in the panel's state when one above it comes or goes.
  const sectionKeys = groups.map(
    ({ label }, index) =>
      `${label}-${groups.slice(0, index).filter((group) => group.label === label).length}`,
  )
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

  const sections = groups.map((group, gi) => (
    <PanelSection
      defaultExpanded={group.defaultExpanded}
      key={`${fieldScope}-${sectionKeys[gi]}`}
      title={i18n._(inspectorGroupDescriptor(group.label))}
    >
      {group.fields.map((field, fi) => (
        <InspectedRow
          fieldKey={String(field.key)}
          key={`field-${fieldScope}-${fi}-${String(field.key)}`}
          nodeId={selectedId}
        >
          {target ? (
            <TargetFieldRow
              context={targetContext}
              field={field as ParamField<AnyNode>}
              nodeId={selectedId}
              target={target}
            />
          ) : (
            <FieldRenderer
              field={field as ParamField<AnyNode>}
              nodeId={selectedId}
              onUpdate={handleUpdate}
            />
          )}
        </InspectedRow>
      ))}
    </PanelSection>
  ))
  if (embedded) return <>{sections}</>

  return (
    <PanelWrapper
      footer={footer}
      icon={iconNode}
      intentTopHandled={intentTopHandled}
      onClose={clearSelection}
      title={title}
      width={320}
    >
      <GeometryNotice ids={parentId ? [selectedId, parentId] : [selectedId]} />
      {sections}
      <ScriptParams nodeId={selectedId} />
      {parametrics.trailingSection && (
        <InspectorExtension nodeId={selectedId} loader={parametrics.trailingSection} />
      )}
      {(canMove || canDuplicate || canSelectParent || canDelete || actions.length > 0) && (
        <PanelSection title={i18n._({ id: 'editor.panels.parametricInspector.actions', message: 'Actions' })}>
          <ActionGroup className={hasContents ? 'flex-col' : actionCount > 2 ? 'grid grid-cols-2 gap-2' : undefined}>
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
              (hasContents ? (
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

const deletableContents = (definition: ReturnType<typeof nodeRegistry.forNode>) => {
  const deletable = definition?.capabilities.deletable
  return typeof deletable === 'object' ? deletable.contents : null
}

// What a node built from a script declares, for any kind that can be: its params take the place of
// the fields the script's own shape leaves without meaning.
function ScriptParams({ nodeId }: { nodeId: AnyNodeId }) {
  const node = useScene((s) => {
    const live = s.nodes[nodeId]
    return isScriptedNode(live) ? live : undefined
  })
  return node ? <AuthoredParams key={node.id} node={node} /> : null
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
      disabled={disabled}
      className={disabled ? 'opacity-40 pointer-events-none' : ''}
      icon={
        action.iconSrc ? (
          <img alt="" className="h-4 w-4 shrink-0 object-contain" src={action.iconSrc} />
        ) : undefined
      }
      label={inspectorText(action.label, i18n, inspectorActionDescriptor)}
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

// Says which row is pointed at or focused, for the kind to light the part it sets.
function InspectedRow({
  children,
  fieldKey: key,
  nodeId,
}: {
  children: React.ReactNode
  fieldKey: string
  nodeId: AnyNodeId
}) {
  const enter = () => useInspectedField.setState({ field: { nodeId, key } })
  const leave = useCallback(() => leaveInspectedField(nodeId, key), [nodeId, key])
  useEffect(() => leave, [leave])
  return (
    <div
      className="contents"
      onBlur={leave}
      onFocus={enter}
      onPointerEnter={enter}
      onPointerLeave={leave}
    >
      {children}
    </div>
  )
}

// ─── Per-field renderers ─────────────────────────────────────────────

interface FieldRendererProps {
  field: ParamField<AnyNode>
  nodeId: AnyNodeId
  onUpdate: (patch: Partial<AnyNode>) => void
}

/** Whether a node's height row says what its top is attached to, or offers to attach it. */
function showsIntentTop(node: AnyNode | undefined, nodes: Record<AnyNodeId, AnyNode>): boolean {
  const config = node && getIntentTopConfig(node)
  if (!node || config?.showInspectorRow?.(node) === false) return false
  return Boolean(
    getNodeTopBinding(node) ||
      config?.resetToDefault?.(node, nodes) ||
      (isNativeWall(node) &&
        collectVerticalDatums(nodes, node.id, { forField: 'top' }).some(
          ({ feature }) => feature === 'underside',
        )),
  )
}

function FieldRenderer({ field, nodeId, onUpdate }: FieldRendererProps) {
  const i18n = usePascalI18n()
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
    if (!node || !nodeRegistry.forNode(node)?.intent?.top) return false
    return getNodeIntentHeightFieldKey(node, s.nodes) === key
  })
  const showIntentTopRow = useScene((s) => {
    if (!isIntentTopField) return false
    return showsIntentTop(s.nodes[nodeId], s.nodes)
  })
  if (!visible) return null

  if (field.kind === 'custom') {
    return <CustomFieldRenderer Comp={field.component} nodeId={nodeId} onUpdate={onUpdate} />
  }

  if (field.kind === 'material')
    return <MaterialFieldRenderer field={field} nodeId={nodeId} value={value} />
  if (isIntentTopField && showIntentTopRow && field.kind === 'number') {
    return (
      <IntentHeightRow
        label={field.label === undefined ? undefined : inspectorFieldLabel(field, i18n)}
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
      onCancel={isContinuous ? clearPreview : undefined}
      onChange={isContinuous ? preview : onUpdate}
      onCommit={isContinuous ? commit : undefined}
      value={value}
    />
  )
}

function MaterialFieldRenderer({
  field,
  nodeId,
  value,
}: {
  field: Extract<ParamField<AnyNode>, { kind: 'material' }>
  nodeId: AnyNodeId
  value: unknown
}) {
  const i18n = usePascalI18n()
  const node = useScene((s) => s.nodes[nodeId])
  if (!node) return null
  return (
    <FinishSwatch
      fallback={field.fallback}
      label={inspectorFieldLabel(field, i18n)}
      node={node}
      paintRole={field.paintRole}
      value={typeof value === 'string' ? value : undefined}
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

/** Whether another entry of the list is at `place` now: one came, went or changed places. */
function holdsAnother(before: readonly unknown[], after: readonly unknown[], place: number) {
  if (before.length !== after.length) return true
  const stays = (at: number) => areSemanticValuesEqual(before[at], after[at])
  if (stays(place)) return false
  return before.some(
    (entry, at) =>
      at !== place &&
      !stays(at) &&
      (areSemanticValuesEqual(entry, after[place]) ||
        areSemanticValuesEqual(before[place], after[at])),
  )
}

/**
 * A row whose key names an entry of a stored list (`segments/1/inset`) belongs to that entry. When
 * its place holds another, or the list changes at all while the row is held (someone else can edit
 * it meanwhile), the row starts over, which lets go of what was held on it.
 */
function TargetFieldRow(props: Omit<Parameters<typeof TargetFieldRenderer>[0], 'previewed'>) {
  const previewed = useRef<Previewed>([])
  const [list, place] = String(props.field.key).split('/')
  const entries = useScene((s) => {
    const stored = place === undefined ? undefined : (s.nodes[props.nodeId] as ParamValues)?.[list!]
    return Array.isArray(stored) ? (stored as readonly unknown[]) : undefined
  })
  const seen = useRef({ entries, turn: 0 })
  if (seen.current.entries !== entries) {
    const { entries: before, turn } = seen.current
    const held = previewed.current.length > 0 && !areSemanticValuesEqual(before, entries)
    const another = held || holdsAnother(before ?? [], entries ?? [], Number(place))
    seen.current = { entries, turn: another ? turn + 1 : turn }
  }
  return <TargetFieldRenderer key={seen.current.turn} previewed={previewed} {...props} />
}

// What a drag shows, by node: its own fields, and those of the nodes that follow it.
type Previewed = ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>

// A target field reads its value through the descriptor, previews slider drags as live
// overrides (E-007) and hands each finished edit to the descriptor as one commit.
function TargetFieldRenderer({
  context,
  field,
  nodeId,
  previewed,
  target,
}: {
  context: ParametricTargetContext
  field: ParamField<AnyNode>
  nodeId: AnyNodeId
  previewed: { current: Previewed }
  target: ParametricTarget<AnyNode>
}) {
  const i18n = usePascalI18n()
  const key = String(field.key)
  // Every row follows the node while it is held, by another row or in the scene.
  const read = () => {
    const node = useScene.getState().nodes[nodeId]
    return node ? target.value(getEffectiveNode(node), key, context) : undefined
  }
  useScene(read)
  const value = useLiveNodeOverrides(read)
  const mixed = useScene((s) => {
    const node = target.mixed ? s.nodes[nodeId] : undefined
    return node ? target.mixed!(node, key, context) : false
  })
  // `visibleIf` may read other fields of the node: subscribe to its answer alone.
  const visible = useScene((s) => {
    const { visibleIf, appliesTo } = field as {
      visibleIf?: (n: AnyNode) => boolean
      appliesTo?: (n: AnyNode) => boolean
    }
    if (!(visibleIf || appliesTo)) return true
    const node = s.nodes[nodeId]
    return node ? (visibleIf?.(node) ?? true) && (appliesTo?.(node) ?? true) : false
  })
  const clearPreview = useCallback(() => {
    if (previewed.current.length === 0) return
    for (const [id, fields] of previewed.current) {
      useLiveNodeOverrides.getState().clearFields(id, Object.keys(fields))
      useScene.getState().markDirty(id)
    }
    previewed.current = []
  }, [previewed])
  // A preview never outlives its field (selection change or inspector unmount).
  useEffect(() => clearPreview, [clearPreview])
  const preview = useCallback(
    (patch: Partial<AnyNode>) => {
      const node = useScene.getState().nodes[nodeId]
      if (!node) return
      const fields = target.preview(node, patch as ParamValues, context)
      const plan = target.plan?.(node, patch as ParamValues, context)
      const related = plan
        ? plan.changes.update.map(({ id, data }) => [id, data] as const)
        : (target.previewOverrides?.(node, patch as ParamValues, context) ?? [])
      const next = [...(fields ? [[nodeId, fields] as const] : []), ...related]
      if (!previewMultiNodeFields(next, plan)) return
      // What the last step showed and this one does not goes back to what is stored.
      const kept = new Map<AnyNodeId, Partial<AnyNode>>()
      for (const [id, shown] of next) kept.set(id, patchWith(kept.get(id), shown))
      for (const [id, shown] of previewed.current) {
        const left = Object.keys(shown).filter((field) => !(field in (kept.get(id) ?? {})))
        if (left.length === 0) continue
        useLiveNodeOverrides.getState().clearFields(id, left)
        useScene.getState().markDirty(id)
      }
      previewed.current = next
    },
    [nodeId, target, context, previewed],
  )
  const commit = useCallback(
    (patch: Partial<AnyNode>) => {
      clearPreview()
      const { nodes } = useScene.getState()
      const node = nodes[nodeId]
      if (!node) return
      const write = () => target.commit(node, patch as ParamValues, context)
      // A whole edit asks for itself.
      if (!isNativeWall(node) || target.plan?.(node, patch as ParamValues, context)) return write()
      const typed = target.preview(node, patch as ParamValues, context)
      const followed = target.previewOverrides?.(node, patch as ParamValues, context) ?? []
      editByHand(
        [
          { id: nodeId, data: typed ?? {} },
          ...followed.map(([id, data]) => ({ id, data })),
        ],
        write,
      )
    },
    [clearPreview, nodeId, target, context],
  )
  const isIntentTopField = useScene((s) => {
    if (context.subId !== null) return false
    const node = s.nodes[nodeId]
    if (!node || !nodeRegistry.forNode(node)?.intent?.top) return false
    return getNodeIntentHeightFieldKey(node, s.nodes) === key
  })
  const showIntentTopRow = useScene((s) => {
    if (!isIntentTopField) return false
    return showsIntentTop(s.nodes[nodeId], s.nodes)
  })
  const resolvedBounds = useScene(
    useShallow((s) => {
      if (field.kind !== 'number') return { min: undefined, max: undefined }
      if (!field.bounds) return { min: field.min, max: field.max }
      const n = s.nodes[nodeId]
      return resolveParamBounds(field, n, n ? resolveParamHost(n, s.nodes) : null)
    }),
  )
  if (!visible) return null
  if (field.kind === 'custom')
    return (
      <CustomFieldRenderer
        Comp={field.component}
        nodeId={nodeId}
        onUpdate={(patch) => commitParametricNodeFields(nodeId, patch)}
      />
    )
  if (field.kind === 'material')
    return <MaterialFieldRenderer field={field} nodeId={nodeId} value={value} />
  if (isIntentTopField && showIntentTopRow && field.kind === 'number') {
    return (
      <IntentHeightRow
        label={field.label === undefined ? undefined : inspectorFieldLabel(field, i18n)}
        nodeId={nodeId}
        onCancel={clearPreview}
        onCommit={(patch) => {
          clearPreview()
          if (patch) editByHand([{ id: nodeId, data: patch }])
        }}
        onPreview={(patch) => {
          const next = [[nodeId, patch as Partial<AnyNode>]] as const
          if (previewMultiNodeFields(next)) previewed.current = next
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
      mixed={mixed}
      onCancel={clearPreview}
      onChange={preview}
      onCommit={commit}
      value={value}
    />
  )
}
