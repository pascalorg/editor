import { findLevelAncestorId } from '../../lib/node-ancestry'
import type { DuplicateSubtreeCloneArgs, FloorPlacedFootprint } from '../../registry/types'
import type {
  AnyNode,
  AnyNodeId,
  BlockNode,
  CabinetModuleNode,
  CabinetNode,
  ShelfNode,
} from '../../schema'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
type Vec3 = [number, number, number]
export const yaw = (rotation: number): Vec3 => [0, rotation, 0]

/** A block's local bounds from its topology. */
export function blockBounds(node: BlockNode): { size: Vec3; center: Vec3 } {
  const positions = node.topology?.vertices?.map((vertex) => vertex.position) ?? []
  if (positions.length === 0) return { size: [0, 0, 0], center: [0, 0, 0] }
  const min = [0, 1, 2].map((axis) => Math.min(...positions.map((p) => p[axis] ?? 0)))
  const max = [0, 1, 2].map((axis) => Math.max(...positions.map((p) => p[axis] ?? 0)))
  return {
    size: [0, 1, 2].map((axis) => (max[axis] ?? 0) - (min[axis] ?? 0)) as Vec3,
    center: [0, 1, 2].map((axis) => ((min[axis] ?? 0) + (max[axis] ?? 0)) / 2) as Vec3,
  }
}

const BLOCK_ON_FLOOR_MAX_BOTTOM = 0.1
const BLOCK_ON_FLOOR_MIN_TOP = 0.01

/**
 * Floor collision is for blocks standing on the floor. Soffits, vaults, gutters and mantels hang
 * above floor placements, and foundation pads sit under the floor, so neither blocks furniture
 * nor gets refused when moved.
 */
export function blockRestsOnFloor(node: BlockNode): boolean {
  const { size, center } = blockBounds(node)
  const bottom = node.position[1] + center[1] - size[1] / 2
  const top = node.position[1] + center[1] + size[1] / 2
  return bottom <= BLOCK_ON_FLOOR_MAX_BOTTOM && top > BLOCK_ON_FLOOR_MIN_TOP
}

export function blockFootprintPosition(node: BlockNode, center: Vec3): Vec3 {
  const cos = Math.cos(node.rotation)
  const sin = Math.sin(node.rotation)
  return [
    node.position[0] + center[0] * cos + center[2] * sin,
    node.position[1],
    node.position[2] - center[0] * sin + center[2] * cos,
  ]
}

function clampShelfDim(value: unknown, lo: number, hi: number, fallback: number): number {
  const v = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(Math.max(v, lo), hi)
}

/** A shelf with every dimension held inside the range the shelf tool allows. */
export function sanitizeShelfDimensions(node: ShelfNode): ShelfNode {
  return {
    ...node,
    width: clampShelfDim(node.width, 0.3, 3.0, 1.2),
    depth: clampShelfDim(node.depth, 0.1, 1.0, 0.3),
    thickness: clampShelfDim(node.thickness, 0.01, 0.1, 0.04),
    height: clampShelfDim(node.height, 0.05, 2.5, 0.9),
    rows: Math.round(clampShelfDim(node.rows, 1, 8, 1)),
    columns: Math.round(clampShelfDim(node.columns, 1, 6, 1)),
  }
}

type CabinetHeightFields = Pick<
  CabinetNode,
  'showPlinth' | 'plinthHeight' | 'carcassHeight' | 'withCountertop' | 'countertopThickness'
>

/** A cabinet's height from the floor: plinth, carcass and countertop. */
export function totalCabinetHeight(node: CabinetHeightFields) {
  return (
    (node.showPlinth ? node.plinthHeight : 0) +
    node.carcassHeight +
    (node.withCountertop ? node.countertopThickness : 0)
  )
}

/** A module's height, with a top cabinet or trim above it. */
export function cabinetModuleTotalHeight(node: CabinetModuleNode): number {
  return (
    totalCabinetHeight(node) +
    (node.topFinish === 'top-cabinet' || node.topFinish === 'trim' ? node.topFinishHeight : 0)
  )
}

/** A cabinet nested in another stands on that one, not on the floor. */
export function hasCabinetParentId(node: Pick<CabinetNode, 'parentId'>): boolean {
  const parentId = node.parentId
  return (
    typeof parentId === 'string' &&
    (parentId.startsWith('cabinet_') || parentId.startsWith('cabinet-module_'))
  )
}

