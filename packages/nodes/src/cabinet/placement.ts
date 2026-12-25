import {
  type AlignmentGuide,
  type AnyNode,
  type AnyNodeId,
  activeSpatialGrid,
  CabinetModuleNode,
  CabinetNode,
  collectAlignmentAnchors,
  defaultI18n,
  getFloorPlacedFootprints,
  getWallLocalFaceZ,
  isCurvedWall,
  isNativeWall,
  movingAlignmentAnchors,
  nodeRegistry,
  type PlacementDefinition,
  type PlacementEditPlan,
  queryNodes,
  resolveAlignment,
  resolveSupportSlabPatch,
  TUNING,
  type WallNode,
} from '@pascal-app/core'
import { isAlignmentGuideActive } from '@pascal-app/editor'
import { Box3, Ray, Vector3 } from 'three'
import type { WallHit } from '../shared/wall-attach-target'
import { findWallOpeningConflicts } from '../shared/wall-opening-clearance'
import {
  bumpCabinetRunsNear,
  cabinetDefinition,
  cabinetModuleDefinition,
  cabinetRunFootprint,
} from './definition'
import { applyCabinetModuleInsertion, cabinetModuleForRunInsertion } from './insertion'
import { resolveCabinetNeighborPlacement } from './neighbor-placement'
import { resolveCabinetGridPositionInFrame, resolveCabinetLevelPlanFrame } from './placement-snap'
import { type CabinetPresetId, cabinetPresetById, WALL_CABINET_ELEVATION } from './presets'
import {
  moduleMaxX,
  moduleMinX,
  planRunModuleInsertion,
  planToRunLocal,
  runLocalToPlan,
  runWallConstraints,
  sortRunModules,
} from './run-layout'
import {
  cabinetModulesForRun,
  cornerPinnedEndsForRun,
  runModuleBaseY,
  syncCornerRunsFromRunSources,
} from './run-ops'
import { stageSceneEdit } from './stage-edit'
import {
  type CabinetWallSnapPlacement,
  findClosestCabinetWallInPlan,
  resolveCabinetWallSnapPlacementInScene,
} from './wall-snap'

export const ISLAND_SEATING_OVERHANG = 0.3
const PARALLEL = 0.08

type Nodes = Record<AnyNodeId, AnyNode>
type Vec3 = [number, number, number]
type Refusal = 'corner' | 'floor' | 'opening'
const i18n = defaultI18n

/** What is in hand: the picked item and its size, as a cabinet or an island. */
export type CabinetItem = {
  /** Fields of the picked item (`toolDefaults.cabinet`). */
  defaults: (Partial<CabinetModuleNode> & { kitchenPreset?: unknown }) | undefined
  size?: { width: number; depth: number; carcassHeight: number }
  island: boolean
}

/** The run an insertion joins, and how it would stand then. */
export type CabinetJoin = {
  run: CabinetNode
  /** At an exposed end it takes the depth of the cabinet it stands beside. */
  end?: { side: 'left' | 'right'; depth: number }
  /** Where the pointer asked for it, along the run. */
  localX: number
  modules: readonly { id: AnyNodeId; position: Vec3; width: number }[]
  inserted: { position: Vec3; width: number }
}

/** The pointer's line of sight in the plan of the level, up to the wall that ends it. */
export type CabinetSight = { ray: Ray; reach: number }

/** Where the item in hand comes to rest. */
export type CabinetLanding = {
  position: Vec3
  yaw: number
  snappedToWall: boolean
  wallId?: AnyNodeId
  wallLocalX?: number
  guide?: CabinetWallSnapPlacement['guide']
  snapReason?: CabinetWallSnapPlacement['snapReason']
  join?: CabinetJoin
  /** The run has no room for it. */
  full?: { runId: AnyNodeId }
  refusal?: Refusal
  guides?: AlignmentGuide[]
}

/** A typed place. */
export type CabinetPin = Pick<
  CabinetLanding,
  'position' | 'yaw' | 'snappedToWall' | 'wallId' | 'wallLocalX' | 'guide' | 'snapReason'
>

