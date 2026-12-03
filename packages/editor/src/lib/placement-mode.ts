import { useViewer } from '@pascal-app/viewer'
import useEditor, { type PlacementMode } from '../store/use-editor'

/**
 * Build placement modes. On level places on the level selected in the viewer, and
 * a host on any other level is passed over. Free placement takes any host the
 * cursor points at, and the placed node goes on that host's level.
 */
export const PLACEMENT_MODES: readonly PlacementMode[] = ['level', 'free']

export function getPlacementMode(): PlacementMode {
  return useEditor.getState().placementMode
}

/** Whether a Build tool may place on a host whose level is `hostLevelId`. */
export function placementAcceptsLevel(hostLevelId: string | null | undefined): boolean {
  if (getPlacementMode() === 'free') return Boolean(hostLevelId)
  return hostLevelId === useViewer.getState().selection.levelId
}
