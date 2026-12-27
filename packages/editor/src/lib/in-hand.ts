import { type AnyNodeId, emitter, runSceneHistoryDraftWrite, useScene } from '@pascal-app/core'
import useEditor, { type FloorplanSelectionTool } from '../store/use-editor'
import useInteractionScope, { getMovingNode } from '../store/use-interaction-scope'
import { cancelGestures, type GestureCancelReason } from './gesture-lifecycle'
import { isUnplaced } from './placement-metadata'

/**
 * Puts away whatever is in hand, whoever took it up, and all it brought. One thing is in hand at a
 * time: every way to take up something new calls this before it makes anything. Returns whether
 * anything was carried.
 */
export function putAway(reason: GestureCancelReason = 'cancel'): boolean {
  const held = cancelGestures(reason)
  const { kind } = useInteractionScope.getState().scope
  if (kind !== 'placing' && kind !== 'moving') return held
  const node = getMovingNode()
  // An armed tool shows a draft of its own, which undo leaves to it.
  if (!node && reason === 'history') return held
  emitter.emit('tool:cancel', reason === 'history' ? { history: true } : undefined)
  if (!node) return held
  if (getMovingNode()?.id === node.id) useEditor.getState().setMovingNode(null)
  // Its mover may not have come up yet to hear of it.
  const id = node.id as AnyNodeId
  if (useScene.getState().nodes[id] && isUnplaced(id))
    runSceneHistoryDraftWrite(() => useScene.getState().deleteNode(id))
  return true
}

/**
 * Takes up the select tool: V and its toolbar button. The terrace tool draws in select mode, so
 * the mode alone does not end what is in hand.
 */
export function takeSelectTool(tool: FloorplanSelectionTool = 'click'): void {
  putAway('mode')
  useEditor.getState().armToolMode({ mode: 'select' })
  useEditor.getState().setFloorplanSelectionTool(tool)
}
