import type { EditGuard } from '../agent-tools/acknowledge'
import { refuse } from '../agent-tools/refusal'
import { planRampWrite } from '../lib/ramp-terrain'
import { AnyNode } from '../schema'
import { hasNativeTrait, isNativeWall } from '../schema/element-base-kinds'
import { constrainWallCurveOffsetToAvoidIntersections } from '../systems/wall/wall-curve'
import { achievedChanges } from './achieved'
import { scriptedFieldRefusal } from './add-object'
import { applySceneChanges } from './apply-changes'
import { fillLevelHeights } from './level-height-fill'
import { unknownMaterialPresetRefusal } from './material-preset'
import { guardNodeIdentity } from './node-identity'
import { honestNodePatch } from './node-patch'
import { withoutPlannedFields } from './planned-fields'
import { seatWrittenRoofs } from './roof-writes'
import { guardSceneLoss } from './scene-loss'
import { queryNodes } from './scene-queries'
import { lawnPatchFacts } from './site-works'
import { guardTransversalHosts } from './transversal-host'
import type { AgentOperation, NodeWrite, SceneChanges } from './types'

export type UpdateNodeInput = {
  id: string
  data: Record<string, unknown>
  acknowledge?: EditGuard[]
}

function opsToChanges(ops: readonly NodeWrite[]): SceneChanges {
  const create = ops.flatMap((write) =>
    write.op === 'create' ? [{ node: write.node, parentId: write.parentId }] : [],
  )
  const update = ops.flatMap((write) =>
    write.op === 'update' ? [{ id: write.id, data: write.data }] : [],
  )
  return {
    ...(create.length ? { create } : {}),
    ...(update.length ? { update } : {}),
  }
}

/**
 * `update_node`: partial-update a node with the same validation, curve clamping, level height
 * fill, lawn facts, and roof-level seating across every agent surface.
 */
export const updateNode: AgentOperation<UpdateNodeInput> = (nodes, input, context) => {
  const { id } = input
  const node = nodes[id]
  if (!node) refuse('node_not_found', `Node "${id}" not found`, { id })
  const data = withoutPlannedFields(node, input.data, node)

  guardNodeIdentity(nodes, node, data)

  const scripted = scriptedFieldRefusal(node, data)
  if (scripted) refuse('scripted_field', scripted, { id })

  const preset = unknownMaterialPresetRefusal(data, node as Record<string, unknown>)
  if (preset) refuse('invalid_update', preset, { id })

  const written = honestNodePatch(node, data, {
    materials: context?.materials,
    acknowledge: input.acknowledge,
  })
  if (isNativeWall(node)) {
    for (const nestedKey of ['curtainWall', 'railing'] as const) {
      const patchObj = written[nestedKey]
      const prevObj = (node as Record<string, unknown>)[nestedKey]
      if (
        patchObj &&
        typeof patchObj === 'object' &&
        !Array.isArray(patchObj) &&
        prevObj &&
        typeof prevObj === 'object' &&
        !Array.isArray(prevObj)
      ) {
        written[nestedKey] = {
          ...(prevObj as Record<string, unknown>),
          ...(patchObj as Record<string, unknown>),
        }
      }
    }
  }
  const merged: Record<string, unknown> = { ...node, ...written }
  for (const [key, value] of Object.entries(written)) {
    if (value === undefined) delete merged[key]
  }
  const checked = AnyNode.safeParse(merged)
  const touched = checked.success
    ? []
    : checked.error.issues.filter((issue) => String(issue.path[0]) in data)
  if (touched.length > 0) {
    const issues = touched
      .slice(0, 4)
      .map((issue) => `${issue.path.join('.') || '(node)'}: ${issue.message}`)
      .join('; ')
    refuse('invalid_update', `Invalid update for ${node.type} "${node.id}": ${issues}`, { id })
  }

  if (isNativeWall(node) && typeof written.curveOffset === 'number')
    written.curveOffset = constrainWallCurveOffsetToAvoidIntersections(
      node,
      written.curveOffset,
      queryNodes(nodes, { type: 'wall' }).filter(isNativeWall),
    )

  const ops: NodeWrite[] = [{ op: 'update', id, data: written }]
  const notes = fillLevelHeights(ops, nodes)
  const lawnFacts = lawnPatchFacts(node, data, nodes)
  notes.push(...seatWrittenRoofs(ops, nodes))

  const changes = planRampWrite(id, written, nodes) ?? opsToChanges(ops)
  guardTransversalHosts(nodes, ops, context ?? {})
  guardSceneLoss(nodes, (scene) => applySceneChanges(scene, changes), input.acknowledge)

  let warning: string | undefined
  if (data.position) {
    if (node.type === 'item') {
      const attachTo = (node as { asset?: { attachTo?: string } }).asset?.attachTo
      if (attachTo === 'wall' || attachTo === 'wall-side' || attachTo === 'ceiling') {
        warning =
          `Node "${id}" is ${attachTo}-attached — its position is relative to the ${attachTo}, not world space. ` +
          `Ensure you are setting ${attachTo}-local coordinates (position[0] = along wall, position[1] = height for wall items; x/z in ceiling plane for ceiling items).`
      }
    } else if (hasNativeTrait(node, 'wallCut')) {
      warning =
        `${node.type} position is wall-local: position[0] = distance from wall start, position[1] = height. ` +
        'Do NOT set world-space coordinates. Use add_door/add_window to place new openings instead.'
    }
  }

  return {
    changes,
    result: {
      ok: true,
      message: `Updated node "${id}"`,
      ...(lawnFacts ? { lawnId: id, ...lawnFacts } : {}),
      ...(warning ? { warning } : {}),
      ...(notes.length ? { notes } : {}),
      achieved: achievedChanges(nodes, changes),
    },
  }
}
