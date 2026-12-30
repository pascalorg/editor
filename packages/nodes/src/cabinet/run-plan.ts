import {
  type AnyNode,
  type AnyNodeId,
  type CabinetModuleNode,
  type CabinetNode,
  isNativeWall,
  resolveSupportSlabPatch,
  type SpatialGridManager,
} from '@pascal-app/core'
import { findWallOpeningConflicts } from '../shared/wall-opening-clearance'
import {
  type CabinetStretchPreview,
  resolveCabinetContinuousValidity,
  type StretchAnchor,
} from './continuous-placement'
import { type CabinetItem, cabinetRunDraft } from './placement'
import { cabinetSpanCenter } from './placement-dimensions'
import { findClosestCabinetWallInPlan } from './wall-snap'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
export type DraftSegment = { anchor: StretchAnchor; stretch: CabinetStretchPreview }

export function planFirstCabinetRun(
  item: CabinetItem,
  module: CabinetModuleNode,
  levelId: AnyNodeId,
  { anchor, stretch }: DraftSegment,
): { run: CabinetNode; modules: CabinetModuleNode[]; endModule: CabinetModuleNode } {
  const { run, moduleAt } = cabinetRunDraft(item, module, {
    levelId,
    position: anchor.position,
    yaw: anchor.yaw,
  })
  const modules = stretch.modules.map(({ x, width }, index) => moduleAt(x, width, index))
  return { run, modules, endModule: modules[modules.length - 1]! }
}

// A return changes the root's footprint too. Read both with their new children in place.
export function cabinetRunSupport(nodes: Nodes, run: CabinetNode, root?: CabinetNode | null) {
  return (root ? [run, root] : [run]).map((source) => {
    const live = nodes[source.id] ?? source
    return { id: live.id, data: resolveSupportSlabPatch(live, nodes) }
  })
}

export function cabinetRunValidity({
  anchor,
  stretch,
  body,
  forcePlace,
  grid,
  levelId,
  nodes,
  rootId,
}: DraftSegment & {
  body: readonly [number, number, number]
  forcePlace: boolean
  grid: Pick<SpatialGridManager, 'canPlaceOnFloor'>
  levelId: AnyNodeId
  nodes: Nodes
  rootId?: AnyNodeId
}) {
  const center = cabinetSpanCenter(anchor, stretch)
  const [, height, depth] = body
  const floor = grid.canPlaceOnFloor(
    levelId,
    center,
    [stretch.length, height, depth],
    [0, anchor.yaw, 0],
    rootId ? [rootId] : undefined,
  )
  const wall = anchor.wallId ? nodes[anchor.wallId] : undefined
  const hit =
    isNativeWall(wall) && anchor.wallLocalX != null
      ? { wall, localX: anchor.wallLocalX + stretch.centerLocalX }
      : findClosestCabinetWallInPlan({
          excludeIds: [],
          nodes,
          parentLevelId: levelId,
          planPoint: [center[0], center[2]],
          yaw: anchor.yaw,
        })
  const openings = hit
    ? findWallOpeningConflicts({
        bottom: 0,
        height,
        localX: hit.localX,
        nodes,
        wall: hit.wall,
        width: stretch.length,
      })
    : []
  const result = resolveCabinetContinuousValidity(
    {
      valid: floor.valid && openings.length === 0,
      conflictIds: [...new Set([...floor.conflictIds, ...openings])],
    },
    forcePlace,
  )
  const refusal = result.valid ? undefined : floor.valid ? ('opening' as const) : ('floor' as const)
  return { ...result, refusal }
}
