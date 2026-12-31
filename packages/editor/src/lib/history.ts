import {
  type AnyNode,
  type AnyNodeId,
  emitter,
  getHistoryDirtyNodeIds,
  defaultI18n as i18n,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  commitViewportInput,
  discardViewportInput,
  markPerfAction,
  notifyUserEditCommitted,
  timeSpan,
} from '@pascal-app/viewer'
import useFloorplanMode from '../store/use-floorplan-mode'
import useInteractionScope from '../store/use-interaction-scope'
import { putAway } from './in-hand'
import { beginInput } from './input-marks'
import { registeredDraftingConfig } from './interaction/registered-drafting'
import { nodeWith } from './node-with'
import { refusalOf } from './wall-edit'

export type HistoryCommandState = {
  canRedo: boolean
  canUndo: boolean
  mode: 'collaborative' | 'standalone'
  status: 'offline' | 'ready' | 'syncing' | 'unavailable'
}

export type HistoryCommandResult =
  | { kind: 'applied'; persistence: 'local' | 'queued' }
  | { kind: 'empty' }
  | { kind: 'unavailable' }

export type HistoryCommandDelegate = {
  getState: () => HistoryCommandState
  redo: () => HistoryCommandResult
  subscribe: (listener: () => void) => () => void
  undo: () => HistoryCommandResult
}

let historyCommandDelegate: HistoryCommandDelegate | null = null
let historyCommandDelegateSubscription: (() => void) | null = null
const historyCommandListeners = new Set<() => void>()

export function installHistoryCommandDelegate(delegate: HistoryCommandDelegate): () => void {
  historyCommandDelegateSubscription?.()
  historyCommandDelegate = delegate
  historyCommandDelegateSubscription = delegate.subscribe(notifyHistoryCommandListeners)
  notifyHistoryCommandListeners()
  return () => {
    if (historyCommandDelegate !== delegate) return
    historyCommandDelegateSubscription?.()
    historyCommandDelegateSubscription = null
    historyCommandDelegate = null
    notifyHistoryCommandListeners()
  }
}

export function getHistoryCommandState(): HistoryCommandState {
  if (historyCommandDelegate) return historyCommandDelegate.getState()
  const temporal = useScene.temporal.getState()
  return {
    canRedo: temporal.futureStates.length > 0,
    canUndo: temporal.pastStates.length > 0,
    mode: 'standalone',
    status: 'ready',
  }
}

export function subscribeHistoryCommandState(listener: () => void): () => void {
  historyCommandListeners.add(listener)
  const unsubscribeTemporal = useScene.temporal.subscribe(listener)
  return () => {
    historyCommandListeners.delete(listener)
    unsubscribeTemporal()
  }
}

function notifyHistoryCommandListeners() {
  for (const listener of [...historyCommandListeners]) listener()
}

function replayStep(kind: 'undo' | 'redo') {
  return timeSpan('store-commit', () =>
    useScene.temporal.getState().replayStep(kind, (error) => {
      const skipped = i18n._({
        id: 'editor.history.skipped',
        message: 'This history step could not be applied and was skipped. Your scene is unchanged.',
      })
      const reason = refusalOf(error)
      useFloorplanMode.getState().showNotice(reason ? `${reason} ${skipped}` : skipped)
    }),
  )
}

function capturePreviewLayout() {
  const overrides = useLiveNodeOverrides.getState().overrides
  if (overrides.size === 0) return null
  const nodes = { ...useScene.getState().nodes }
  for (const [id, values] of overrides) {
    const node = nodes[id as AnyNodeId]
    if (node) nodes[node.id] = nodeWith(node, values)
  }
  return nodes
}

