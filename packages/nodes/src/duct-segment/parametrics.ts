import type { AnyNode, ParametricDescriptor } from '@pascal-app/core'
import { type AnyNodeId, defaultI18n, linkedPortLinks } from '@pascal-app/core'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import { Vector3 } from 'three'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import { findAutomaticRunEndCapIds } from '../shared/automatic-run-end-cap'
import { fittingDeletionPlansForRun } from '../shared/fitting-deletion-cleanup'
import { isPortKind, linkedScenePorts } from '../shared/linked-port'
import { editDuct } from './edit-operation'
import { rollToContinueAcrossElbow } from './profile'
import type { DuctSegmentNode } from './schema'

/**
 * Cross-section roll that keeps this run continuous through a fitting
 * mated at either endpoint — the same continuity the draw tool computes
 * for freshly drawn risers (`rollToContinueAcrossElbow`), recovered here
 * for runs whose shape is flipped to rect AFTER they were drawn. Without
 * it a riser falls back to the world-axis orientation and its profile
 * lands 90° off the elbow it rises from. Returns null when no fitting is
 * mated (roll 0 — the natural horizontal orientation — is correct).
 */
function rollFromMatedFitting(
  duct: DuctSegmentNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): number | null {
  if (duct.path.length < 2) return null
  const first = duct.path[0]!
  const last = duct.path[duct.path.length - 1]!
  const ends = [
    { point: first, away: duct.path[1]! },
    { point: last, away: duct.path[duct.path.length - 2]! },
  ]
  for (const link of linkedPortLinks(duct, (id) => nodes[id])) {
    const fitting = nodes[link.target]
    if (!isPortKind(fitting, 'duct-fitting') || fitting.fittingType === 'reducer') continue
    const ports = getDuctFittingPorts(fitting)
    const mated = ports.find((p) => p.id === link.targetPort)
    if (!mated) continue
    const end = ends[link.port === 'start' ? 0 : 1]!
    const source = ports.find((p) => p.id !== mated.id && p.id !== 'branch')
    if (!source) continue
    const sourcePort = linkedScenePorts(fitting, source.id, nodes)[0]
    const sourceNode = sourcePort && nodes[sourcePort.nodeId]
    const srcDuct = isPortKind(sourceNode, 'duct-segment') ? sourceNode : undefined
    const newDir = new Vector3(
      end.away[0] - end.point[0],
      end.away[1] - end.point[1],
      end.away[2] - end.point[2],
    )
    if (newDir.lengthSq() < 1e-10) continue
    newDir.normalize()
    // Only steep runs are ambiguous (world-axis fallback); a
    // horizontal run's roll-0 orientation is already canonical, and
    // re-deriving it from a possibly-stale riser roll would corrupt it.
    if (Math.abs(newDir.y) < Math.SQRT1_2) continue
    const srcRoll = srcDuct && srcDuct.shape !== 'round' ? srcDuct.roll : 0
    const srcDir = new Vector3(...source.direction)
    return rollToContinueAcrossElbow(srcDir, srcRoll, srcDir, newDir)
  }
  return null
}

