import {
  type AnyNode,
  type AnyNodeId,
  activeSpatialGrid,
  type CabinetModuleNode,
  type CabinetNode,
  isNativeWall,
  type PlacementEditPlan,
  resolveSupportSlabPatch,
} from '@pascal-app/core'
import { findWallOpeningConflicts } from '../shared/wall-opening-clearance'
import {
  type CabinetStretchPreview,
  cabinetStretchExitSide,
  chooseCabinetContinuousAnchor,
  createCabinetContinuousContinuation,
  planCabinetContinuousStretch,
  resolveCabinetContinuousValidity,
  type StretchAnchor,
} from './continuous-placement'
import { bumpCabinetRunsNear, cabinetRunFootprint } from './definition'
import { isCabinetModule, isCabinetRun } from './definition.render'
import {
  type CabinetItem,
  type CabinetLanding,
  cabinetPlacementRefusal,
  cabinetRunDraft,
} from './placement'
import {
  cabinetSpanCenter,
  findPlacementWallHit,
  getCabinetPlacementCoordinates,
  resolveCabinetTypedPlacementPosition,
} from './placement-dimensions'
import { planToRunLocal, runLocalToPlan, runWalls } from './run-layout'
import {
  addCabinetModuleSide,
  addCornerRun,
  CABINET_BASE_WIDTH,
  resolveCabinetWorldTransform,
  resolveSideAddedModuleWidth,
} from './run-ops'
import { stageSceneEdit } from './stage-edit'
import { findClosestCabinetWallInPlan } from './wall-snap'

type Nodes = Record<AnyNodeId, AnyNode>
type Point = [number, number, number]
type Chain = { root: AnyNodeId; run: AnyNodeId; end: AnyNodeId; direction: 1 | -1 }
export type Start =
  | Chain
  | (StretchAnchor & { seat?: { side: 'front' | 'back'; distance: number; offset: number } })
export type CabinetProposal = CabinetLanding & {
  valid: boolean
  reason?: string
  stretch?: CabinetStretchPreview
  next?: Chain
  edit?: PlacementEditPlan
  run?: CabinetNode
  scene: Nodes
}

export function cabinetStart(
  anchor: StretchAnchor,
  module: CabinetModuleNode,
  levelId: AnyNodeId,
  nodes: Nodes,
): Start {
  const { wallId, position, yaw, snappedToWall, wallLocalX } = anchor
  const pose = { wallId, position, yaw, snappedToWall, wallLocalX }
  const hit =
    wallId && findPlacementWallHit({ wallId, position, levelId, nodes, maxDistance: Infinity })
  if (!hit) return pose
  const { width, depth } = module
  return {
    ...pose,
    seat: {
      side: hit.side,
      ...getCabinetPlacementCoordinates({ width, depth, hit, levelId, nodes, position }),
    },
  }
}

