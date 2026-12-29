import type { BuiltInKind } from '../ingress/family-versions'
import { nodeRegistry } from '../registry/registry'
import type { FrameContext } from '../registry/types'
import { elementBaseKind } from '../schema/element-base-kinds'
import { isGeneralElement } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import {
  ceilingFrame,
  chimneyFrame,
  elementFrame,
  inPlanMode,
  itemFrame,
  openingFrame,
  roofSurfaceFrame,
  slabFrame,
  stackedLevelFrame,
  stairSegmentFrame,
  storedPlacementFrame,
  unitFrame,
  wallFrame,
} from './node-frames'
import type { QueryNodes } from './query'
import { composeFrames, type Frame, IDENTITY_FRAME } from './spatial'

type Nodes = Readonly<Record<string, AnyNode>>
type NodeFrame = (node: AnyNode, ctx: FrameContext) => Frame | null
type Placement = { pose: Frame | null; host: Frame }

/** Core's frame for every kind of its node union: what a host with no definitions resolves. */
const BUILTIN_FRAMES: {
  [K in BuiltInKind]: (node: Extract<AnyNode, { type: K }>, ctx: FrameContext) => Frame | null
} = {
  site: storedPlacementFrame,
  'terrain-tile': storedPlacementFrame,
  'terrain-break': storedPlacementFrame,
  ramp: storedPlacementFrame,
  building: storedPlacementFrame,
  elevator: storedPlacementFrame,
  unit: unitFrame,
  level: stackedLevelFrame,
  'lean-to-extension': storedPlacementFrame,
  column: storedPlacementFrame,
  beam: storedPlacementFrame,
  'construction-dimension': storedPlacementFrame,
  block: storedPlacementFrame,
  'structural-grid': storedPlacementFrame,
  wall: (node, ctx) => (isGeneralElement(node) ? elementFrame(node, ctx) : wallFrame(node, ctx)),
  separator: storedPlacementFrame,
  'floor-opening': storedPlacementFrame,
  fence: storedPlacementFrame,
  'fence-gate': storedPlacementFrame,
  'fence-opening': storedPlacementFrame,
  cabinet: itemFrame,
  'cabinet-module': itemFrame,
  item: itemFrame,
  'procedural-item': itemFrame,
  'imported-mesh': storedPlacementFrame,
  zone: storedPlacementFrame,
  slab: slabFrame,
  hedge: storedPlacementFrame,
  lawn: storedPlacementFrame,
  planting: storedPlacementFrame,
  tree: storedPlacementFrame,
  rock: storedPlacementFrame,
  ceiling: ceilingFrame,
  roof: storedPlacementFrame,
  'roof-segment': storedPlacementFrame,
  shelf: itemFrame,
  stair: storedPlacementFrame,
  'stair-segment': stairSegmentFrame,
  scan: storedPlacementFrame,
  guide: storedPlacementFrame,
  measurement: storedPlacementFrame,
  spawn: storedPlacementFrame,
  window: (node, ctx) =>
    isGeneralElement(node) ? elementFrame(node, ctx) : openingFrame(node, ctx),
  door: (node, ctx) => (isGeneralElement(node) ? elementFrame(node, ctx) : openingFrame(node, ctx)),
  'roof-vent': storedPlacementFrame,
  cupola: storedPlacementFrame,
  gutter: storedPlacementFrame,
  chimney: (node, ctx) =>
    isGeneralElement(node) ? elementFrame(node, ctx) : chimneyFrame(node, ctx),
  'solar-panel': roofSurfaceFrame,
  skylight: roofSurfaceFrame,
  dormer: storedPlacementFrame,
  downspout: storedPlacementFrame,
  'duct-segment': storedPlacementFrame,
  'duct-fitting': storedPlacementFrame,
  'duct-terminal': storedPlacementFrame,
  'hvac-equipment': storedPlacementFrame,
  lineset: storedPlacementFrame,
  'liquid-line': storedPlacementFrame,
  'pipe-segment': storedPlacementFrame,
  'pipe-fitting': storedPlacementFrame,
  'pipe-trap': storedPlacementFrame,
  robot: storedPlacementFrame,
  element: elementFrame,
  'element-type': () => null,
}