const angleDelta = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b))
export const isWallCabinet = (item: CabinetItem) => item.defaults?.kitchenPreset === 'wall-cabinet'
const itemPatch = ({ defaults }: CabinetItem) => ({
  ...cabinetPresetById('base-door').createPatch(),
  ...defaults,
})

/** The cabinet in hand as one body, worktop and plinth included: its ghost and its measures. */
export function cabinetInHand(item: CabinetItem, id?: CabinetModuleNode['id']): CabinetModuleNode {
  const run = cabinetDefinition.defaults()
  const hangs = isWallCabinet(item)
  return CabinetModuleNode.parse({
    ...cabinetModuleDefinition.defaults(),
    ...itemPatch(item),
    ...(id && { id }),
    showPlinth: !hangs && run.showPlinth,
    plinthHeight: run.plinthHeight,
    toeKickDepth: run.toeKickDepth,
    withCountertop: item.defaults?.cabinetType !== 'tall' && !hangs && run.withCountertop,
    countertopThickness: run.countertopThickness,
    countertopOverhang: run.countertopOverhang,
    countertopBackOverhang: run.countertopBackOverhang,
    ...item.size,
  })
}

/** The ground the item takes, seating and worktop overhang included. */
export function cabinetFootprint(module: CabinetModuleNode, island: boolean) {
  const overhang = module.withCountertop ? module.countertopOverhang : 0
  const back = island ? ISLAND_SEATING_OVERHANG : 0
  const height =
    (module.showPlinth ? module.plinthHeight : 0) +
    module.carcassHeight +
    (module.withCountertop ? module.countertopThickness : 0)
  return {
    /** The cabinet alone. */
    body: [module.width, height, module.depth + back] as Vec3,
    dimensions: [module.width + overhang * 2, height, module.depth + overhang + back] as Vec3,
    offset: [0, (overhang - back) / 2] as [number, number],
  }
}

/** A new run for the item, and the cabinets that fill it. */
export function cabinetRunDraft(
  item: CabinetItem,
  module: CabinetModuleNode,
  { levelId, position, yaw, id }: { levelId: string; position: Vec3; yaw: number; id?: string },
) {
  const patch = itemPatch(item)
  const hangs = isWallCabinet(item)
  const run = CabinetNode.parse({
    ...cabinetDefinition.defaults(),
    ...(item.defaults?.kitchenPreset ? {} : item.defaults),
    ...(id && { id }),
    name: item.island ? 'Kitchen Island' : hangs ? 'Wall cabinets' : 'Kitchen run',
    runTier: hangs ? 'wall' : 'base',
    showPlinth: module.showPlinth,
    withCountertop: !hangs,
    position,
    rotation: yaw,
    parentId: levelId,
    width: module.width,
    depth: module.depth,
    carcassHeight:
      module.cabinetType === 'tall'
        ? cabinetDefinition.defaults().carcassHeight
        : module.carcassHeight,
    ...(item.island && {
      countertopBackOverhang: ISLAND_SEATING_OVERHANG,
      withFinishedBack: true,
    }),
  })
  const moduleAt = (localX: number, width: number, index: number, moduleId?: string) =>
    CabinetModuleNode.parse({
      ...cabinetModuleDefinition.defaults(),
      ...patch,
      ...(moduleId && { id: moduleId }),
      name:
        index === 0
          ? (patch.name ?? 'Base Cabinet')
          : `${patch.name ?? 'Base Cabinet'} ${index + 1}`,
      parentId: run.id,
      position: [localX, runModuleBaseY(run), 0],
      width,
      depth: run.depth,
      carcassHeight: module.carcassHeight,
      plinthHeight: run.plinthHeight,
      toeKickDepth: run.toeKickDepth,
      countertopThickness: run.countertopThickness,
      countertopOverhang: run.countertopOverhang,
    })
  return { run, moduleAt }
}