/** Resolve the run from its saved end, never from the length that was requested. */
export function planCabinetLeg(
  start: Start,
  raw: Point,
  item: CabinetItem,
  module: CabinetModuleNode,
  levelId: AnyNodeId,
  nodes: Nodes,
  body: Point,
  forcePlace: boolean,
  typedLength?: number | null,
): CabinetProposal {
  const chain = 'root' in start ? start : undefined
  const source = chain ? nodes[chain.run] : undefined
  const end = chain ? nodes[chain.end] : undefined
  let anchor: StretchAnchor =
    'position' in start ? start : { position: raw, yaw: 0, snappedToWall: false }
  const refuse = (refusal: CabinetLanding['refusal'] = 'corner'): CabinetProposal => ({
    ...anchor,
    valid: false,
    refusal,
    scene: nodes,
  })
  let resting = false
  if (chain) {
    if (
      !isCabinetRun(source) ||
      !isCabinetModule(end) ||
      end.parentId !== source.id ||
      !source.children.includes(end.id) ||
      !nodes[chain.root]
    )
      return refuse()
    const pose = resolveCabinetWorldTransform(source, nodes)
    const continuation = createCabinetContinuousContinuation({
      anchor: {
        position: runLocalToPlan(pose, [end.position[0], 0, end.position[2]]),
        yaw: pose.rotation,
        snappedToWall: false,
        leadingWidth: end.width,
      },
      previewDepth: end.depth,
      previewWidth: CABINET_BASE_WIDTH,
      stretch: { direction: chain.direction, length: end.width },
    })
    anchor = chooseCabinetContinuousAnchor(continuation, raw)
    const [x, , z] = planToRunLocal(pose, raw[0], 0, raw[2])
    if (anchor === continuation.turnAnchor && z < end.position[2]) return refuse('outside')
    resting =
      typedLength == null &&
      Math.abs(z - end.position[2]) <= end.depth + 1e-6 &&
      (x - end.position[0]) * chain.direction <= end.width / 2 + end.depth + 1e-6
  } else if ('seat' in start && start.seat && start.wallId) {
    const hit = findPlacementWallHit({
      levelId,
      nodes,
      position: start.position,
      wallId: start.wallId,
      maxDistance: Infinity,
    })
    if (!hit) return refuse('floor')
    const pose = resolveCabinetTypedPlacementPosition({
      ...start.seat,
      hit: { ...hit, side: start.seat.side },
      levelId,
      nodes,
      position: start.position,
      width: module.width,
      depth: module.depth,
    })
    if (!pose) return refuse('floor')
    anchor = { ...start, ...pose }
  }
  const stretch = planCabinetContinuousStretch({
    anchor,
    previewWidth: chain ? CABINET_BASE_WIDTH : module.width,
    connectedWidth: anchor.leadingWidth && isCabinetModule(end) ? end.width : undefined,
    rawPlanPosition: raw,
    typedLength,
  })
  const side = cabinetStretchExitSide(stretch)
  const sign = stretch.direction
  const turning = anchor.leadingWidth != null
  let runId: AnyNodeId | undefined
  const built: CabinetModuleNode[] = []
  const staged = stageSceneEdit(nodes, (sceneApi) => {
    runWalls(nodes, levelId, sceneApi.nodes())
    if (!chain) {
      const { run, moduleAt } = cabinetRunDraft(item, module, {
        levelId,
        position: anchor.position,
        yaw: anchor.yaw,
      })
      const room = resolveSideAddedModuleWidth({
        centerX: stretch.centerLocalX,
        centerZ: 0,
        depth: module.depth,
        desiredWidth: stretch.length,
        nodes: sceneApi.nodes(),
        run,
        side,
        sourceNode: run,
        firstWidth: stretch.modules[0]!.width,
      })
      let remaining = room
      for (const { x, width } of stretch.modules) {
        if (remaining < 0.1 - 1e-6) break
        const size = Math.min(width, remaining)
        built.push(moduleAt(x + (sign * (size - width)) / 2, size, built.length))
        remaining -= size
      }
      if (!built.length) return
      sceneApi.upsert(run)
      for (const child of built) sceneApi.upsert(child, run.id)
      runId = run.id
    } else {
      if (!isCabinetRun(source) || !isCabinetModule(end)) return
      let last = end
      runId = source.id
      if (turning) {
        const connected = addCornerRun({
          module: end,
          run: source,
          sceneApi,
          side,
          depth: module.depth,
          includeUpper: !item.island,
          requestedWidth: stretch.modules[1]!.width,
        })
        if (!connected) return
        if (sceneApi.get<CabinetModuleNode>(end.id)?.width !== end.width)
          bumpCabinetRunsNear(sceneApi, [cabinetRunFootprint(source, nodes)], new Set([source.id]))
        last = sceneApi.get<CabinetModuleNode>(connected)!
        runId = last.parentId as AnyNodeId
        const leg = sceneApi.get<CabinetNode>(runId)!
        const filler = leg.children
          .map((id) => sceneApi.get<CabinetModuleNode>(id))
          .find((child) => child?.moduleKind === 'corner-filler')
        if (!filler) return
        built.push(filler, last)
      }
      const run = sceneApi.get<CabinetNode>(runId)!
      for (const { width } of stretch.modules.slice(built.length)) {
        const id = addCabinetModuleSide({
          anchorModule: last,
          run,
          sceneApi,
          side,
          clip: true,
          preset: { ...module, width },
        })
        if (!id) break
        last = sceneApi.get<CabinetModuleNode>(id)!
        built.push(last)
        if (last.width < width - 1e-4) break
      }
    }
    if (!built.length) return
    const scene = sceneApi.nodes()
    const run = sceneApi.get<CabinetNode>(runId)!
    const root = sceneApi.get<CabinetNode>(chain?.root ?? runId)!
    sceneApi.update(root.id, resolveSupportSlabPatch(root, scene))
    bumpCabinetRunsNear(sceneApi, [cabinetRunFootprint(run, scene)], new Set([run.id]))
  })
  const first = built[0],
    last = built.at(-1)
  const [primary, ...creates] = staged.create
  if (!first || !last || !primary || !runId) {
    if (resting) return { ...anchor, scene: nodes, valid: true }
    if (turning) return refuse()
    return {
      ...anchor,
      scene: nodes,
      valid: false,
      reason: cabinetPlacementRefusal({ full: true })!,
    }
  }
  const run = staged.nodes[runId] as CabinetNode
  const pose = resolveCabinetWorldTransform(run, staged.nodes)
  const length = built.reduce((sum, m) => sum + m.width, 0)
  anchor = {
    ...anchor,
    position: runLocalToPlan(pose, [first.position[0], 0, first.position[2]]),
    yaw: pose.rotation,
  }
  const actual = {
    direction: sign,
    length,
    centerLocalX: (sign * (length - first.width)) / 2,
    modules: built.map((m) => ({ x: m.position[0] - first.position[0], width: m.width })),
  }
  const center = cabinetSpanCenter(anchor, actual)
  const [, height, depth] = body
  const floor = activeSpatialGrid().canPlaceOnFloor(
    levelId,
    center,
    [length, height, depth],
    [0, anchor.yaw, 0],
    chain ? [chain.root] : undefined,
  )
  const wall = anchor.wallId ? nodes[anchor.wallId] : undefined
  const hit =
    isNativeWall(wall) && anchor.wallLocalX != null
      ? { wall, localX: anchor.wallLocalX + actual.centerLocalX }
      : findClosestCabinetWallInPlan({
          excludeIds: [],
          nodes,
          parentLevelId: levelId,
          planPoint: [center[0], center[2]],
          yaw: anchor.yaw,
        })
  const openings = hit
    ? findWallOpeningConflicts({
        bottom: anchor.position[1],
        height,
        localX: hit.localX,
        nodes,
        wall: hit.wall,
        width: length,
      })
    : []
  const { valid } = resolveCabinetContinuousValidity(
    { valid: floor.valid && !openings.length, conflictIds: [...floor.conflictIds, ...openings] },
    forcePlace,
  )
  if (resting && !valid) return { ...anchor, scene: nodes, valid: true }
  return {
    ...anchor,
    valid,
    refusal: valid ? undefined : floor.valid ? 'opening' : 'floor',
    stretch: actual,
    scene: staged.nodes,
    run,
    next: { root: chain?.root ?? runId, run: runId, end: last.id, direction: sign },
    edit: {
      node: primary.node,
      creates: creates.map(({ node }) => ({ node, parentId: node.parentId })),
      changes: staged.update,
      removals: staged.delete,
    },
  }
}