function composedPose(parent: Readonly<Vec3>, parentYaw: number, child: readonly number[]): Vec3 {
  const cos = Math.cos(parentYaw)
  const sin = Math.sin(parentYaw)
  const [x = 0, y = 0, z = 0] = child
  return [parent[0] + x * cos + z * sin, parent[1] + y, parent[2] - x * sin + z * cos]
}

function appendCabinetFootprints(
  run: CabinetNode,
  nodes: Nodes,
  parentPosition: Vec3,
  parentYaw: number,
  footprints: FloorPlacedFootprint[],
) {
  const runPosition = composedPose(parentPosition, parentYaw, run.position)
  const runYaw = parentYaw + run.rotation
  const children = (run.children ?? []).map((id) => nodes[id as AnyNodeId])
  const modules = children.filter(
    (child): child is CabinetModuleNode => child?.type === 'cabinet-module',
  )
  for (const module of modules)
    footprints.push({
      position: composedPose(runPosition, runYaw, module.position),
      dimensions: [module.width, cabinetModuleTotalHeight(module), module.depth],
      rotation: yaw(runYaw + module.rotation),
    })
  if (!modules.length)
    footprints.push({
      position: runPosition,
      dimensions: [run.width, totalCabinetHeight(run), run.depth],
      rotation: yaw(runYaw),
    })
  for (const child of children)
    if (child?.type === 'cabinet')
      appendCabinetFootprints(child, nodes, runPosition, runYaw, footprints)
}

/** A cabinet run's footprints: one per module, through any runs nested in it. */
export function cabinetFloorPlacedFootprints(
  node: CabinetNode,
  nodes?: Nodes,
): FloorPlacedFootprint[] {
  if (!nodes)
    return [
      {
        position: [...node.position],
        dimensions: [node.width, totalCabinetHeight(node), node.depth],
        rotation: yaw(node.rotation),
      },
    ]
  const footprints: FloorPlacedFootprint[] = []
  appendCabinetFootprints(node, nodes, [0, 0, 0], 0, footprints)
  return footprints
}

export function isCabinetDuplicableNode(
  node: AnyNode | null | undefined,
): node is CabinetModuleNode | CabinetNode {
  return (
    (node?.type === 'cabinet' || node?.type === 'cabinet-module') &&
    Array.isArray(node.position) &&
    typeof node.rotation === 'number'
  )
}
export function composeCabinetDuplicatePose(
  position: readonly [number, number, number],
  rotation: number,
  child: readonly [number, number, number],
  yaw: number,
) {
  return { position: composedPose(position, rotation, child), rotation: rotation + yaw }
}
export function cabinetDuplicateWorldPose(node: AnyNode, nodes: Nodes) {
  if (!isCabinetDuplicableNode(node)) return null
  const stack = [node]
  const seen = new Set([node.id])
  let parent = node.parentId && nodes[node.parentId]
  while (parent && isCabinetDuplicableNode(parent)) {
    if (seen.has(parent.id)) return null
    seen.add(parent.id)
    stack.push(parent)
    parent = parent.parentId && nodes[parent.parentId]
  }
  const root = stack.pop()!
  let pose = { position: [...root.position] as Vec3, rotation: root.rotation }
  for (const child of stack.reverse())
    pose = composeCabinetDuplicatePose(pose.position, pose.rotation, child.position, child.rotation)
  return pose
}

/** A nested run is placed in the storey frame and drops the source corner's ownership. */
export function prepareCabinetSubtreeClone({
  nodes,
  root,
  rootId,
  descendants,
}: DuplicateSubtreeCloneArgs) {
  const clean = (node: AnyNode) => {
    const metadata = node.metadata
    const {
      cabinetCornerDerivedRun: _,
      cabinetCornerSourceLink: _link,
      nodeSelectionProxyId: _proxy,
      ...rest
    } = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
    return { ...node, metadata: rest } as AnyNode
  }
  const nested =
    root.type === 'cabinet' && root.parentId && isCabinetDuplicableNode(nodes[root.parentId])
  const pose = nested ? cabinetDuplicateWorldPose(root, nodes) : null
  const parentId = nested ? (findLevelAncestorId(rootId, nodes) ?? undefined) : undefined
  return {
    root: { ...clean(root), ...pose, ...(parentId ? { parentId } : {}) } as AnyNode,
    descendants: descendants.map(clean),
    parentId: parentId as AnyNodeId | undefined,
  }
}