/** The pointed point of a wall's face, for the straight walls cabinets stand against. */
function wallHit(wall: WallNode, [localX, , z]: Vec3): WallHit | null {
  if (isCurvedWall(wall)) return null
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const wallLength = Math.hypot(dx, dz)
  if (wallLength <= 1e-6) return null
  const front = getWallLocalFaceZ(wall, 'a')
  const back = getWallLocalFaceZ(wall, 'b')
  const side = Math.abs(z - front) <= Math.abs(z - back) ? 'front' : 'back'
  return {
    wall,
    localX,
    perpDistance: side === 'front' ? front : back,
    side,
    dirX: dx / wallLength,
    dirY: dz / wallLength,
    wallLength,
    itemRotation: side === 'front' ? 0 : Math.PI,
  }
}

const fillers = (modules: readonly CabinetModuleNode[]) =>
  new Set(modules.filter(({ moduleKind }) => moduleKind === 'corner-filler').map(({ id }) => id))

/** The gap between two cabinets of a run the item is held at: its neighbours make room there. */
function gapJoin(
  nodes: Nodes,
  levelId: string,
  module: CabinetModuleNode,
  pose: CabinetWallSnapPlacement,
): { run: CabinetNode; localX: number } | null {
  let best: { distance: number; run: CabinetNode; localX: number } | null = null
  for (const run of queryNodes<CabinetNode>(nodes, { type: 'cabinet', parentId: levelId })) {
    if (Math.abs(angleDelta(run.rotation ?? 0, pose.yaw)) > PARALLEL) continue
    const sorted = sortRunModules(cabinetModulesForRun(run, nodes))
    if (sorted.length < 2) continue
    const [x, , z] = planToRunLocal(run, pose.position[0], 0, pose.position[2])
    const index = sorted.findIndex((entry) => moduleMaxX(entry) > x + 1e-4)
    const left = sorted[index - 1]
    const right = sorted[index]
    if (!left || !right || x < moduleMaxX(left) - 0.15 || x > moduleMinX(right) + 0.15) continue
    const distance = Math.abs(z - (left.position[2] + right.position[2]) / 2)
    if (!best || distance < best.distance) best = { distance, run, localX: x }
  }
  return best
}

/**
 * The place in a run the pointer is on: between the two cabinets, or past the end one, nearest to
 * where its line of sight meets the run. Read from the document, so the run stays under the pointer
 * while its cabinets make room.
 */
function pointedJoint(
  nodes: Nodes,
  levelId: string,
  { ray, reach }: CabinetSight,
  width: number,
  wallTier: boolean,
): { run: CabinetNode; at: Vec3; end: boolean } | null {
  let best: { distance: number; run: CabinetNode; at: Vec3; end: boolean } | null = null
  const box = new Box3()
  const hit = new Vector3()
  for (const run of queryNodes<CabinetNode>(nodes, { type: 'cabinet', parentId: levelId })) {
    if (run.visible === false || (run.runTier === 'wall') !== wallTier) continue
    const sorted = sortRunModules(cabinetModulesForRun(run, nodes))
    if (!sorted.length) continue
    const origin = planToRunLocal(run, ray.origin.x, ray.origin.y, ray.origin.z)
    const ahead = ray.at(1, hit)
    const toward = planToRunLocal(run, ahead.x, ahead.y, ahead.z)
    const local = new Ray(
      new Vector3(...origin),
      new Vector3(...toward).sub(new Vector3(...origin)).normalize(),
    )
    for (const [index, entry] of sorted.entries()) {
      const next = sorted[index + 1]
      const [, y, z] = entry.position
      box.min.set(moduleMinX(entry), y - run.plinthHeight, z - entry.depth / 2)
      // A gap up to the next cabinet belongs to the run as well.
      box.max.set(
        Math.max(moduleMaxX(entry), next ? moduleMinX(next) : -Infinity),
        y + entry.carcassHeight + run.countertopThickness,
        z + entry.depth / 2,
      )
      if (!local.intersectBox(box, hit)) continue
      const distance = hit.distanceTo(local.origin)
      if (distance > reach || (best && best.distance <= distance)) continue
      const { x } = hit
      const from = moduleMinX(sorted[0]!)
      const to = moduleMaxX(sorted.at(-1)!)
      let joint = { away: Math.abs(x - from), x: from - width / 2, end: true }
      const closer = (at: typeof joint) => {
        if (at.away < joint.away) joint = at
      }
      closer({ away: Math.abs(x - to), x: to + width / 2, end: true })
      for (let i = 1; i < sorted.length && !wallTier; i++) {
        const inside = Math.min(Math.max(x, moduleMaxX(sorted[i - 1]!)), moduleMinX(sorted[i]!))
        closer({ away: Math.abs(x - inside), x: inside, end: false })
      }
      best = {
        distance,
        run,
        at: joint.end ? runLocalToPlan(run, [joint.x, y, z]) : [joint.x, y, z],
        end: joint.end,
      }
    }
  }
  return best
}

