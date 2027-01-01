import { useDrawnOverrides, useDrawnTransforms, useScene } from '@pascal-app/core'
import { pendingCompiledFrameCount } from '../../lib/compiled-frame-sync'
import { sectionActive } from '../../lib/section'
import { requestShadowUpdate } from '../../lib/shadow-cache'
import type useViewer from '../../store/use-viewer'
import { hasFloorCut } from './interior-cull/cull-view'

type ViewerState = ReturnType<typeof useViewer.getState>

/** An edit that republishes nothing must not mark an unrelated later publication as its result. */
const QUIET_SYNCS = 60

export type LinkedAuthoring = {
  inputs?: readonly unknown[]
  /** Someone changed the linked storeys, and the result has not been published yet. */
  requested: boolean
  quiet: number
}

export function createLinkedAuthoring(): LinkedAuthoring {
  return { requested: false, quiet: 0 }
}

/**
 * What a person changes. Geometry and registry revisions, playback, hover and the camera are left
 * out: those move while the scene hydrates or somebody merely looks around.
 */
export function readAuthoringInputs(
  nodes: Readonly<Record<string, unknown>>,
  viewer: ViewerState,
  templates: boolean,
  privateParts: unknown,
): readonly unknown[] {
  return [
    nodes,
    useDrawnTransforms.getState().transforms,
    useDrawnOverrides.getState().overrides,
    viewer.levelMode,
    viewer.wallMode,
    viewer.selection.levelId,
    viewer.hideLevelsAboveSelection,
    viewer.isolatedZoneId,
    hasFloorCut(viewer),
    sectionActive(viewer),
    templates,
    privateParts,
  ]
}

/** Compared with the last sync that saw them, not with the last one that published. */
export function trackLinkedAuthoring(state: LinkedAuthoring, inputs: readonly unknown[]) {
  const previous = state.inputs
  state.inputs = inputs
  if (!previous || inputs.every((value, i) => value === previous[i])) return
  // A scene arriving in an empty document is a load.
  if (!Object.keys(previous[0] as object).length) return
  state.requested = true
  state.quiet = 0
}

/** `settled` is false while other parts of the same edit still wait for their turn. */
export function publishLinkedShadow(state: LinkedAuthoring, settled: boolean) {
  requestShadowUpdate('linked-publish', state.requested ? 'authoring' : 'derived')
  if (settled) state.requested = false
}

export function restLinkedAuthoring(state: LinkedAuthoring) {
  if (!state.requested) return
  const building = useScene.getState().dirtyNodes.size > 0 || pendingCompiledFrameCount() > 0
  state.quiet = building ? 0 : state.quiet + 1
  if (state.quiet >= QUIET_SYNCS) state.requested = false
}
