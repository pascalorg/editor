import type { AnyNode, AnyNodeId } from '@pascal-app/core'
import type * as THREE from 'three'
import type useViewer from '../../../store/use-viewer'
import type { StoreyPlanner } from '../storey-plan-frame'

export type InteriorCullViewerState = Pick<
  ReturnType<typeof useViewer.getState>,
  | 'isolatedZoneId'
  | 'levelMode'
  | 'wallMode'
  | 'hideLevelsAboveSelection'
  | 'showCeilingTops'
  | 'selection'
  | 'hoveredId'
  | 'shading'
> &
  Partial<
    Pick<
      ReturnType<typeof useViewer.getState>,
      | 'geometryRevision'
      | 'renderContext'
      | 'renderQuality'
      | 'walkthroughMode'
      | 'walkthroughMovement'
      | 'sectionEnabled'
      | 'xrayFamily'
    >
  >

// The viewer enables floor selection even at full height. Only a selected
// level actually cuts the building. Keep the editor's independent cutaway veto.
export function hasFloorCut(viewer: InteriorCullViewerState) {
  return (
    viewer.hideLevelsAboveSelection &&
    (viewer.renderContext !== 'viewer' || viewer.selection.levelId !== null)
  )
}

export type InteriorCullUpdateOptions = {
  /** Logical viewport height for the beauty camera. Absent for position-only queries. */
  viewportHeight?: number
  /** Require daylight for the legacy distance and screen-size proofs. */
  requireDaylightMirror?: boolean
  /** Override orthographic camera check when passing a plain `Vector3`. */
  isOrthographic?: boolean
  /** Synchronous capture override emitted via `thumbnail:before-capture`. */
  captureActive?: boolean
  /** Active engine DRS ratio, independent of the logical viewport height. */
  radiusScale?: number
  /** Spread rebuilds nobody asked for over frames. Other callers get complete answers. */
  sliced?: boolean
  /** The eye moves: keep each draw's last answer until the eye could have changed it. */
  moving?: boolean
  planStoreys?: StoreyPlanner
}

export type InteriorCullController = {
  update: (
    cameraOrPos: THREE.Camera | THREE.Vector3,
    nodes?: Readonly<Record<string, AnyNode>>,
    viewer?: InteriorCullViewerState,
    options?: InteriorCullUpdateOptions,
  ) => boolean
  readonly movementMargin: number
  readonly revealsPending: boolean
  updateRingFrame: (pos: THREE.Vector3, radiusScale: number) => boolean
  bypass: (pos: THREE.Vector3, radiusScale: number) => boolean
  restoreAll: () => boolean
  hasStructureDrift: (nodes?: Readonly<Record<string, AnyNode>>) => boolean
}

export function isWalkCamera(
  camera: THREE.Camera | THREE.Vector3,
  viewer: InteriorCullViewerState,
) {
  return (
    viewer.walkthroughMode === true &&
    viewer.walkthroughMovement !== 'drone' &&
    (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true
  )
}

/** What is selected or hovered stays drawn, with everything that hosts it. */
export function collectProtectedIds(
  selectedIds: readonly string[],
  hoveredId: string | null,
  nodes: Readonly<Record<string, AnyNode>>,
  protectedIds: Set<string>,
) {
  protectedIds.clear()
  const markChain = (startId: string | null | undefined) => {
    let cursor = startId ?? null
    while (cursor && !protectedIds.has(cursor)) {
      protectedIds.add(cursor)
      cursor = nodes[cursor as AnyNodeId]?.parentId ?? null
    }
  }
  for (const id of selectedIds) markChain(id)
  if (hoveredId) markChain(hoveredId)
}