/**
 * Walls and ceilings are placed in their level's coordinates, so the level-local walk ends at them
 * without reading their parent (a wall whose level record is missing still resolves).
 */
const LEVEL_PLACED = new Set<string>(['wall', 'ceiling'])

function own(nodes: QueryNodes, id: string): AnyNode | undefined {
  return Object.hasOwn(nodes, id) ? (nodes[id] as AnyNode) : undefined
}

/** The registered definition's frame, else core's for its kind, else the stored placement. */
export function nodeParentFrame(
  node: AnyNode,
  ctx: FrameContext,
  builtinOnly = ctx.builtinOnly,
): Frame | null {
  if (builtinOnly) {
    if (isGeneralElement(node)) return elementFrame(node, ctx)
    return (
      (BUILTIN_FRAMES[node.type as BuiltInKind] as NodeFrame | undefined) ?? storedPlacementFrame
    )(node, ctx)
  }
  if (isGeneralElement(node) && elementBaseKind(node.type)) return elementFrame(node, ctx)
  if (isGeneralElement(node)) return (nodeRegistry.forNode(node)?.frame ?? elementFrame)(node, ctx)
  const frameFor =
    nodeRegistry.forNode(node)?.frame ??
    (Object.hasOwn(BUILTIN_FRAMES, node.type)
      ? (BUILTIN_FRAMES[node.type as BuiltInKind] as NodeFrame)
      : storedPlacementFrame)
  return frameFor(node, ctx)
}

/** The context a frame reads; its parent is looked up only when the frame asks for it. */
function frameContext(parentId: string | null, nodes: Nodes, builtinOnly = false): FrameContext {
  let parent: AnyNode | null | undefined
  return {
    nodes,
    builtinOnly,
    get parent() {
      if (parent === undefined) parent = parentId ? (own(nodes, parentId) ?? null) : null
      return parent
    },
  }
}

/**
 * `id`'s placement on its parent's (`placeParent`): `pose` is its own frame, null when its kind
 * has no pose, and `host` the frame its children are placed in, its parent's when it has none.
 */
function place(
  id: string,
  nodes: Nodes,
  seen: Set<string>,
  levelLocal: boolean,
  placeParent: (parentId: string) => Frame,
  builtinOnly = false,
): Placement {
  if (seen.has(id) || seen.size > 32) throw new Error('Cyclic or excessively deep hosting graph')
  const node = own(nodes, id)
  if (!node) throw new Error(`Missing node ${id}`)
  if (levelLocal && node.type === 'level') return { pose: IDENTITY_FRAME, host: IDENTITY_FRAME }
  seen.add(id)
  const pose = nodeParentFrame(node, frameContext(node.parentId, nodes, builtinOnly), builtinOnly)
  if (!node.parentId || (levelLocal && LEVEL_PLACED.has(node.type))) {
    return { pose, host: pose ?? IDENTITY_FRAME }
  }
  const onParent = placeParent(node.parentId)
  if (!pose) return { pose, host: onParent }
  const placed = composeFrames(onParent, pose)
  return { pose: placed, host: placed }
}

export type LevelFrameOptions = {
  /**
   * Frames already resolved over the same unchanged `nodes` record, filled as
   * hosts resolve, so a query over many nodes resolves each host once. Keep
   * one cache per `planOnly` setting.
   */
  cache?: Map<string, Frame>
  /**
   * Resolve only the plan (XZ) placement: heights that need the scene (wall
   * slab support, ceiling height, floor lift) are taken as 0, which skips
   * their cost. Rotations and plan positions are exact.
   */
  planOnly?: boolean
}

/**
 * A node's frame in its level's coordinates: `worldPose`'s composition from the node's level (at
 * the origin) down, on the record as given, through `parentId` alone. A wall or ceiling is already
 * in its level's coordinates, so the walk ends at it. A node with no pose gives its parent's frame.
 */
