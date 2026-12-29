import { refuse } from '../agent-tools/refusal'
import { wallOpeningOf } from '../building/wall-opening-of'
import { planWallOpening, type WallOpeningInput } from '../building/wall-openings'
import { isNativeWall } from '../schema/element-base-kinds'
import type { AnyNode } from '../schema/types'
import { type Achieved, achievedChanges } from './achieved'
import { refuseLinkedHost } from './linked-level-guard'
import type { AgentOperation, SceneChanges, SceneNodes } from './types'

/**
 * add_door and add_window for every surface: the editor's placement rules (`planWallOpening`),
 * the node to create, and the one result the MCP and the chat both pass through as it is.
 */
export function addWallOpening(nodes: SceneNodes, input: WallOpeningInput) {
  const plan = planWallOpening(nodes as never, input)
  refuseLinkedHost(nodes, plan.wallId, `a ${input.kind}`)
  const changes: SceneChanges = {
    create: [{ node: plan.node as never, parentId: plan.wallId }],
  }
  return {
    changes,
    result: {
      ok: true as const,
      ...(input.kind === 'door' ? { doorId: plan.node.id } : { windowId: plan.node.id }),
      wallId: plan.wallId,
      localX: plan.localX,
      t: plan.t,
      wallLength: plan.wallLength,
      clamped: plan.clamped,
      coordinateSystem: 'wall-local-meters' as const,
      ...(plan.sillHeight === undefined ? {} : { sillHeight: plan.sillHeight }),
      ...openingClearWidth(plan.node),
      message: `Added ${input.kind} "${plan.node.name}" on wall ${plan.wallId}${plan.clamped ? ', slid to fit' : ''}`,
      achieved: achievedChanges(nodes, changes),
    },
  }
}

const mm = (value: number) => Math.round(value * 1000) / 1000

/**
 * The passage an opening leaves fully open, as its panel shows it: `clearWidth` and the
 * door-local `clearSpan` it spans (off-centre for a single leaf or uneven side panels), from its
 * kind's `wallOpening.clearPassage` (an automatic sliding door). Empty for any other opening,
 * whose clear width is not reported yet.
 */
export function openingClearWidth(
  node: AnyNode,
): { clearWidth: number; clearSpan: { left: number; right: number } } | Record<string, never> {
  const span = wallOpeningOf(node.type)?.clearPassage?.(node)
  if (!span) return {}
  return {
    clearWidth: mm(span.right - span.left),
    clearSpan: { left: mm(span.left), right: mm(span.right) },
  }
}

type BatchOpeningInput = Omit<WallOpeningInput, 'kind'> & { nodeId?: string }

function openingInBatch(kind: WallOpeningInput['kind']): AgentOperation<BatchOpeningInput> {
  return (nodes, input) => {
    if (input.nodeId !== undefined || input.code !== undefined)
      refuse(
        'scripted_opening_not_batchable',
        `Call add_${kind} directly to create a scripted ${kind} or rebuild an existing one. Only native creation is available in run_batch.`,
      )
    return addWallOpening(nodes, { kind, ...input })
  }
}

export const addDoorInBatch = openingInBatch('door')
export const addWindowInBatch = openingInBatch('window')

type PlacedOpening = {
  type: string
  name?: string
  position: [number, number, number]
  height: number
  wallId?: string
}

/**
 * add_door / add_window with a nodeId, rebuilt from its script: the same answer as a new opening,
 * read from where it stands after the rebuild, with what the script reported.
 */
export function rebuiltOpeningResult(
  nodesAfter: SceneNodes,
  nodeId: string,
  summary: Record<string, unknown>,
  achieved: Achieved,
) {
  const node = nodesAfter[nodeId] as unknown as PlacedOpening
  const wall = node.wallId
    ? (nodesAfter[node.wallId] as unknown as { type: string; start: number[]; end: number[] })
    : undefined
  const wallLength = isNativeWall(wall)
    ? Math.hypot(wall.end[0]! - wall.start[0]!, wall.end[1]! - wall.start[1]!)
    : 0
  return {
    ok: true as const,
    ...(node.type === 'door' ? { doorId: nodeId } : { windowId: nodeId }),
    wallId: node.wallId ?? '',
    localX: node.position[0],
    t: wallLength ? node.position[0] / wallLength : 0,
    wallLength,
    clamped: false,
    coordinateSystem: 'wall-local-meters' as const,
    ...(node.type === 'window' ? { sillHeight: node.position[1] - node.height / 2 } : {}),
    message: `Rebuilt ${node.type} "${node.name ?? nodeId}" from its script`,
    ...summary,
    achieved,
  }
}