function refreshSceneAfterHistoryJump(previewLayout: Record<string, AnyNode> | null) {
  const target = useScene.getState().nodes
  const previewDirty = previewLayout
    ? getHistoryDirtyNodeIds(previewLayout, target)
    : new Set<AnyNodeId>()
  const previewIds = new Set([
    ...useLiveTransforms.getState().transforms.keys(),
    ...useLiveNodeOverrides.getState().overrides.keys(),
  ])
  const currentPreviewLayout = capturePreviewLayout()
  if (currentPreviewLayout) {
    for (const id of getHistoryDirtyNodeIds(currentPreviewLayout, target)) previewDirty.add(id)
  }
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  // Clearing overrides can republish stair holes while a live transform still
  // exists. Capture that final publication before clearing it too.
  const remainingOverrides = useLiveNodeOverrides.getState().overrides
  if (remainingOverrides.size > 0) {
    for (const id of remainingOverrides.keys()) previewIds.add(id)
    const remainingLayout = capturePreviewLayout()
    if (remainingLayout) {
      for (const id of getHistoryDirtyNodeIds(remainingLayout, target)) previewDirty.add(id)
    }
    useLiveNodeOverrides.getState().clearAll()
  }

  const state = useScene.getState()
  for (const id of previewDirty) {
    if (state.nodes[id]) state.markDirty(id)
  }
  for (const id of previewIds) {
    const node = state.nodes[id as AnyNodeId]
    if (!node) continue
    state.markDirty(node.id)
    if (node.parentId && state.nodes[node.parentId as AnyNodeId]) {
      state.markDirty(node.parentId as AnyNodeId)
    }
  }
}

export function shouldCancelDraftOnHistoryJump(): boolean {
  const scope = useInteractionScope.getState().scope
  return registeredDraftingConfig(scope)?.cancelOnHistoryJump === true
}

/**
 * `eventTimeStamp` is the `timeStamp` of the event that asked for the jump,
 * where the caller has one: field telemetry times the jump from it.
 */
export function runUndo(eventTimeStamp?: number): HistoryCommandResult {
  // Begun before any of the work, which is part of what the person waits for.
  const input = beginInput('undo', eventTimeStamp)
  // With something in hand every history command, not only the keyboard's, puts away what is in
  // hand and nothing more.
  if (putAway('history')) {
    discardViewportInput(input)
    return { kind: 'empty' }
  }
  if (shouldCancelDraftOnHistoryJump()) emitter.emit('tool:cancel', { history: true })
  if (historyCommandDelegate) {
    const result = historyCommandDelegate.undo()
    // Mark only real jumps: a no-op undo must not open a receipt (or
    // interrupt one that is still settling).
    if (result.kind !== 'empty') markPerfAction('undo')
    if (result.kind === 'applied') {
      notifyUserEditCommitted()
      commitViewportInput(input)
    } else discardViewportInput(input)
    return result
  }
  if (useScene.temporal.getState().pastStates.length === 0) {
    discardViewportInput(input)
    return { kind: 'empty' }
  }
  markPerfAction('undo')
  const previewLayout = capturePreviewLayout()
  if (!replayStep('undo')) {
    discardViewportInput(input)
    return { kind: 'unavailable' }
  }
  refreshSceneAfterHistoryJump(previewLayout)
  notifyUserEditCommitted()
  commitViewportInput(input)
  return { kind: 'applied', persistence: 'local' }
}

export function runRedo(eventTimeStamp?: number): HistoryCommandResult {
  const input = beginInput('redo', eventTimeStamp)
  // With something in hand every history command, not only the keyboard's, puts away what is in
  // hand and nothing more.
  if (putAway('history')) {
    discardViewportInput(input)
    return { kind: 'empty' }
  }
  if (shouldCancelDraftOnHistoryJump()) emitter.emit('tool:cancel', { history: true })
  if (historyCommandDelegate) {
    const result = historyCommandDelegate.redo()
    if (result.kind !== 'empty') markPerfAction('redo')
    if (result.kind === 'applied') {
      notifyUserEditCommitted()
      commitViewportInput(input)
    } else discardViewportInput(input)
    return result
  }
  if (useScene.temporal.getState().futureStates.length === 0) {
    discardViewportInput(input)
    return { kind: 'empty' }
  }
  markPerfAction('redo')
  const previewLayout = capturePreviewLayout()
  if (!replayStep('redo')) {
    discardViewportInput(input)
    return { kind: 'unavailable' }
  }
  refreshSceneAfterHistoryJump(previewLayout)
  notifyUserEditCommitted()
  commitViewportInput(input)
  return { kind: 'applied', persistence: 'local' }
}

/**
 * ⌘Z / ⌘⇧Z (undo/redo). Pointer-drag sessions intercept these in the capture
 * phase and cancel the gesture instead — mid-drag, "undo" means "abort what my
 * mouse is doing", never a history jump under a live pointer.
 */
export function isHistoryShortcut(e: KeyboardEvent) {
  return (e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z')
}