export function nodeLevelFrame(
  id: string,
  nodes: QueryNodes,
  seen = new Set<string>(),
  options: LevelFrameOptions = {},
): Frame {
  const cached = options.cache?.get(id)
  if (cached) return cached
  const { host } = inPlanMode(options.planOnly === true, () =>
    place(id, nodes as Nodes, seen, true, (parentId) =>
      nodeLevelFrame(parentId, nodes, seen, options),
    ),
  )
  options.cache?.set(id, host)
  return host
}

/**
 * `nodes` with every missing `parentId` filled from the parent's `children`: a
 * scene may link a subtree through `children` only (the default site →
 * building → level assembly does). Returns `nodes` itself when nothing is
 * missing.
 */
function withParentIds(nodes: Nodes): Nodes {
  const parentOf = new Map<string, string>()
  for (const node of Object.values(nodes)) {
    if (!('children' in node) || !Array.isArray(node.children)) continue
    for (const child of node.children as unknown[]) {
      const childId = typeof child === 'string' ? child : (child as { id?: unknown } | null)?.id
      if (typeof childId === 'string' && !parentOf.has(childId)) parentOf.set(childId, node.id)
    }
  }
  let linked: Record<string, AnyNode> | null = null
  for (const node of Object.values(nodes)) {
    const parentId = parentOf.get(node.id)
    if (node.parentId || !parentId) continue
    linked ??= { ...nodes }
    linked[node.id] = { ...node, parentId } as AnyNode
  }
  return linked ?? nodes
}

function copyFrame({ position, axes }: Frame): Frame {
  return { position: [...position], axes: [[...axes[0]], [...axes[1]], [...axes[2]]] }
}

/** Poses read from one unchanged record: see `worldPoses`. */
export type WorldPoses = {
  /** The node's pose in the site frame, as `worldPose` gives it: a copy the caller may keep. */
  pose(id: string): Frame | null
  /**
   * The view every frame of the batch reads: the record with every parent link that exists only in
   * a `children` array written into the child's `parentId`; the given record itself, the same
   * object, when none is missing.
   */
  readonly nodes: Nodes
}

/**
 * Poses of many nodes of one scene, resolved on one view of it (`WorldPoses.nodes`), linked once,
 * each host's frame resolved once, for as long as `nodes` does not change. `worldPose` is its
 * one-off form.
 */
export function worldPoses(
  nodes: Nodes,
  options?: { explicitParents?: boolean; builtinOnly?: boolean },
): WorldPoses {
  // Loaded documents already carry parent links; transient views must not enumerate the scene.
  const linked = options?.explicitParents ? nodes : withParentIds(nodes)
  // Each placement keeps its chain's length to the root, so the depth limit holds on a cache hit.
  const placements = new Map<string, Placement & { depth: number }>()
  const resolve = (id: string, seen: Set<string>): Placement & { depth: number } => {
    const cached = placements.get(id)
    if (cached) {
      if (seen.size + cached.depth > 33) {
        throw new Error('Cyclic or excessively deep hosting graph')
      }
      return cached
    }
    let depth = 1
    const placement = place(
      id,
      linked,
      seen,
      false,
      (parentId) => {
        const parent = resolve(parentId, seen)
        depth = parent.depth + 1
        return parent.host
      },
      options?.builtinOnly,
    )
    const entry = { ...placement, depth }
    placements.set(id, entry)
    return entry
  }
  return {
    pose: (id) => {
      if (!own(nodes, id)) return null
      const { pose } = inPlanMode(false, () => resolve(id, new Set()))
      return pose && copyFrame(pose)
    },
    nodes: linked,
  }
}

/**
 * A node's pose in the site frame (right-handed, +Y up, metres): its parent's pose composed with
 * its own frame, read from `nodes` alone (never a store). The parent is `parentId`, or the node
 * whose `children` lists it; a parent with no pose passes its own parent's through. Null when the
 * node is missing or its kind has no pose; throws on a cyclic or over-deep hosting chain.
 */
export function worldPose(id: string, nodes: Nodes): Frame | null {
  return Object.hasOwn(nodes, id) ? worldPoses(nodes).pose(id) : null
}
