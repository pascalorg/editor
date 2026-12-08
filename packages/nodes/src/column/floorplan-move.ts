import {
  type AnyNode,
  type AnyNodeId,
  type ColumnNode,
  collectAlignmentAnchors,
  type FloorplanMoveTarget,
  type FloorplanMoveTargetSession,
  movingFootprintAnchors,
  type PlanBindingSnapResult,
  sceneRegistry,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  applyFloorplanAlignment,
  buildIntentPlanCommitPatch,
  getFloorStackPreviewPosition,
  isGridSnapActive,
  isMagneticSnapActive,
  publishIntentPlanSnap,
  resolveIntentPlanMoveSnap,
  triggerSFX,
  useAlignmentGuides,
  useEditor,
  type WallPlanPoint,
} from '@pascal-app/editor'
import { createFloorplanCursorResolver } from '../shared/floorplan-cursor'
import { isManagedColumn } from './edit-policy'

/**
 * 2D floor-plan move handler for column. Columns need the same footprint-edge
 * alignment as shelf / item, plus intent plan-binding snaps driven by
 * `def.intent.plan`, previewing through live transforms and committing once on
 * release so the overlay does not churn the scene store on every pointermove.
 *
 * Column stores rotation as a scalar (not a tuple); position is `[x, y, z]`.
 */
export const columnFloorplanMoveTarget: FloorplanMoveTarget<ColumnNode> = ({ node, nodes }) => {
  if (isManagedColumn(node))
    return { affectedIds: [], apply() {}, canCommit: () => false, commit() {} }
  const columnId = node.id as AnyNodeId
  const originalPosition: [number, number, number] = [...node.position] as [number, number, number]
  const rotationY = node.rotation ?? 0
  const resolveCursor = createFloorplanCursorResolver({
    original: [originalPosition[0], originalPosition[2]],
    metadata: node.metadata,
  })
  let lastPosition: [number, number, number] = originalPosition
  let lastPlanSnap: PlanBindingSnapResult | null = null
  let lastSnapKey: string | null = null

  // Alignment candidates gathered once — scene is stable during the drag.
  const candidates = collectAlignmentAnchors(nodes, columnId)

  const session: FloorplanMoveTargetSession = {
    affectedIds: [columnId],
    apply({ planPoint }) {
      const snap = (value: number) => {
        if (!isGridSnapActive()) return value
        const step = useEditor.getState().gridSnapStep
        return Math.round(value / step) * step
      }
      // Resolve datum binding snaps against the unquantized cursor proposal BEFORE grid
      // quantization so an off-grid crossing (e.g. 0.25/0.25 on a 0.5 m grid) binds both axes.
      const rawPoint = resolveCursor(planPoint) as WallPlanPoint
      const liveNodes = useScene.getState().nodes
      const liveColumn = (liveNodes[columnId] as ColumnNode | undefined) ?? node
      const planSnap = resolveIntentPlanMoveSnap({
        node: liveColumn,
        nodes: liveNodes,
        point: rawPoint,
        levelId: liveColumn.parentId ?? null,
        enabled: isGridSnapActive() || isMagneticSnapActive(),
      })
      lastPlanSnap = planSnap

      let coordinated: [number, number]
      if (planSnap && !planSnap.willUnbind) {
        coordinated = planSnap.point
        useAlignmentGuides.getState().set([])
        publishIntentPlanSnap(planSnap)
      } else {
        const gridSnapped = resolveCursor(planPoint, { snap }) as WallPlanPoint
        publishIntentPlanSnap(planSnap)
        // Figma-style alignment layered on the active snap mode.
        const { point: snapped } = applyFloorplanAlignment(
          gridSnapped,
          movingFootprintAnchors(
            node as unknown as AnyNode,
            gridSnapped[0],
            gridSnapped[1],
            rotationY,
          ),
          candidates,
          { applySnap: isMagneticSnapActive() },
        )
        coordinated = [snapped[0], snapped[1]]
      }

      const next: [number, number, number] = [coordinated[0], originalPosition[1], coordinated[1]]
      lastPosition = next

      const snapKey = `${coordinated[0]},${coordinated[1]}`
      if (snapKey !== lastSnapKey) {
        triggerSFX('sfx:grid-snap')
        lastSnapKey = snapKey
      }
      const visualPosition = getFloorStackPreviewPosition({
        node,
        position: next,
        rotation: rotationY,
        levelId: node.parentId ?? null,
      })
      sceneRegistry.nodes.get(columnId)?.position.set(...visualPosition)
      useLiveTransforms.getState().set(columnId, {
        position: next,
        rotation: rotationY,
      })
    },
    canCommit() {
      const live = useScene.getState().nodes[columnId] as ColumnNode | undefined
      if (live?.type !== 'column') return false
      const moved = !(
        lastPosition[0] === originalPosition[0] && lastPosition[2] === originalPosition[2]
      )
      const bindingPatch = buildIntentPlanCommitPatch(live, lastPlanSnap)
      return moved || 'planBinding' in bindingPatch
    },
    commit() {
      const live = useScene.getState().nodes[columnId] as ColumnNode | undefined
      const planBindingPatch = live ? buildIntentPlanCommitPatch(live, lastPlanSnap) : {}
      useAlignmentGuides.getState().clear()
      useScene.getState().updateNodes([
        {
          id: columnId,
          data: {
            position: lastPosition,
            ...planBindingPatch,
          } as Partial<AnyNode>,
        },
      ])
    },
  }
  return session
}