/** The item standing in a run at `localX`, its neighbours moved along; null when it is full. */
function joinGap(
  nodes: Nodes,
  run: CabinetNode,
  module: CabinetModuleNode,
  localX: number,
): CabinetJoin | null {
  const modules = cabinetModulesForRun(run, nodes)
  const sorted = sortRunModules(modules)
  const at = sorted.find((entry) => moduleMaxX(entry) > localX + 1e-4) ?? sorted[0]
  if (!at) return null
  const preserveEnds = cornerPinnedEndsForRun(modules)
  const plan = planRunModuleInsertion({
    modules,
    insertion: {
      id: module.id,
      position: [localX, at.position[1], at.position[2]],
      width: module.width,
    },
    wallConstraints: runWallConstraints(run, modules, nodes),
    fillerIds: fillers(modules),
    preserveEnds,
    anchorInsertionSide: preserveEnds.right ? 'right' : 'left',
  })
  return plan.ok ? { run, localX, modules: plan.modules, inserted: plan.inserted } : null
}

/** The join as the scene now has it: a neighbour may have moved, or gone, since it was shown. */
function rejoin(
  nodes: Nodes,
  item: CabinetItem,
  module: CabinetModuleNode,
  levelId: string,
  join: CabinetJoin,
): CabinetJoin | null {
  const run = nodes[join.run.id]
  if (run?.type !== 'cabinet') return null
  if (!join.end) return joinGap(nodes, run, module, join.localX)
  const again = resolveCabinetNeighborPlacement({
    nodes,
    levelId,
    position: runLocalToPlan(run, join.inserted.position),
    module,
    wallTier: isWallCabinet(item),
  })
  return again?.result.ok && again.run.id === run.id && again.side === join.end.side
    ? {
        ...join,
        run: again.run,
        modules: again.result.modules,
        inserted: again.result.inserted,
        end: { side: again.side, depth: again.depth },
      }
    : null
}

/** The one refusal line for a cabinet that cannot stay, in both views and the kitchen status. */
export function cabinetPlacementRefusal(
  landing: Pick<CabinetLanding, 'refusal'> & {
    join?: { run: Pick<CabinetNode, 'name'>; end?: { side: 'left' | 'right' } }
    full?: unknown
  },
  translate = i18n,
): string | null {
  if (landing.full)
    return translate._(
      /* i18n */ { id: 'node.cabinet.placement.noSpace', message: 'No space in this run' },
    )
  if (!landing.refusal) return null
  if (landing.join?.end) {
    const values = { name: landing.join.run.name || 'Kitchen run' }
    return landing.join.end.side === 'left'
      ? translate._(
          /* i18n */ {
            id: 'node.cabinet.placement.blockedBesideLeft',
            message: 'Blocked beside {name} · left side',
            values,
          },
        )
      : translate._(
          /* i18n */ {
            id: 'node.cabinet.placement.blockedBesideRight',
            message: 'Blocked beside {name} · right side',
            values,
          },
        )
  }
  if (landing.refusal === 'corner')
    return translate._(
      /* i18n */ {
        id: 'node.cabinet.placement.corner',
        message: 'This corner does not fit here. Shorten the run or turn the other way.',
      },
    )
  if (landing.refusal === 'opening')
    return translate._(
      /* i18n */ {
        id: 'node.cabinet.placement.opening',
        message: 'Placement blocked: overlaps a wall opening',
      },
    )
  return translate._(
    /* i18n */ {
      id: 'node.cabinet.placement.overlap',
      message: 'Placement blocked: overlaps an item',
    },
  )
}