export const ductSegmentParametrics: ParametricDescriptor<DuctSegmentNode> = {
  target: {
    actions: (_node, { sceneApi }) => {
      const plan = (n: DuctSegmentNode) => {
        if (n.shape === 'round' || n.width === n.height || !sceneApi.applyChanges) return
        try {
          return editDuct(
            sceneApi.nodes(),
            { nodeId: n.id, action: 'resize', width: n.height, height: n.width },
            { activeLevelId: n.parentId },
          ).changes
        } catch (error) {
          if (!isAgentRefusal(error)) throw error
          return
        }
      }
      return [
        {
          label: defaultI18n._(
            /* i18n */ {
              id: 'node.ductFitting.inspectorEditors.swapWH',
              message: 'Swap W/H',
            },
          ),
          enabledIf: (n) => Boolean(plan(n)),
          onClick: (n) => {
            const changes = plan(n)
            if (!changes) return
            sceneApi.applyChanges?.({
              create: changes.create?.map((entry) => ({
                ...entry,
                parentId: entry.parentId as AnyNodeId | undefined,
              })),
              update: changes.update?.map((entry) => ({ ...entry, id: entry.id as AnyNodeId })),
              delete: changes.delete as AnyNodeId[] | undefined,
            })
          },
        },
      ]
    },
  },
  // Flipping a drawn run to rect / oval recovers the cross-section roll
  // the draw tool would have computed — risers re-orient to stay
  // continuous through the elbow they turn off instead of snapping to
  // the world-axis fallback. Spiral is a round-only construction, so a
  // non-round run can never hold it: leaving round (or picking spiral on
  // a rect / oval run) falls back to plain sheet metal.
  derive: (next, patch, _previous, nodes = {}) => {
    const out: Partial<DuctSegmentNode> = next.autoHangers
      ? {
          hangerStyle: next.hangerStyle ?? 'single',
          hangerSpacing: next.hangerSpacing ?? 1.5,
          hangerMaxReach: next.hangerMaxReach ?? 2,
        }
      : {}
    if (next.ductMaterial === 'spiral' && next.shape !== 'round') {
      out.ductMaterial = 'sheet-metal'
    }
    if ('shape' in patch && next.shape !== 'round') {
      const roll = rollFromMatedFitting(next, nodes)
      if (roll !== null) out.roll = roll
    }
    return out
  },
  onDelete: (duct, nodes, _pendingDeleteIds, requestedDeleteIds) =>
    fittingDeletionPlansForRun(duct, nodes, requestedDeleteIds, true).flatMap(
      (plan) => plan.updates,
    ),
  onDeleteCascade: (duct, nodes, _pendingDeleteIds, requestedDeleteIds) => {
    const plans = fittingDeletionPlansForRun(duct, nodes, requestedDeleteIds, false)
    const absorbed = plans.some((plan) => plan.cascadeDeleteIds.includes(duct.id))
    return [
      ...(absorbed ? [] : findAutomaticRunEndCapIds(duct.id, nodes, 'duct-fitting')),
      ...plans.flatMap((plan) =>
        plan.deleteFitting ? [plan.fittingId, ...plan.cascadeDeleteIds] : [],
      ),
    ]
  },
  trailingSection: () => import('./edit-inspector'),
  groups: [
    {
      label: 'Hangers',
      fields: [
        { key: 'autoHangers', label: 'Auto hangers', kind: 'boolean' },
        {
          key: 'hangerStyle',
          label: 'Hanger lines',
          kind: 'enum',
          options: ['single', 'double'],
          display: 'segmented',
          visibleIf: (n) => !!n.autoHangers,
        },
        {
          key: 'hangerSpacing',
          label: 'Spacing',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1000,
          step: 0.1,
          visibleIf: (n) => !!n.autoHangers,
        },
        {
          key: 'hangerMaxReach',
          label: 'Maximum reach',
          kind: 'number',
          unit: 'm',
          min: 0.01,
          max: 1000,
          step: 0.1,
          visibleIf: (n) => !!n.autoHangers,
        },
      ],
    },
    {
      label: 'Air',
      fields: [
        {
          key: 'system',
          kind: 'enum',
          options: ['supply', 'return'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Construction',
      fields: [
        {
          key: 'ductMaterial',
          kind: 'enum',
          options: ['sheet-metal', 'spiral', 'flex', 'duct-board'],
        },
        {
          key: 'seamDetail',
          kind: 'boolean',
          // Only meaningful where a body detail exists: round spiral
          // (lock seam) and round flex (wire corrugation).
          visibleIf: (n) =>
            n.shape === 'round' && (n.ductMaterial === 'spiral' || n.ductMaterial === 'flex'),
        },
        {
          key: 'insulated',
          kind: 'boolean',
        },
        {
          key: 'insulationR',
          kind: 'number',
          min: 0,
          max: 8,
          step: 0.5,
          visibleIf: (n) => n.insulated,
        },
      ],
    },
  ],
}
