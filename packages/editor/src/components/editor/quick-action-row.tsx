'use client'

import {
  type AnyNode,
  type AnyNodeId,
  createSceneApi,
  type NodeQuickAction,
  nodeRegistry,
  runAsSingleSceneHistoryStep,
  usePascalI18n,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { type MouseEvent, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useReducedMotion } from '../../hooks/use-reduced-motion'
import { inspectorActionDescriptor, inspectorText } from '../../i18n/node-messages'
import { playBlockedQuickActionFeedback } from '../../lib/quick-action-feedback'
import { collectQuickActionNodeScope } from '../../lib/quick-action-nodes'
import { sfxEmitter } from '../../lib/sfx-bus'
import { cn } from '../../lib/utils'
import { IconRefGlyph } from '../ui/icon-ref'

function SideAddGlyph({ direction }: { direction: 'left' | 'right' }) {
  return (
    <svg
      aria-hidden="true"
      className="h-3.5 w-3.5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <rect x="8" y="7" width="9" height="10" rx="1.75" />
      <path d="M12.5 7v10" />
      {direction === 'left' ? (
        <>
          <path d="M6.5 12H2.75" />
          <path d="m5.5 9.75-2.75 2.25 2.75 2.25" />
        </>
      ) : (
        <>
          <path d="M17.5 12h3.75" />
          <path d="m18.5 9.75 2.75 2.25-2.75 2.25" />
        </>
      )}
    </svg>
  )
}

// Builtin string tokens map to the generic glyphs above; kind-owned marks
// arrive as IconRef objects and render through the shared IconRefGlyph.
function QuickActionIcon({ action }: { action: NodeQuickAction }) {
  const icon = action.icon
  if (!icon) return null
  if (typeof icon === 'object') return <IconRefGlyph icon={icon} size={14} />
  switch (icon) {
    case 'add-left':
      return <SideAddGlyph direction="left" />
    case 'add-right':
      return <SideAddGlyph direction="right" />
    default:
      return null
  }
}

function collectQuickActionNodes(
  nodes: Record<AnyNodeId, AnyNode>,
  selectedId: string | null,
): Record<AnyNodeId, AnyNode> | null {
  if (!selectedId) return null
  const selected = nodes[selectedId as AnyNodeId]
  const def = selected ? nodeRegistry.forNode(selected) : undefined
  if (!def?.quickActions) return null
  return collectQuickActionNodeScope(nodes, selectedId, def.quickActionNodeScope)
}

/** What a node's kind offers to do with it now, live with the nodes the kind reads. */
function useNodeQuickActions(nodeId: AnyNodeId | null): {
  node: AnyNode | null
  actions: NodeQuickAction[]
} {
  const node = useScene((s) => (nodeId ? (s.nodes[nodeId] ?? null) : null))
  const nodes = useScene(useShallow((s) => collectQuickActionNodes(s.nodes, nodeId)))
  const actions = useMemo(
    () =>
      node && nodes
        ? (nodeRegistry.forNode(node)?.quickActions?.({ node: node as never, nodes }) ?? [])
        : [],
    [node, nodes],
  )
  return { node, actions }
}

/**
 * A node's quick actions, as the row under every action menu: a selected node's in either view, and
 * those of the floor a selected room stands on.
 */
export function QuickActionRow({ nodeId }: { nodeId: AnyNodeId | null }) {
  const i18n = usePascalI18n()
  const reducedMotion = useReducedMotion()
  const { node, actions } = useNodeQuickActions(nodeId)
  if (!node || actions.length === 0) return null

  const press = (action: NodeQuickAction) => (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    if (action.disabled) {
      if (action.blockedFeedback) playBlockedQuickActionFeedback(event.currentTarget, reducedMotion)
      return
    }
    const run = () => action.run({ node, sceneApi: createSceneApi(useScene) })
    const result = action.history === 'single' ? runAsSingleSceneHistoryStep(useScene, run) : run()
    if (!result?.selectedIds) return
    useViewer.getState().setSelection({ selectedIds: result.selectedIds })
    const selectedDifferentNode = result.selectedIds.some((id) => id !== node.id)
    sfxEmitter.emit(selectedDifferentNode ? 'sfx:item-place' : 'sfx:item-pick')
  }

  return (
    <div
      className="pointer-events-auto mt-1 inline-flex w-max items-center justify-center gap-0.5 rounded-lg border border-border/50 bg-background/90 px-1.5 py-1 shadow-md backdrop-blur-md"
      onPointerDown={(event) => event.stopPropagation()}
      onPointerUp={(event) => event.stopPropagation()}
    >
      {actions.map((action) => {
        const label = inspectorText(action.label, i18n, inspectorActionDescriptor)
        const title =
          typeof action.title === 'object' ? inspectorText(action.title, i18n) : action.title
        return (
          <button
            aria-disabled={action.disabled || undefined}
            aria-label={title ?? label}
            className={cn(
              'tooltip-trigger flex items-center rounded-md px-2 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground',
              action.disabled &&
                'cursor-not-allowed opacity-40 hover:bg-transparent hover:text-muted-foreground',
            )}
            disabled={action.disabled && !action.blockedFeedback}
            key={action.id}
            onClick={press(action)}
            title={title ?? label}
            type="button"
          >
            <span className="flex items-center gap-1.5" data-quick-action-feedback>
              <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-current">
                <QuickActionIcon action={action} />
              </span>
              <span className="whitespace-nowrap leading-none" data-quick-action-label>
                {label}
              </span>
            </span>
          </button>
        )
      })}
    </div>
  )
}