/**
 * One cabinet put down with the shared place-on-surface gesture. It stands on the ground, against
 * the wall it is near, at the end of a run or in a gap of one; in a run it brings no run of its own
 * and the neighbours make room, all in one plan.
 */
export function createCabinetPlacement(
  item: CabinetItem,
  {
    levelId,
    joins,
    pointed,
  }: { levelId: string; joins: () => boolean; pointed: () => CabinetSight | null },
) {
  const module = cabinetInHand(item)
  const footprint = cabinetFootprint(module, item.island)
  const hangs = isWallCabinet(item)
  const draft = cabinetRunDraft(item, module, { levelId, position: [0, 0, 0], yaw: 0 })
  let landing: CabinetLanding | null = null
  let pinned: CabinetPin | null = null
  let anchors: { nodes: object; list: ReturnType<typeof collectAlignmentAnchors> } | null = null

  const against = (hit: WallHit, nodes: Nodes, gridStep: number): CabinetLanding | null => {
    const pose = resolveCabinetWallSnapPlacementInScene({
      depth: module.depth,
      gridStep,
      hit,
      nodes,
      parentLevelId: levelId as AnyNodeId,
      width: module.width,
    })
    if (!pose) return null
    const gap = hangs || isCurvedWall(hit.wall) ? null : gapJoin(nodes, levelId, module, pose)
    const join = gap && joinGap(nodes, gap.run, module, gap.localX)
    return {
      position: join ? runLocalToPlan(join.run, join.inserted.position) : pose.position,
      yaw: pose.yaw,
      snappedToWall: true,
      wallId: hit.wall.id as AnyNodeId,
      wallLocalX: pose.localX,
      guide: pose.guide,
      snapReason: pose.snapReason,
      ...(join ? { join } : gap && { full: { runId: gap.run.id } }),
    }
  }
  const nearWall = ([x, , z]: Vec3, nodes: Nodes) =>
    findClosestCabinetWallInPlan({
      excludeIds: [],
      nodes,
      parentLevelId: levelId as AnyNodeId,
      planPoint: [x, z],
    })
  /** The wall a run stands against there, whose openings it keeps clear of. */
  const onWallOf = (position: Vec3, yaw: number, nodes: Nodes, gridStep: number) => {
    const hit = nearWall(position, nodes)
    const wall = hit && against(hit, nodes, gridStep)
    return wall && Math.abs(angleDelta(wall.yaw, yaw)) < PARALLEL
      ? { wallId: wall.wallId, wallLocalX: wall.wallLocalX }
      : {}
  }
  /** Beside the end of a run, which it carries on. */
  const beside = (point: Vec3, nodes: Nodes, gridStep: number): CabinetLanding | null => {
    const found = resolveCabinetNeighborPlacement({
      nodes,
      levelId,
      position: point,
      module,
      wallTier: hangs,
    })
    if (!found) return null
    const { run, result, depth, side } = found
    if (!result.ok)
      return { position: point, yaw: run.rotation, snappedToWall: false, full: { runId: run.id } }
    const position = runLocalToPlan(run, result.inserted.position)
    return {
      position,
      yaw: run.rotation,
      snappedToWall: false,
      ...onWallOf(position, run.rotation, nodes, gridStep),
      join: {
        run,
        localX: result.inserted.position[0],
        modules: result.modules,
        inserted: result.inserted,
        end: { side, depth },
      },
    }
  }
  /** In the run pointed at, wherever on it the pointer is. */
  const onRun = (nodes: Nodes, gridStep: number): CabinetLanding | null => {
    const sight = pointed()
    const joint = sight && pointedJoint(nodes, levelId, sight, module.width, hangs)
    if (!joint) return null
    if (joint.end) return beside(joint.at, nodes, gridStep)
    const { run, at } = joint
    const join = joinGap(nodes, run, module, at[0])
    const position = runLocalToPlan(run, join?.inserted.position ?? at)
    return {
      position,
      yaw: run.rotation,
      snappedToWall: false,
      ...onWallOf(position, run.rotation, nodes, gridStep),
      ...(join ? { join } : { full: { runId: run.id } }),
    }
  }
  const lineUp = (at: CabinetLanding, node: CabinetNode, nodes: Nodes, snap: boolean) => {
    if (!isAlignmentGuideActive()) return at
    if (anchors?.nodes !== nodes)
      anchors = {
        nodes,
        list: collectAlignmentAnchors(nodes, node.id, levelId),
      }
    const [x, y, z] = at.position
    const moving = movingAlignmentAnchors(
      { ...node, children: [], position: at.position, rotation: at.yaw } as AnyNode,
      nodes,
      x,
      z,
      at.yaw,
    )
    if (!moving.length || !anchors.list.length) return at
    const found = resolveAlignment({
      moving,
      candidates: anchors.list,
      threshold: TUNING.line.align,
    })
    return {
      ...at,
      guides: found.guides,
      ...(snap && found.snap && { position: [x + found.snap.dx, y, z + found.snap.dz] as Vec3 }),
    }
  }
  /** What is in its way, the run it joins aside. */
  const obstructed = (at: CabinetLanding, nodes: Nodes): Refusal | undefined => {
    const standing = {
      ...module,
      depth: at.join?.end?.depth ?? module.depth,
      position: at.position,
      rotation: at.yaw,
    } as CabinetModuleNode
    const floorPlaced = nodeRegistry.forNode(standing)?.capabilities?.floorPlaced
    const footprints = floorPlaced
      ? getFloorPlacedFootprints(floorPlaced, standing, { nodes }).flatMap((entry) =>
          entry.position ? [{ ...entry, position: entry.position }] : [],
        )
      : []
    const ignored = at.join && [at.join.run.id]
    const floor = footprints.length
      ? activeSpatialGrid().canPlaceOnFloorFootprints(
          levelId,
          footprints as Parameters<
            ReturnType<typeof activeSpatialGrid>['canPlaceOnFloorFootprints']
          >[1],
          ignored,
        )
      : activeSpatialGrid().canPlaceOnFloor(
          levelId,
          at.position,
          footprint.body,
          [0, at.yaw, 0],
          ignored,
        )
    if (!floor.valid) return 'floor'
    const wall = at.wallId ? nodes[at.wallId] : undefined
    return isNativeWall(wall) &&
      at.wallLocalX != null &&
      findWallOpeningConflicts({
        bottom: at.position[1],
        height: footprint.body[1],
        localX: at.wallLocalX,
        nodes,
        wall,
        width: module.width,
      }).length
      ? 'opening'
      : undefined
  }

  const definition: PlacementDefinition<CabinetNode> = {
    family: 'place-on-surface',
    options: { surfaces: ['floor', 'wall'], pose: 'vertical', parent: 'level' },
    // It stands on the floor, up to a wall as well: never on the wall's face.
    surface: () => undefined,
    placeOnHost(placed, { host, point, nodes: scene, free, gridStep }) {
      const nodes = scene as Nodes
      const { surfaceBinding: _, ...node } = placed as CabinetNode & { surfaceBinding?: unknown }
      const yaw = node.rotation
      const wall = isNativeWall(host) ? host : null
      const hit = wall && !item.island ? wallHit(wall, point) : null
      const raw: Vec3 = wall ? wallPlanPoint(wall, point) : [point[0], 0, point[2]]
      const snaps = !free || gridStep > 0
      const pin = pinned
      let at: CabinetLanding = pin
        ? pin
        : ((snaps && !item.island && joins() ? onRun(nodes, gridStep) : null) ??
          (!free && !item.island && joins() ? beside(raw, nodes, gridStep) : null) ??
          (snaps && !item.island ? toWall() : null) ??
          onGround())
      function toWall() {
        const near = hit ?? nearWall(raw, nodes)
        const landed = near && against(near, nodes, gridStep)
        return landed && lineUp(landed, node, nodes, false)
      }
      function onGround(): CabinetLanding {
        const position = resolveCabinetGridPositionInFrame({
          raw,
          dimensions: footprint.dimensions,
          footprintOffset: footprint.offset,
          yaw,
          step: gridStep,
          frame: resolveCabinetLevelPlanFrame(levelId, nodes),
        })
        return lineUp({ position, yaw, snappedToWall: false }, node, nodes, !free)
      }
      if (hangs && !at.join)
        at = { ...at, position: [at.position[0], WALL_CABINET_ELEVATION, at.position[2]] }
      if (!at.full) at = { ...at, refusal: obstructed(at, nodes) }
      landing = at
      const standing = {
        ...node,
        position: at.position,
        rotation: at.yaw,
        supportSlabId: undefined,
      } as CabinetNode
      return {
        node: at.join
          ? // In a run it is the run's: `create` reads that from its parent.
            { ...standing, parentId: at.join.run.id, position: at.join.inserted.position }
          : { ...standing, ...resolveSupportSlabPatch(standing, nodes) },
        valid: true,
        blocked: cabinetPlacementRefusal(at),
        guides: at.guides ?? [],
      }
    },
    create(node, scene) {
      const nodes = scene as Nodes
      return landing?.join && node.parentId === landing.join.run.id
        ? joinPlan(node, landing.join, nodes)
        : runPlan(node, nodes)
    },
    // A cabinet that joins a run is planned as its module; one still a run found no room there.
    validate: (node) =>
      (node as AnyNode).type === 'cabinet' && node.parentId !== levelId
        ? cabinetPlacementRefusal({ full: true })
        : null,
  }

  function runPlan(node: CabinetNode, nodes: Nodes): PlacementEditPlan<CabinetNode> {
    const first = { ...draft.moduleAt(0, module.width, 0, module.id), parentId: node.id }
    const run = { ...node, children: [first.id] } as CabinetNode
    const seen = { [run.id]: run, [first.id]: first } as Nodes
    // Worktops of the runs beside it are cut again against the new one.
    const { update } = stageSceneEdit(nodes, (staged) =>
      bumpCabinetRunsNear(staged, [cabinetRunFootprint(run, seen)], new Set([run.id])),
    )
    return {
      node: run,
      creates: [{ node: first, parentId: run.id }],
      changes: update,
      selection: [first.id],
    }
  }

  function joinPlan(
    node: CabinetNode,
    shown: CabinetJoin,
    nodes: Nodes,
  ): PlacementEditPlan<CabinetNode> {
    const join = rejoin(nodes, item, module, levelId, shown)
    if (!join) return { node }
    const added = cabinetModuleForRunInsertion(
      CabinetModuleNode.parse({
        ...module,
        ...(join.end && { depth: join.end.depth }),
        position: join.inserted.position,
        width: join.inserted.width,
      }),
      join.run,
    )
    const edit = stageSceneEdit(nodes, (staged) => {
      applyCabinetModuleInsertion({ module: added, plan: join, run: join.run, sceneApi: staged })
      const runNow = () => staged.get<CabinetNode>(join.run.id) ?? join.run
      staged.update(join.run.id, resolveSupportSlabPatch(runNow(), staged.nodes()))
      syncCornerRunsFromRunSources({ run: runNow(), sceneApi: staged })
      bumpCabinetRunsNear(
        staged,
        [cabinetRunFootprint(runNow(), staged.nodes())],
        new Set([join.run.id]),
      )
    })
    return {
      // The plan's own node is the module: the family writes it under the run it joins.
      node: edit.nodes[added.id] as unknown as CabinetNode,
      creates: edit.create
        .filter((entry) => entry.node.id !== added.id)
        .map((entry) => ({ node: entry.node, parentId: entry.parentId ?? null })),
      changes: edit.update,
      removals: edit.delete,
    }
  }

  return {
    node: draft.run,
    module,
    footprint,
    definition,
    landing: () => landing,
    pinned: () => pinned,
    /** Holds it at a typed place until the pointer moves on. */
    pin(pose: CabinetPin | null) {
      pinned = pose
    },
  }
}

/** A point of a wall, in the plan of its level. */
function wallPlanPoint(wall: WallNode, [x, , z]: Vec3): Vec3 {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const length = Math.hypot(dx, dz) || 1
  return [wall.start[0] + (dx * x - dz * z) / length, 0, wall.start[1] + (dz * x + dx * z) / length]
}

export type CabinetPlacementSession = ReturnType<typeof createCabinetPlacement>
export type { CabinetPresetId }
