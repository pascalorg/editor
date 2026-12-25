import {
  type AngleHandle,
  type AnyNode,
  createSceneApi,
  type CanonicalHandleDescriptor as HandleDescriptor,
  hasRegistry3DMoveTool,
  isMovable,
  nodeRegistry,
  resolveSelectionProxyId,
  type SceneApi,
  TUNING,
  useScene,
} from '@pascal-app/core'
import { ownsRotationKey } from './node-rotation'

function resolveHandles(node: AnyNode): HandleDescriptor<AnyNode>[] {
  const handles = nodeRegistry.forNode(node)?.handles
  if (!handles) return []
  return (
    typeof handles === 'function' ? handles(node as never) : handles
  ) as HandleDescriptor<AnyNode>[]
}

/** The kind's yaw rotate handle: a wall-face spin is not a turn. */
export function getDirectRotateHandle(node: AnyNode): AngleHandle<AnyNode> | null {
  for (const handle of resolveHandles(node)) {
    if (
      handle.kind === 'angle' &&
      handle.shape === 'rotate' &&
      handle.rotationPlane !== 'node-normal'
    ) {
      return handle as AngleHandle<AnyNode>
    }
  }
  return null
}

/** Cmd-drag rotate follows the free-rotation rule: never on a node whose R flips or opens it. */
export function canDirectRotateNode(node: AnyNode): boolean {
  return (
    !ownsRotationKey(node) &&
    (getDirectRotateHandle(node) !== null ||
      nodeRegistry.forNode(node)?.capabilities?.rotatable !== undefined)
  )
}

const BESPOKE_SELECTION_MOVE_KINDS = new Set([
  'duct-segment',
  'duct-fitting',
  'pipe-segment',
  'pipe-fitting',
])

export const EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY = 'editorHandleHitArea'
/** On the hit area of a point: a ball about its middle, which is taken before any arrow. */
export const EDITOR_POINT_HIT_AREA_USER_DATA_KEY = 'editorPointHitArea'

export function pointerEventHitsEditorHandle(event: unknown): boolean {
  if (!event || typeof event !== 'object') return false
  const intersections = (
    event as {
      intersections?: readonly {
        object?: { userData?: Record<string, unknown> }
      }[]
    }
  ).intersections
  return (
    intersections?.some(
      (intersection) =>
        intersection.object?.userData?.[EDITOR_HANDLE_HIT_AREA_USER_DATA_KEY] === true,
    ) ?? false
  )
}

export function canDirectMoveNode(node: AnyNode): boolean {
  // These MEP kinds own move through bespoke selection rigs (latch cubes,
  // directional arrows, grid-driven previews). Sending body drags/clicks
  // through the generic direct-move handoff conflicts with that path and can
  // leave the editor appearing frozen while their mover waits for the wrong
  // gesture stream.
  if (BESPOKE_SELECTION_MOVE_KINDS.has(node.type)) return false
  // 3D direct move (Ctrl/Meta-drag, the move-cross grip) needs a move tool that
  // mounts in 3D — distinct from `isRegistryMovable`, which also accepts
  // floorplan-only movers (zone) for the 2D plan.
  if (!hasRegistry3DMoveTool(node)) return false
  // Bespoke movers (`affordanceTools.move`) own their constraints and often
  // deliberately omit `capabilities.movable` — only gate registry-movable
  // kinds on `isMovable`, so a per-node `movable.override` (e.g. a cabinet
  // run locked behind its selection proxy) can opt out of direct move.
  if (nodeRegistry.forNode(node)?.affordanceTools?.move) return true
  return isMovable(node)
}

export function shouldStartDirectMoveDrag({
  allowPlainDrag,
  commandModifier,
  handleOwnsPointer,
  nodeId,
  selectedIds,
}: {
  allowPlainDrag: boolean
  commandModifier: boolean
  handleOwnsPointer: boolean
  nodeId: string
  selectedIds: readonly string[]
}): boolean {
  if (handleOwnsPointer) return false
  if (commandModifier) return selectedIds.length === 1 && selectedIds[0] === nodeId
  return allowPlainDrag && selectedIds.length < 2
}

/**
 * The node a part follows: a piece its whole puts in place (a flight of a stair) has no move or
 * turn of its own, so both go to the whole.
 */
function placedWhole(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): AnyNode | null {
  const definition = nodeRegistry.forNode(node)
  if (!definition?.parametrics?.partOfParent || hasRegistry3DMoveTool(node)) return null
  return (node.parentId && nodes[node.parentId]) || null
}

export function resolveDirectManipulationNode(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): AnyNode {
  const target = nodes[resolveSelectionProxyId(node, nodes)] ?? node
  const whole = placedWhole(target, nodes)
  if (whole) return whole
  const parentFrame = nodeRegistry.forNode(target)?.capabilities?.movable?.parentFrame
  if (parentFrame?.independent) return target
  const parent = parentFrame?.resolveParent(target, nodes as Readonly<Record<string, AnyNode>>)
  return parent && canDirectRotateNode(parent) ? parent : target
}

export function resolveMoveActionNode(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): AnyNode {
  const whole = placedWhole(node, nodes)
  if (whole) return whole
  const parentFrame = nodeRegistry.forNode(node)?.capabilities?.movable?.parentFrame
  if (parentFrame?.independent) return node
  const parent = parentFrame?.resolveParent(node, nodes as Readonly<Record<string, AnyNode>>)
  return parent && (parent.type === node.type || canDirectRotateNode(parent)) ? parent : node
}

export function snapDirectRotationDelta(delta: number, free: boolean): number {
  return free ? delta : Math.round(delta / TUNING.turn.step) * TUNING.turn.step
}

export function resolveDirectRotationDragDelta(
  startX: number,
  clientX: number,
  radiansPerPixel: number,
  free: boolean,
): number {
  return snapDirectRotationDelta((startX - clientX) * radiansPerPixel, free)
}

export function resolveDirectRotationPatch(
  node: AnyNode,
  delta: number,
  sceneApi: SceneApi = createSceneApi(useScene),
): Partial<AnyNode> | null {
  const rotateHandle = getDirectRotateHandle(node)
  if (rotateHandle) {
    return rotateHandle.apply(node, delta, sceneApi) as Partial<AnyNode>
  }

  const rotation = (node as { rotation?: unknown }).rotation
  if (typeof rotation === 'number') {
    return { rotation: rotation - delta } as Partial<AnyNode>
  }
  if (Array.isArray(rotation)) {
    const [rx = 0, ry = 0, rz = 0] = rotation as [number?, number?, number?]
    return { rotation: [rx, ry - delta, rz] } as Partial<AnyNode>
  }
  return null
}
