import {
  type AlignmentAnchor,
  type AlignmentGuide,
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  defaultI18n,
  type EditGesture,
  editRecord,
  elementBaseKind,
  evaluateSurface,
  type GesturePreview,
  isElementNode,
  movedOpeningCasingFaces,
  nodeAlignmentAnchors,
  nodeRegistry,
  openingFitsWall,
  openingHostFeatures,
  openingHostFields,
  openingHostFrame,
  type PlacementDefinition,
  type PlacementEditPlan,
  type PlacementSurface,
  type PlanBindingSnapResult,
  placementEditChanges,
  placementEditPreview,
  placementEditSelection,
  placementSurface,
  relativeSurfaceFrame,
  resolveAlignment,
  resolveConnectivityUpdates,
  resolveNodeSurfacePose,
  resolveSupportSlabPatch,
  resolveSurfacePlacement,
  roofLineCoordinates,
  roofSurfaceFeatureAt,
  roofSurfaceLines,
  type SurfaceBinding,
  supportsPortLinks,
  surfaceBoundary,
  surfaceCoordinates,
  surfaceFeatures,
  surfaceRegionContainsPoint,
  surfaceYaw,
  TUNING,
  useScene,
  withPortPlacementLinks,
  worldPoses,
} from '@pascal-app/core'
import { composeFrames, frame, transformPoint } from '@pascal-app/core/procedural-items'
import { steppedRotation } from '../components/tools/item/placement-math'
import useInteractionScope from '../store/use-interaction-scope'
import { familyGroundPoint } from './family-surface-point'
import { commitFreshPlacementSubtree } from './fresh-planar-placement'
import { changedFields } from './gesture-changes'
import {
  buildIntentPlanCommitPatch,
  publishIntentPlanSnap,
  resolveIntentPlanMoveSnap,
} from './intent-plan-move'
import {
  isMemberSurface,
  type MemberSurface,
  memberFeatureOf,
  nearestMemberSurface,
} from './member-surface'
import { nodePatchesPreview } from './node-patch-preview'
import { snapSurfacePlacement, surfacePlacementBlocked } from './placement-family-snaps'
import { stripPlacementMetadataFlags } from './placement-metadata'
import { groundRelativePlacementPosition } from './placement-presentation'
import { runGesture } from './run-gesture'
import { surfaceAttachmentUpdates } from './surface-attachment'

export type PlacementInput = {
  /** The hit is expressed in the host's geometry frame, or the chosen parent's frame on empty ground. */
  point: [number, number, number]
  /** Where what is moved by a grip stood when it was taken, in the same frame. */
  from?: [number, number, number]
  parentId: string | null
  host?: AnyNode
  feature?: string
  alt?: boolean
  gridStep: number
  view: '2d' | '3d'
  side?: 'front' | 'back'
  moving?: boolean
  flipped?: boolean
  /** Gesture-owned integer count of 45° steps for free-rotatable surface placements. */
  turn?: number
  alignment?: { candidates: readonly AlignmentAnchor[]; magnetic: boolean }
  /** The pointed face of `host` offers no surface (a wall-mounted item's front or side). */
  unsupported?: boolean
  /** The pointer is on a wall that opens nowhere: no straight face for an opening. */
  unopenable?: boolean
}

/** A wall with no opening chart: a curved one. */
export const unopenableWall = (host: AnyNode) =>
  placementSurface(host) === 'wall' && openingHostFeatures(host).length === 0

export type PlacementProposal = {
  /** Parent-local landing point when the rendered support differs from the node origin. */
  placementPoint?: [number, number, number]
  node: AnyNode
  valid: boolean
  reason?: string
  guides?: AlignmentGuide[]
  bindingSnap?: PlanBindingSnapResult | null
  /** What the kind's own landing asks of other nodes (`placeOnHost`). */
  changes?: readonly { id: string; data: Partial<AnyNode> }[]
}
/** On the grid; what is moved from `from` stays there rather than go back against the pointer. */
const quantize = (value: number, step: number, from?: number) => {
  const snapped = step > 0 ? Math.round(value / step) * step : value
  if (from === undefined || step <= 0) return snapped
  if (Math.abs(value - from) < 1e-6) return from
  return value > from ? Math.max(from, snapped) : Math.min(from, snapped)
}

// Named `i18n` so the catalog extractor sees these refusal messages.
const i18n = defaultI18n
const placementMessages = {
  wall: () =>
    i18n._({ id: 'editor.placement.needsWall', message: 'Point at a wall to place this.' }),
  wallIn3d: () =>
    i18n._({
      id: 'editor.placement.hangIn3d',
      message: 'Switch to 3D to hang this on a wall.',
    }),
  curvedWall: () =>
    i18n._({
      id: 'editor.placement.curvedWall',
      message: 'Curved walls take no doors or windows. Point at a straight wall.',
    }),
  ceiling: () =>
    i18n._({
      id: 'editor.placement.needsCeiling',
      message: 'Point at a ceiling to place this.',
    }),
  roof: () =>
    i18n._({
      id: 'editor.placement.needsRoofSlope',
      message: 'Point at a roof slope to place this.',
    }),
  surface: () =>
    i18n._({
      id: 'editor.placement.unsupportedSurface',
      message: 'This can’t be placed on this surface.',
    }),
  otherSurface: () =>
    i18n._({
      id: 'editor.placement.changeSurfaceIn3d',
      message: 'Switch to 3D to move this onto another surface.',
    }),
  fit: () =>
    i18n._({ id: 'editor.placement.doesNotFit', message: 'There isn’t room for this here.' }),
  generic: () => i18n._({ id: 'editor.placement.invalid', message: 'This can’t be placed here.' }),
}

function turnedYaw(yaw: number, turn: number): number {
  const direction = turn > 0 ? 1 : -1
  for (let i = 0; i < Math.abs(turn); i++) yaw = steppedRotation(yaw, direction)
  return yaw
}

function turnRotation(node: AnyNode, turn: number) {
  if (!turn || !('rotation' in node)) return
  if (Array.isArray(node.rotation))
    Object.assign(node, {
      rotation: [node.rotation[0], turnedYaw(node.rotation[1], turn), node.rotation[2]],
    })
  else if (typeof node.rotation === 'number')
    Object.assign(node, { rotation: turnedYaw(node.rotation, turn) })
}

/** A refused placement still follows the cursor, parented as on empty ground, with its reason. */
function refusedAtCursor(
  node: AnyNode,
  input: PlacementInput,
  nodes: Readonly<Record<string, AnyNode>>,
  reason: string,
  elevation = 0,
): PlacementProposal {
  if (!('position' in node) || !Array.isArray(node.position)) {
    if (!input.host) return { node, valid: false, reason }
    const placement = nodeRegistry.forNode(node)?.placement
    if (placement?.family !== 'place-on-surface' || !placement.position)
      return { node, valid: false, reason }
    // Outline-authored kinds need a cursor-local shape for the transient refused pose.
    node = { ...node, ...placement.position(node, [0, 0, 0]) } as AnyNode
  }
  const poses = worldPoses(nodes, { explicitParents: true })
  const from = input.host ? poses.pose(input.host.id) : null
  const to = input.parentId ? poses.pose(input.parentId) : null
  const world = from ? transformPoint(from, input.point) : input.point
  const position = from
    ? relativeSurfaceFrame(frame(world), to ?? frame([0, 0, 0])).position
    : input.point
  const next = {
    ...node,
    parentId: input.parentId,
    position: [position[0], position[1] + elevation, position[2]],
  } as AnyNode & {
    surfaceBinding?: SurfaceBinding
  }
  delete next.surfaceBinding
  turnRotation(next, input.turn ?? 0)
  if (isElementNode(next)) delete next.hostedBy
  return { node: next, valid: false, reason, placementPoint: position }
}

const asked = new WeakMap<AnyNode, { by: PlacementDefinition; surface?: PlacementSurface }>()
/** The one surface this node goes on, where its kind names one: asked once for a node. */
export function requiredSurface(
  node: AnyNode,
  definition: PlacementDefinition,
): PlacementSurface | undefined {
  let answer = asked.get(node)
  if (answer?.by !== definition) {
    answer = { by: definition, surface: definition.surface?.(node) }
    asked.set(node, answer)
  }
  return answer.surface
}

/** A floor-standing node on a multi-surface kind (e.g. a catalog floor item) snaps against walls on the floor. */
export function isFloorStandingSurfacePlacement(
  node: AnyNode,
  definition: PlacementDefinition,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  if (definition.family !== 'place-on-surface') return false
  const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  if (
    binding &&
    placementSurface(nodes[binding.target], binding.feature, (id) => nodes[id]) === 'wall'
  )
    return false
  const floorPlaced = nodeRegistry.forNode(node)?.capabilities.floorPlaced
  return (
    Boolean(floorPlaced && (!floorPlaced.applies || floorPlaced.applies(node))) &&
    definition.surface !== undefined &&
    requiredSurface(node, definition) === undefined &&
    definition.options.surfaces.includes('floor')
  )
}

/**
 * A new thing waits on the storey until it is put where it goes. One that cannot stand on a floor
 * (a door, a ceiling lamp) is not on that one: it keeps to no surface yet.
 */
export function onlyWaitsOnFloor(
  node: AnyNode,
  definition: PlacementDefinition,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  if ('surfaceBinding' in node && node.surfaceBinding) return false
  if (!node.parentId || placementSurface(nodes[node.parentId]) !== 'floor') return false
  if (definition.family === 'hosted-opening') return true
  if (definition.family !== 'place-on-surface') return false
  const surface = requiredSurface(node, definition)
  return surface ? surface !== 'floor' : !definition.options.surfaces.includes('floor')
}

/** A new thing its kind hangs in 3D (`hungIn3d`): one that hangs already keeps its height in plan. */
export function lacksPlanHeight(
  node: AnyNode,
  definition: PlacementDefinition,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  if (definition.family !== 'place-on-surface' || !definition.options.hungIn3d) return false
  if ('surfaceBinding' in node && node.surfaceBinding) return false
  const surface = requiredSurface(node, definition)
  if (surface !== definition.options.hungIn3d) return false
  return placementSurface(node.parentId ? nodes[node.parentId] : undefined) !== surface
}

/** The member surface a kind asks for: the one pointed at, else the nearest on the pointed host. */
function memberSurfaceUnder(
  node: AnyNode,
  definition: PlacementDefinition,
  input: PlacementInput,
  nodes: Readonly<Record<string, AnyNode>>,
): MemberSurface | null {
  const feature = memberFeatureOf(node, definition)
  const host = input.host
  if (!feature || !host) return null
  const pose = worldPoses(nodes, { explicitParents: true }).pose(host.id)
  const world = pose ? transformPoint(pose, input.point) : input.point
  const candidates = isMemberSurface(host, feature, nodes)
    ? [host]
    : 'children' in host
      ? host.children.flatMap((id) => nodes[id] ?? [])
      : []
  return nearestMemberSurface(candidates, feature, world, nodes, Number.POSITIVE_INFINITY)
}

export function placeOnSurface(
  node: AnyNode,
  definition: PlacementDefinition,
  input: PlacementInput,
  nodes: Readonly<Record<string, AnyNode>>,
): PlacementProposal {
  if (definition.family !== 'place-on-surface') throw new Error('Wrong placement family')
  const member = memberSurfaceUnder(node, definition, input, nodes)
  if (member) input = { ...input, host: member.host, feature: member.feature, point: member.point }
  if (input.unsupported) return refusedAtCursor(node, input, nodes, placementMessages.surface())
  const standsOnFloor = isFloorStandingSurfacePlacement(node, definition, nodes)
  if (input.view === '2d' && lacksPlanHeight(node, definition, nodes))
    return refusedAtCursor(node, input, nodes, placementMessages.wallIn3d())
  const surface = requiredSurface(node, definition)
  if (surface && surface !== placementSurface(input.host, input.feature, (id) => nodes[id]))
    return refusedAtCursor(
      node,
      input,
      nodes,
      surface === 'wall' || surface === 'ceiling' || surface === 'roof'
        ? placementMessages[surface]()
        : placementMessages.surface(),
    )
  if (
    !definition.options.surfaces.includes(placementSurface(input.host)) ||
    (input.host &&
      placementSurface(input.host) === 'floor' &&
      !surfaceFeatures(input.host).length) ||
    (standsOnFloor &&
      (placementSurface(input.host) === 'ceiling' || placementSurface(input.host) === 'roof'))
  ) {
    if (
      !definition.options.surfaces.includes(placementSurface(input.host)) &&
      (definition.options.surfaces.length !== 1 || definition.options.surfaces[0] !== 'floor')
    )
      return refusedAtCursor(
        node,
        input,
        nodes,
        definition.options.surfaces.length === 1 && definition.options.surfaces[0] === 'roof'
          ? placementMessages.roof()
          : placementMessages.surface(),
      )
    const poses = worldPoses(nodes, { explicitParents: true })
    const host = input.host ? poses.pose(input.host.id) : null
    const parent = input.parentId ? poses.pose(input.parentId) : null
    const world = host ? transformPoint(host, input.point) : input.point
    const inParent = (at: [number, number, number]) =>
      relativeSurfaceFrame(frame(at), parent ?? frame([0, 0, 0])).position
    const point = inParent(world)
    input = {
      ...input,
      host: undefined,
      feature: undefined,
      point: [point[0], 0, point[2]],
      from: input.from && inParent(host ? transformPoint(host, input.from) : input.from),
    }
  }
  const wallSnap = Boolean(standsOnFloor && input.host && placementSurface(input.host) === 'wall')
  if (definition.options.parent === 'site' && definition.position && input.host) {
    const poses = worldPoses(nodes, { explicitParents: true })
    const host = poses.pose(input.host.id)
    const parent = input.parentId ? poses.pose(input.parentId) : null
    const world = host ? transformPoint(host, input.point) : input.point
    input = {
      ...input,
      host: undefined,
      feature: undefined,
      point: relativeSurfaceFrame(frame(world), parent ?? frame([0, 0, 0])).position,
      from:
        input.from &&
        relativeSurfaceFrame(
          frame(host ? transformPoint(host, input.from) : input.from),
          parent ?? frame([0, 0, 0]),
        ).position,
    }
  }
  if (
    input.host &&
    !member &&
    placementSurface(input.host) === 'roof' &&
    !roofSurfaceFeatureAt(input.host, input.point) &&
    !input.alt
  )
    return refusedAtCursor(node, input, nodes, placementMessages.roof())
  const previousBinding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  const surfaceClass = (host: AnyNode | undefined) => {
    const category = placementSurface(host)
    return standsOnFloor && category === 'wall' ? 'floor' : category
  }
  if (
    input.view === '2d' &&
    nodes[node.id] &&
    !onlyWaitsOnFloor(node, definition, nodes) &&
    surfaceClass(
      previousBinding
        ? nodes[previousBinding.target]
        : node.parentId
          ? nodes[node.parentId]
          : undefined,
    ) !== surfaceClass(input.host)
  )
    return refusedAtCursor(node, input, nodes, placementMessages.otherSurface())
  const step = input.alt ? 0 : input.gridStep
  let feature = input.feature
  let lineCoordinates: { u: number; v: number } | undefined = member
    ? { u: quantize(member.u, step), v: 0 }
    : undefined
  if (
    input.host &&
    !member &&
    placementSurface(input.host) === 'roof' &&
    definition.options.snapTo?.some((s) => s === 'ridge' || s === 'eave')
  ) {
    const lines = roofSurfaceLines(input.host).filter((line) =>
      definition.options.snapTo?.some((s) => line.feature.startsWith(`${s}:`)),
    )
    let distance = Infinity
    for (const line of lines) {
      const at = roofLineCoordinates(line, input.point)
      const u = Math.max(
        0,
        Math.min(
          at.length,
          quantize(at.u, step, input.from && roofLineCoordinates(line, input.from).u),
        ),
      )
      const x = line.start[0] + at.dx * u,
        z = line.start[1] + at.dz * u
      const d = Math.hypot(x - input.point[0], z - input.point[2])
      if (d < distance) {
        distance = d
        feature = line.feature
        lineCoordinates = { u, v: 0 }
      }
    }
    if (!lineCoordinates) return refusedAtCursor(node, input, nodes, placementMessages.roof())
  }
  let parentId =
    definition.options.parent === 'host' &&
    input.host &&
    'children' in input.host &&
    placementSurface(input.host) !== 'floor' &&
    !wallSnap
      ? input.host.id
      : input.parentId
  if (definition.options.parent !== 'host') {
    const visited = new Set<string>()
    while (
      parentId &&
      nodes[parentId]?.type !== definition.options.parent &&
      !visited.has(parentId)
    ) {
      visited.add(parentId)
      parentId = nodes[parentId]?.parentId ?? null
    }
    if (!parentId) return refusedAtCursor(node, input, nodes, placementMessages.surface())
  }
  for (let host = input.host; host; host = host.parentId ? nodes[host.parentId] : undefined)
    if (host.id === node.id) return refusedAtCursor(node, input, nodes, placementMessages.surface())
  const next = { ...node, parentId } as AnyNode & {
    position: [number, number, number]
    surfaceBinding?: SurfaceBinding
  }
  if (isElementNode(next)) {
    next.containedIn = (
      definition.options.parent === 'host' ? input.parentId : parentId
    ) as typeof next.containedIn
    if (definition.options.parent === 'host' && input.host && feature && !wallSnap)
      next.hostedBy = {
        hostId: input.host.id,
        surfaceId: feature,
        cutMode: elementBaseKind(next.type)?.traits.includes('aperture') ? 'through' : 'none',
      }
    else delete next.hostedBy
    delete next.partOf
  }
  const turn = input.turn ?? 0
  let placementPoint: PlacementProposal['placementPoint']
  if (
    wallSnap &&
    input.host &&
    feature &&
    surfaceFeatures(input.host, (id) => nodes[id]).includes(feature)
  ) {
    // Wall contact for floor-standing items is a placement-time snap only: never bind to the wall.
    delete next.surfaceBinding
    if ('wallId' in next) delete (next as { wallId?: string }).wallId
    if ('surfaceRotation' in next) delete (next as { surfaceRotation?: number }).surfaceRotation
    const coordinates = surfaceCoordinates(input.host, feature, input.point, (id) => nodes[id])
    let u = quantize(coordinates.u, step)
    let fits = true
    const footprint = nodeRegistry
      .forNode(node)
      ?.capabilities.floorPlaced?.footprint?.(node, { nodes })
    if (!input.alt && input.view === '2d') {
      const boundary = surfaceBoundary(input.host, feature, (id) => nodes[id]).map((point) =>
        surfaceCoordinates(input.host!, feature!, point, (id) => nodes[id]),
      )
      if (boundary.length) {
        const width = footprint?.dimensions[0] ?? 0
        const minU = Math.min(...boundary.map((p) => p.u)) + width / 2
        const maxU = Math.max(...boundary.map((p) => p.u)) - width / 2
        fits = minU <= maxU
        if (fits) u = Math.max(minU, Math.min(maxU, u))
      }
    }
    const wallSnapOffset = (footprint?.dimensions[2] ?? 0) / 2
    const poses = worldPoses(nodes, { explicitParents: true })
    const hostPose = poses.pose(input.host.id)
    const parentPose = parentId ? poses.pose(parentId) : null
    const localAt = evaluateSurface(input.host, feature, u, 0, (id) => nodes[id])
    const worldAt = hostPose ? composeFrames(hostPose, localAt) : localAt
    const parentAt = relativeSurfaceFrame(worldAt, parentPose ?? frame([0, 0, 0]))
    const normal = parentAt.axes[1]
    const baseOffset = definition.offset?.(node, !!input.moving) ?? 0
    next.position = [
      parentAt.position[0] + normal[0] * wallSnapOffset,
      baseOffset,
      parentAt.position[2] + normal[2] * wallSnapOffset,
    ]
    if ('rotation' in node) {
      const yaw = Math.atan2(normal[0], normal[2]) + turn * TUNING.turn.key
      Object.assign(next, {
        rotation: Array.isArray(node.rotation) ? [0, yaw, 0] : yaw,
      })
    }
    if (!fits) return { node: next, valid: false, reason: placementMessages.fit() }
    const parentNode = parentId ? nodes[parentId] : undefined
    if (
      parentNode &&
      placementSurface(parentNode) === 'floor' &&
      !surfaceFeatures(parentNode).length
    )
      Object.assign(next, resolveSupportSlabPatch(next, nodes))
  } else if (
    input.host &&
    feature &&
    surfaceFeatures(input.host, (id) => nodes[id]).includes(feature)
  ) {
    let coordinates =
      lineCoordinates ?? surfaceCoordinates(input.host, feature, input.point, (id) => nodes[id])
    if (!lineCoordinates && placementSurface(input.host) === 'roof' && step > 0) {
      // Roof bindings retain plan coordinates; quantization happens in the metric surface frame.
      const origin = evaluateSurface(input.host, feature, 0, 0)
      const at = evaluateSurface(input.host, feature, coordinates.u, coordinates.v)
      const delta = at.position.map((v, i) => v - origin.position[i]!)
      const along = (axis: readonly number[]) => {
        const reach = (to: readonly number[]) => axis.reduce((sum, v, i) => sum + v * to[i]!, 0)
        return quantize(
          reach(delta),
          step,
          input.from && reach(input.from.map((v, i) => v - origin.position[i]!)),
        )
      }
      const a = along(origin.axes[0]),
        b = along(origin.axes[2])
      const point = origin.position.map(
        (v, i) => v + a * origin.axes[0][i]! + b * origin.axes[2][i]!,
      ) as [number, number, number]
      coordinates = surfaceCoordinates(input.host, feature, point)
    }
    const from =
      input.from && surfaceCoordinates(input.host, feature, input.from, (id) => nodes[id])
    const roof = placementSurface(input.host) === 'roof'
    next.surfaceBinding = {
      target: input.host.id,
      feature,
      u: roof ? coordinates.u : quantize(coordinates.u, step, from?.u),
      v: roof ? coordinates.v : quantize(coordinates.v, step, from?.v),
      offset: previousBinding?.offset ?? definition.offset?.(node, !!input.moving) ?? 0,
      pose: definition.options.pose,
    }
    if (!input.alt && input.view === '2d' && placementSurface(input.host) === 'wall') {
      const boundary = surfaceBoundary(input.host, feature, (id) => nodes[id]).map((point) =>
        surfaceCoordinates(input.host!, feature!, point, (id) => nodes[id]),
      )
      if (boundary.length) {
        const bounds = nodeRegistry
          .forNode(next)
          ?.capabilities.floorPlaced?.footprint?.(next, { nodes })
        const width = bounds?.dimensions[0] ?? 0
        const height = bounds?.dimensions[1] ?? 0
        const minU = Math.min(...boundary.map((p) => p.u)) + width / 2
        const maxU = Math.max(...boundary.map((p) => p.u)) - width / 2
        const minV = Math.min(...boundary.map((p) => p.v))
        const maxV = Math.max(...boundary.map((p) => p.v)) - height
        if (minU > maxU || (!from && minV > maxV))
          return { node: next, valid: false, reason: placementMessages.fit() }
        next.surfaceBinding.u = Math.max(minU, Math.min(maxU, next.surfaceBinding.u))
        // The plan moves nothing up or down: what already hangs there keeps its height.
        if (!from) next.surfaceBinding.v = Math.max(minV, Math.min(maxV, next.surfaceBinding.v))
      }
    }
    const wallNormal =
      Math.abs(
        evaluateSurface(input.host, feature, coordinates.u, coordinates.v, (id) => nodes[id])
          .axes[1][1],
      ) < 0.1
    // World yaw is not a turn about a vertical face's normal: that would roll the item.
    if (wallNormal && definition.options.pose === 'normal')
      Object.assign(next, { surfaceRotation: 0 })
    else if (input.moving && !previousBinding && 'rotation' in node) {
      const source = editRecord(nodes)
      source[node.id] = node
      const poses = worldPoses(source, { explicitParents: true })
      const original = poses.pose(node.id)
      const target = poses.pose(input.host.id)
      if (original && target)
        Object.assign(next, {
          surfaceRotation:
            surfaceYaw(original) -
            surfaceYaw(target) -
            surfaceYaw(
              evaluateSurface(input.host, feature, coordinates.u, coordinates.v, (id) => nodes[id]),
            ),
        })
    }
    if (turn && !wallNormal)
      Object.assign(next, {
        surfaceRotation: turnedYaw(
          ('surfaceRotation' in next ? next.surfaceRotation : 0) ?? 0,
          turn,
        ),
      })
    Object.assign(
      next,
      resolveNodeSurfacePose(
        next,
        next.surfaceBinding,
        parentId,
        nodes,
        'surfaceRotation' in next ? next.surfaceRotation : 0,
      ),
    )
    if (
      definition.options.pose === 'vertical' &&
      'rotation' in node &&
      Array.isArray(node.rotation)
    ) {
      const source = editRecord(nodes)
      source[node.id] = node
      const poses = worldPoses(source, { explicitParents: true })
      const original = input.moving ? poses.pose(node.id) : null
      const parent = parentId ? poses.pose(parentId) : null
      Object.assign(next, {
        rotation: [
          0,
          turnedYaw(
            original ? surfaceYaw(original) - (parent ? surfaceYaw(parent) : 0) : node.rotation[1],
            turn,
          ),
          0,
        ],
      })
    } else if (
      definition.options.pose === 'vertical' &&
      !lineCoordinates &&
      'rotation' in node &&
      typeof node.rotation === 'number' &&
      turn
    ) {
      Object.assign(next, { rotation: turnedYaw(node.rotation, turn) })
    }
  } else {
    delete next.surfaceBinding
    let point = input.point
    let from = input.from
    if (parentId !== (input.host?.id ?? input.parentId)) {
      const poses = worldPoses(nodes, { explicitParents: true })
      const fromId = input.host?.id ?? input.parentId
      const source = fromId ? poses.pose(fromId) : null
      const to = parentId ? poses.pose(parentId) : null
      const carried = (at: [number, number, number]) =>
        relativeSurfaceFrame(
          frame(source ? transformPoint(source, at) : at),
          to ?? frame([0, 0, 0]),
        ).position
      point = carried(point)
      from &&= carried(from)
    }
    next.position = [
      quantize(point[0], step, from?.[0]),
      point[1] + (previousBinding?.offset ?? definition.offset?.(node, !!input.moving) ?? 0),
      quantize(point[2], step, from?.[2]),
    ]
    if (
      input.moving &&
      node.parentId !== parentId &&
      'rotation' in node &&
      Array.isArray(node.rotation)
    ) {
      const source = editRecord(nodes)
      source[node.id] = node
      const poses = worldPoses(source, { explicitParents: true })
      const original = poses.pose(node.id)
      const parent = parentId ? poses.pose(parentId) : null
      if (original)
        Object.assign(next, {
          rotation: [
            node.rotation[0],
            surfaceYaw(original) - (parent ? surfaceYaw(parent) : 0),
            node.rotation[2],
          ],
        })
    }
    turnRotation(next, turn)
    if (definition.options.parent === 'site') {
      placementPoint = familyGroundPoint(parentId ? nodes[parentId] : undefined, next.position)
      next.position[1] = 0
    }
    if (definition.position) {
      Object.assign(next, definition.position(node, next.position))
      if (!('position' in node)) delete (next as Partial<typeof next>).position
    }
    if (parentId && definition.options.parent === 'level')
      Object.assign(next, resolveSupportSlabPatch(next, nodes))
  }
  if (
    !input.alt &&
    input.view === '2d' &&
    input.host &&
    next.surfaceBinding &&
    placementSurface(input.host) === 'item'
  ) {
    const host = input.host
    const binding = next.surfaceBinding
    const boundary = surfaceBoundary(host, binding.feature, (id) => nodes[id]).map((p) => {
      const at = surfaceCoordinates(host, binding.feature, p, (id) => nodes[id])
      return [at.u, at.v] as [number, number]
    })
    if (
      boundary.length &&
      !surfaceRegionContainsPoint({ kind: 'polygon', points: boundary }, [binding.u, binding.v])
    )
      return {
        node: next,
        valid: false,
        reason: i18n._({
          id: 'editor.placement.outsideSurface',
          message: 'Place the object inside the supporting surface.',
        }),
      }
  }
  if (!input.alt && input.host && placementSurface(input.host) === 'item') {
    const normal = next.surfaceBinding
      ? evaluateSurface(
          input.host,
          next.surfaceBinding.feature,
          next.surfaceBinding.u,
          next.surfaceBinding.v,
          (id) => nodes[id],
        ).axes[1]
      : [0, 1, 0]
    if (normal[1]! > 0.75) {
      const footprint = nodeRegistry
        .forNode(next)
        ?.capabilities.floorPlaced?.footprint?.(next, { nodes })
      const size = footprint?.dimensions ?? ([0, 0, 0] as const)
      const rotation =
        'rotation' in next
          ? Array.isArray(next.rotation)
            ? next.rotation
            : ([0, next.rotation, 0] as [number, number, number])
          : ([0, 0, 0] as [number, number, number])
      const bounds = nodeRegistry.forNode(next)?.capabilities.dragBounds?.(next, nodes)
      const midpoint = bounds?.center ?? [0, size[1] / 2, 0]
      const localBounds = bounds
        ? {
            min: midpoint.map((n, i) => n - bounds.size[i]! / 2) as [number, number, number],
            max: midpoint.map((n, i) => n + bounds.size[i]! / 2) as [number, number, number],
          }
        : undefined
      const at = next.position
      if (
        !resolveSurfacePlacement({
          host: input.host,
          childKind: next.type,
          childId: next.id,
          childFootprint: { size, rotationY: rotation[1], rotation, localBounds },
          hit: { point: at, normalWorldY: 1 },
          origin: at,
          scene: {
            get: <N extends AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
            nodes: () => nodes,
          },
        })
      )
        return {
          node: next,
          valid: false,
          reason: i18n._({
            id: 'editor.placement.outsideSurface',
            message: 'Place the object inside the supporting surface.',
          }),
        }
    }
  }
  // Binding owns the whole pose; old axis/base constraints must not survive a surface change.
  if (isElementNode(next)) {
    delete next.base
    delete next.top
    delete next.planBinding
  }
  let guides: AlignmentGuide[] = []
  let bindingSnap: PlanBindingSnapResult | null = null
  if (!input.alt && input.host && next.surfaceBinding && !lineCoordinates && !wallSnap) {
    const host = input.host
    const binding = next.surfaceBinding
    const candidates =
      'children' in host
        ? host.children.flatMap((id) => {
            const sibling = nodes[id]
            if (
              !sibling ||
              sibling.id === node.id ||
              !('surfaceBinding' in sibling) ||
              sibling.surfaceBinding?.target !== host.id ||
              sibling.surfaceBinding.feature !== binding.feature
            )
              return []
            return [
              {
                nodeId: id,
                kind: 'center' as const,
                x: sibling.surfaceBinding.u,
                z: sibling.surfaceBinding.v,
              },
            ]
          })
        : []
    const aligned = resolveAlignment({
      moving: [{ nodeId: node.id, kind: 'center', x: binding.u, z: binding.v }],
      candidates,
      threshold: TUNING.line.align,
    })
    if (input.alignment?.magnetic && aligned.snap) {
      next.surfaceBinding = {
        ...binding,
        u: binding.u + aligned.snap.dx,
        v: binding.v + aligned.snap.dz,
      }
      Object.assign(
        next,
        resolveNodeSurfacePose(
          next,
          next.surfaceBinding,
          parentId,
          nodes,
          'surfaceRotation' in next ? next.surfaceRotation : 0,
        ),
      )
    }
    const poses = worldPoses(nodes, { explicitParents: true })
    const hostPose = poses.pose(host.id) ?? frame([0, 0, 0])
    const levelPose = input.parentId ? poses.pose(input.parentId) : null
    const project = (point: { x: number; z: number }) => {
      const local = evaluateSurface(host, binding.feature, point.x, point.z).position
      const world = transformPoint(hostPose, local)
      const at = relativeSurfaceFrame(frame(world), levelPose ?? frame([0, 0, 0])).position
      return { x: at[0], z: at[2] }
    }
    guides = aligned.guides.map((guide) => ({
      ...guide,
      from: project(guide.from),
      to: project(guide.to),
      anchor: project(guide.anchor),
    }))
  }
  if (
    !input.alt &&
    input.alignment &&
    parentId === input.parentId &&
    placementSurface(input.host) === 'floor'
  ) {
    const alignment = resolveAlignment({
      moving: nodeAlignmentAnchors(next, nodes),
      candidates: input.alignment.candidates,
      threshold: TUNING.line.align,
    })
    guides = alignment.guides
    if (input.alignment.magnetic && alignment.snap) {
      next.position = [
        next.position[0] + alignment.snap.dx,
        next.position[1],
        next.position[2] + alignment.snap.dz,
      ]
      if (next.surfaceBinding && input.host) {
        const poses = worldPoses(nodes, { explicitParents: true })
        const parent = parentId ? poses.pose(parentId) : null
        const host = poses.pose(input.host.id)
        const world = parent ? transformPoint(parent, next.position) : next.position
        const local = relativeSurfaceFrame(frame(world), host ?? frame([0, 0, 0])).position
        const at = surfaceCoordinates(
          input.host,
          next.surfaceBinding.feature,
          local,
          (id) => nodes[id],
        )
        next.surfaceBinding = { ...next.surfaceBinding, u: at.u, v: at.v }
      }
    }
  }
  if (
    !input.alt &&
    !wallSnap &&
    (!next.surfaceBinding || placementSurface(input.host) === 'floor') &&
    definition.options.snapTo?.includes('axis')
  ) {
    Object.assign(
      next,
      snapSurfacePlacement(
        next,
        { ...definition, options: { ...definition.options, snapTo: ['axis'] } },
        nodes,
        input.point,
      ),
    )
    if (next.surfaceBinding && input.host) {
      const poses = worldPoses(nodes, { explicitParents: true })
      const parent = parentId ? poses.pose(parentId) : null
      const world = parent ? transformPoint(parent, next.position) : next.position
      const local = relativeSurfaceFrame(
        frame(world),
        poses.pose(input.host.id) ?? frame([0, 0, 0]),
      ).position
      const at = surfaceCoordinates(
        input.host,
        next.surfaceBinding.feature,
        local,
        (id) => nodes[id],
      )
      next.surfaceBinding = { ...next.surfaceBinding, u: at.u, v: at.v }
    }
  }
  if (
    !wallSnap &&
    definition.options.snapTo?.includes('axis') &&
    'position' in next &&
    parentId === input.parentId
  ) {
    const snap = resolveIntentPlanMoveSnap({
      node,
      nodes,
      point: [input.point[0], input.point[2]],
      levelId: parentId,
      enabled: !input.alt && input.gridStep > 0,
    })
    bindingSnap = snap
    Object.assign(next, buildIntentPlanCommitPatch(node, snap))
    if (snap && !snap.willUnbind) {
      next.position = [snap.point[0], next.position[1], snap.point[1]]
      delete next.surfaceBinding
    }
  }
  if (!input.alt && definition.options.snapTo?.includes('port')) {
    const mated = snapSurfacePlacement(
      next,
      { ...definition, options: { ...definition.options, snapTo: ['port'] } },
      nodes,
      input.host ? next.position : input.point,
    )
    if (!('surfaceBinding' in mated) || !mated.surfaceBinding) delete next.surfaceBinding
    Object.assign(next, mated)
  }
  const ground = input.host ?? (parentId ? nodes[parentId] : undefined)
  const landed =
    ground &&
    definition.placeOnHost?.(next, {
      host: ground,
      point: input.point,
      nodes,
      free: !!input.alt || !input.alignment?.magnetic,
      gridStep: step,
      turned: (yaw) => turnedYaw(yaw, turn),
    })
  if (landed) {
    const blocked = input.alt ? null : landed.blocked
    return {
      node: landed.node,
      valid: landed.valid && !blocked,
      guides: landed.guides ?? guides,
      changes: landed.changes,
      ...(blocked && { reason: blocked }),
    }
  }
  return { node: next, valid: true, guides, bindingSnap, placementPoint }
}

export function placeHostedOpening(
  node: AnyNode,
  definition: PlacementDefinition,
  input: PlacementInput,
  nodes: Readonly<Record<string, AnyNode>>,
): PlacementProposal {
  if (definition.family !== 'hosted-opening') throw new Error('Wrong placement family')
  const host = input.host
  if (host && definition.placeOnHost) {
    const placed = { ...node, ...definition.placedFields?.(node) } as AnyNode
    const result = definition.placeOnHost(placed, {
      host,
      point: [
        quantize(input.point[0], input.alt ? 0 : input.gridStep, input.from?.[0]),
        input.point[1],
        input.point[2],
      ],
      side: input.side,
      nodes,
      free: !!input.alt,
      gridStep: input.alt ? 0 : input.gridStep,
    })
    if (result) return { ...result, ...(result.blocked && { reason: result.blocked }) }
  }
  if (
    host &&
    placementSurface(host) === 'roof' &&
    definition.options.hosts.includes('roof') &&
    !definition.options.hosts.includes('wall')
  ) {
    const surfaceDefinition: PlacementDefinition = {
      family: 'place-on-surface',
      options: { surfaces: ['roof'], pose: 'normal', parent: 'host' },
    }
    let draft = node
    if (
      input.moving &&
      'rotation' in node &&
      typeof node.rotation === 'number' &&
      !('surfaceBinding' in node && node.surfaceBinding) &&
      input.feature
    ) {
      const at = evaluateSurface(host, input.feature, input.point[0], input.point[2])
      // A legacy opening keeps its existing angle when first moved onto a binding.
      draft = { ...node, surfaceRotation: node.rotation - surfaceYaw(at) } as AnyNode
    }
    const proposal = placeOnSurface(draft, surfaceDefinition, input, nodes)
    proposal.node = {
      ...proposal.node,
      ...definition.placedFields?.(proposal.node, {
        nodes,
        host,
        moving: input.moving,
        supportElevation: null,
      }),
    } as AnyNode
    return proposal
  }
  const refuse = (at: PlacementInput) =>
    refusedAtCursor(
      // Host-chart openings need a transient pose for their hostless fallback geometry.
      'position' in node
        ? node
        : ({ ...node, position: [0, 0, 0] } as AnyNode & { position: [number, number, number] }),
      at,
      nodes,
      definition.options.hosts.includes('wall')
        ? input.unopenable
          ? placementMessages.curvedWall()
          : placementMessages.wall()
        : definition.options.hosts.includes('roof')
          ? placementMessages.roof()
          : placementMessages.surface(),
      'position' in node && Array.isArray(node.position)
        ? definition.options.vertical === 'bottom'
          ? 'height' in node && typeof node.height === 'number'
            ? node.height / 2
            : 0
          : node.position[1]
        : 0,
    )
  if (!definition.options.hosts.includes('wall') || !host || !openingHostFeatures(host).length)
    return refuse(input)
  const step = input.alt ? 0 : input.gridStep
  const originalOffset = 'position' in node ? node.position[2] : 0
  const placed = definition.placedFields?.(node, {
    nodes,
    supportElevation: null,
    host,
    side: input.side,
    moving: input.moving,
    flipped: input.flipped,
    point: input.point,
  })
  node = { ...node, ...placed } as AnyNode
  const original = node as AnyNode & { position: [number, number, number]; height: number }
  const point: [number, number, number] = [
    quantize(
      placed && 'position' in placed && Array.isArray(placed.position)
        ? placed.position[0]
        : input.point[0],
      step,
      input.from?.[0],
    ),
    definition.options.vertical === 'bottom'
      ? original.height / 2
      : input.view === '2d'
        ? original.position[1]
        : quantize(
            input.point[1] - original.height / 2,
            step,
            input.from && input.from[1] - original.height / 2,
          ) +
          original.height / 2,
    0,
  ]
  // All openings share sill/centre/head and edge alignment, in either canvas.
  if (!input.alt && input.alignment?.magnetic && 'children' in host) {
    const size = node as AnyNode & { width: number; height: number }
    for (const axis of [0, 1] as const) {
      if (axis === 1 && (input.view === '2d' || definition.options.vertical === 'bottom')) continue
      let distance = 0.08
      const half = (axis === 0 ? size.width : size.height) / 2
      for (const id of host.children) {
        const sibling = nodes[id]
        if (
          !sibling ||
          sibling.id === node.id ||
          !('position' in sibling) ||
          !('width' in sibling) ||
          !('height' in sibling) ||
          typeof sibling.height !== 'number'
        )
          continue
        const siblingHalf = (axis === 0 ? sibling.width : sibling.height) / 2
        for (const edge of [-1, 0, 1])
          for (const own of [-1, 0, 1]) {
            const candidate = sibling.position[axis] + edge * siblingHalf - own * half
            const delta = Math.abs(candidate - point[axis])
            if (delta < distance) {
              distance = delta
              point[axis] = candidate
            }
          }
      }
    }
  }
  const held = definition.clamp?.(node, host, point, nodes, input.feature)
  // Alt lets go of the clamp, never of what the kind goes on.
  if (held === null) {
    const at = input.feature && openingHostFrame(host, input.feature, input.point[0], 0)
    return refuse(at ? { ...input, point: at.position } : input)
  }
  const clamped = !input.alt && held ? held : { position: point, valid: true }
  const side = placed && 'side' in placed && placed.side ? placed.side : (input.side ?? 'front')
  clamped.position[2] = node.parentId === host.id ? originalOffset : 0
  const rotation: [number, number, number] = [0, side === 'front' ? 0 : Math.PI, 0]
  const casing =
    'casingFaceA' in node || 'casingFaceB' in node
      ? movedOpeningCasingFaces(
          node as Parameters<typeof movedOpeningCasingFaces>[0],
          host.id,
          rotation,
          nodes,
        )
      : {}
  const next = {
    ...node,
    ...casing,
    ...('patch' in clamped ? clamped.patch : {}),
    parentId: host.id,
    position: clamped.position,
    rotation: [0, side === 'front' ? 0 : Math.PI, 0],
    side,
    ...openingHostFields(host, input.feature),
  } as AnyNode
  const valid = input.alt || clamped.valid
  return { node: next, valid, ...(valid ? {} : { reason: placementMessages.fit() }) }
}

export function placementUsesRigidPreview(
  node: AnyNode,
  initial: AnyNode,
  definition: PlacementDefinition,
): boolean {
  return (
    !initial.metadata?.isNew &&
    definition.family === 'place-on-surface' &&
    'position' in node &&
    node.parentId === initial.parentId &&
    !!('surfaceBinding' in node && node.surfaceBinding) ===
      !!('surfaceBinding' in initial && initial.surfaceBinding) &&
    (typeof ('rotation' in initial ? initial.rotation : undefined) !== 'number' ||
      definition.options.pose === 'vertical')
  )
}

/** A plan's drafts and overrides join the family's own preview of the placed node. */
type PlanPreview = ReturnType<typeof placementEditPreview>
function planPreview(drafts: PlanPreview | undefined, own: GesturePreview): GesturePreview {
  if (!drafts) return own
  return {
    ...own,
    draftNodes: drafts.draftNodes,
    overrides: { ...drafts.overrides, ...own.overrides },
  }
}

/** The new nodes of a plan that hang from the placed one. */
const ownParts = (plan: PlacementEditPlan): AnyNode[] =>
  (plan.creates ?? [])
    .filter(({ parentId }) => parentId === plan.node.id)
    .map(({ node, parentId }) => ({ ...node, parentId }) as AnyNode)

/** A plan with what the landing asked for: on its own new nodes, else on the ones that stand. */
function withChanges(
  plan: PlacementEditPlan,
  changes: PlacementProposal['changes'],
): PlacementEditPlan {
  if (!changes?.length) return plan
  const asked = new Map(changes.map(({ id, data }) => [id, data]))
  const creates = plan.creates?.map((entry) => {
    const data = asked.get(entry.node.id)
    asked.delete(entry.node.id)
    return data ? { ...entry, node: { ...entry.node, ...data } as AnyNode } : entry
  })
  return {
    ...plan,
    creates,
    changes: [...(plan.changes ?? []), ...[...asked].map(([id, data]) => ({ id, data }))],
  }
}

/** What is put down as new, with the storey it goes to: from the tool or a copy in hand alike. */
function newPlan(
  node: AnyNode,
  { create, arrive }: Pick<PlacementDefinition, 'create' | 'arrive'>,
  copy: boolean,
  levelId: string | null,
): PlacementEditPlan | null {
  const nodes = useScene.getState().nodes
  // A copy brings its own parts.
  const plan = copy ? null : (create?.(node, nodes) as PlacementEditPlan | undefined)
  if (!arrive) return plan ?? null
  const made = plan ?? { node }
  const arrival = arrive(made.node, { nodes, levelId })
  return {
    ...made,
    ...arrival,
    creates: [...(made.creates ?? []), ...(arrival.creates ?? [])],
    changes: [...(made.changes ?? []), ...(arrival.changes ?? [])],
  }
}

/** The fields a kind's own landing gave a moved node besides its pose, for its preview. */
function landedFields(
  next: AnyNode,
  initial: AnyNode,
  definition: PlacementDefinition,
): Partial<AnyNode> {
  if (definition.family !== 'place-on-surface' || !definition.placeOnHost) return {}
  const before = initial as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(next).filter(
      ([key, value]) =>
        !['position', 'rotation', 'parentId', 'supportSlabId'].includes(key) &&
        JSON.stringify(value) !== JSON.stringify(before[key]),
    ),
  )
}

/** Links to a place a move can leave. */
const MOVE_REMOVES: ReadonlySet<string> = new Set([
  'surfaceBinding',
  'hostedBy',
  'partOf',
  'base',
  'top',
  'planBinding',
  'wallId',
  'roofSegmentId',
  'roofFace',
  'dormerId',
  'dormerFace',
])

/**
 * One controller per family; both canvas adapters supply the same host-local input.
 *
 * A move follows the stored node while it is in hand: each proposal starts from it as it stands
 * now, a release writes only what the move changed, and one deleted meanwhile stays deleted.
 */
export function createPlacementFamilyGesture(args: {
  node: AnyNode
  definition: PlacementDefinition
  moving?: boolean
  flipped?: boolean
  onPreview?: (proposal: PlacementProposal | null, drafts?: PlanPreview) => void
}) {
  let proposal: PlacementProposal | null = null
  const stored = args.moving ? useScene.document.get(args.node.id) : undefined
  const chosen = stored ? changedFields(stored, args.node) : {}
  const current = (): AnyNode | undefined => {
    if (!stored) return args.node
    const node = useScene.document.get(args.node.id)
    return node && ({ ...node, ...chosen } as AnyNode)
  }
  // What the last proposal was made from.
  let origin = args.node
  let seen: Readonly<Record<string, AnyNode>> | null = null
  let lastInput: PlacementInput | null = null
  const copy = !!args.moving && !!args.node.metadata?.isNew
  const plans = !args.moving || copy
  let committedId = args.node.id
  let selection: string[] | null = null
  let moveOverrides: GesturePreview['overrides']
  let boundState: boolean | undefined
  let plan: PlacementEditPlan | null = null
  let placed: AnyNode | null = null
  let placedPatch: Partial<AnyNode> = {}
  let lastAlt = false
  let connectivity: ReturnType<typeof analyzePortConnectivity> | null = null
  let connected: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  let changes: PlacementProposal['changes']
  // The parts the last plan gave the node: it lines up and lands by them, as it will stand.
  let parts: AnyNode[] = []
  const hostOverrides = new Map<string, { host: AnyNode; override: { children: string[] } }>()
  const propose =
    args.definition.family === 'place-on-surface' ? placeOnSurface : placeHostedOpening
  const edit: EditGesture<PlacementInput> = {
    begin() {},
    preview(input): GesturePreview {
      lastAlt = !!input.alt
      lastInput = input
      const nodes = useScene.getState().nodes
      const from = current()
      if (!from) {
        proposal = null
        args.onPreview?.(null)
        return {}
      }
      if (seen !== nodes) {
        seen = nodes
        origin = from
        connectivity = args.moving ? analyzePortConnectivity(from, nodes) : null
      }
      const proposeWith = (own: readonly AnyNode[]) => {
        let node = origin
        let scene: Readonly<Record<string, AnyNode>> = nodes
        if (own.length) {
          const overlay = editRecord(nodes)
          for (const part of own) overlay[part.id] = part
          node = { ...node, children: own.map(({ id }) => id) } as AnyNode
          scene = overlay
        }
        const next = propose(node, args.definition, { ...input, moving: args.moving }, scene)
        // Alt lets an opening overlap another, never run past its wall.
        return next.valid && !openingFitsWall(next.node, scene)
          ? { ...next, valid: false, reason: placementMessages.fit() }
          : next
      }
      proposal = proposeWith(parts)
      plan = null
      placedPatch = {}
      if (proposal.valid && plans) {
        plan = newPlan(proposal.node, args.definition, copy, input.parentId)
        const had = parts.length
        parts = plan ? ownParts(plan) : []
        // The first proposal had no parts to go by yet.
        if (!had && parts.length) {
          proposal = proposeWith(parts)
          if (proposal.valid) plan = newPlan(proposal.node, args.definition, copy, input.parentId)
        }
      }
      changes = proposal.changes
      placed = proposal.node
      if (plan) {
        if (!copy) plan = withChanges(plan, changes)
        proposal.node = plan.node
      }
      if (args.definition.family === 'place-on-surface' && args.definition.placedFields) {
        placedPatch = args.definition.placedFields(proposal.node, {
          nodes,
          supportElevation: null,
          host: input.host,
          side: input.side,
          moving: args.moving,
        })
        proposal.node = { ...proposal.node, ...placedPatch } as AnyNode
      }
      const reason =
        proposal.valid && (!input.alt || args.definition.create)
          ? args.definition.validate?.(proposal.node, nodes)
          : null
      if (reason) proposal = { ...proposal, valid: false, reason }
      const movable = nodeRegistry.forNode(proposal.node)?.capabilities?.movable
      if (
        !input.alt &&
        movable &&
        typeof movable === 'object' &&
        movable.isValidPosition &&
        'position' in proposal.node
      )
        proposal.valid &&= movable.isValidPosition({
          node: proposal.node,
          position: proposal.node.position,
          rotation:
            'rotation' in proposal.node
              ? Array.isArray(proposal.node.rotation)
                ? proposal.node.rotation[1]
                : proposal.node.rotation
              : 0,
          levelId: input.parentId,
          nodes,
        })
      if (
        !input.alt &&
        args.definition.family === 'place-on-surface' &&
        placementSurface(proposal.node.parentId ? nodes[proposal.node.parentId] : undefined) ===
          'floor' &&
        surfacePlacementBlocked(proposal.node, nodes)
      )
        proposal = {
          ...proposal,
          valid: false,
          reason: i18n._({
            id: 'editor.placement.blocked',
            message: 'This position overlaps another object. Hold Alt to place freely.',
          }),
        }
      if (connectivity) {
        const updates = resolveConnectivityUpdates(connectivity, proposal.node)
        if (!updates) proposal.valid = false
        connected = updates ?? []
      }
      if (args.moving && changes) connected = [...connected, ...(changes as typeof connected)]
      if (!proposal.valid && !proposal.reason)
        proposal = { ...proposal, reason: placementMessages.generic() }
      publishIntentPlanSnap(proposal.bindingSnap ?? null)
      const drafts =
        plan && proposal.valid ? placementEditPreview({ ...plan, node: proposal.node }) : undefined
      args.onPreview?.(proposal, drafts)
      if (
        args.moving &&
        proposal.valid &&
        placementUsesRigidPreview(proposal.node, origin, args.definition)
      ) {
        const next = proposal.node as AnyNode & {
          position: [number, number, number]
          rotation: [number, number, number]
        }
        const rigid = nodePatchesPreview([
          {
            id: next.id,
            data: {
              position:
                args.definition.family === 'place-on-surface' &&
                args.definition.options.parent === 'site'
                  ? groundRelativePlacementPosition(next, origin, nodes)
                  : next.position,
              ...('rotation' in next ? { rotation: next.rotation } : {}),
              ...landedFields(next, origin, args.definition),
            } as Partial<AnyNode>,
          },
          ...connected,
        ])
        const bound = 'surfaceBinding' in next && !!next.surfaceBinding
        if (boundState !== bound) {
          boundState = bound
          const originalBound = 'surfaceBinding' in origin && !!origin.surfaceBinding
          moveOverrides =
            !origin.visible || bound !== originalBound
              ? {
                  [next.id]: {
                    visible: true,
                    ...(bound !== originalBound
                      ? {
                          surfaceBinding:
                            bound && 'surfaceBinding' in next ? next.surfaceBinding : undefined,
                        }
                      : {}),
                  },
                }
              : undefined
        }
        return { ...rigid, overrides: { ...rigid.overrides, ...moveOverrides } }
      }
      const openingOverrides: Record<string, Record<string, unknown>> = {}
      if (args.definition.family === 'hosted-opening') {
        for (const hostId of new Set([
          args.moving ? origin.parentId : null,
          proposal.valid ? proposal.node.parentId : null,
        ])) {
          const host = hostId ? nodes[hostId] : undefined
          if (!host || !('children' in host)) continue
          const children = [
            ...host.children.filter((id) => id !== origin.id),
            ...(proposal.valid && proposal.node.parentId === host.id ? [proposal.node.id] : []),
          ]
          // The same host override while its children stay put: a slide along one wall
          // changes only the opening, so the wall's renderer and its other openings rest.
          const held = hostOverrides.get(host.id)
          openingOverrides[host.id] =
            held &&
            held.host === host &&
            held.override.children.length === children.length &&
            held.override.children.every((id, index) => id === children[index])
              ? held.override
              : { children }
          hostOverrides.set(host.id, {
            host,
            override: openingOverrides[host.id] as { children: string[] },
          })
          useScene.getState().markDirty(host.id)
        }
        openingOverrides[proposal.node.id] = { ...proposal.node }
      }
      // Cross-host openings render in their proposed host frame until the atomic commit.
      return args.moving
        ? planPreview(drafts, {
            ...nodePatchesPreview(connected),
            overrides: {
              ...nodePatchesPreview(connected).overrides,
              ...openingOverrides,
              [origin.id]: { ...openingOverrides[origin.id], visible: false },
            },
            draftNodes: [proposal.node],
          })
        : planPreview(drafts, {
            draftNodes: [proposal.node],
            overrides: openingOverrides,
          })
    },
    commit(tx) {
      if (
        !proposal?.valid ||
        ((!lastAlt || args.definition.create) &&
          args.definition.validate?.(proposal.node, useScene.getState().nodes))
      )
        return
      const metadata = stripPlacementMetadataFlags(
        tx.get(proposal.node.id)?.metadata ?? proposal.node.metadata,
      )
      let next = { ...proposal.node, metadata } as AnyNode
      // Release rechecks the plan against the current revision; nothing is written afterwards.
      plan =
        plans && placed && lastInput
          ? newPlan({ ...placed, metadata } as AnyNode, args.definition, copy, lastInput.parentId)
          : null
      if (plan) {
        if (!copy) plan = withChanges(plan, changes)
        next = { ...plan.node, ...placedPatch } as AnyNode
        if (args.definition.validate?.(next, useScene.getState().nodes)) return
      }
      const asked = new Set([...Object.keys(chosen), ...Object.keys(changedFields(origin, next))])
      const edits = () =>
        Object.entries(changedFields(tx.get(next.id)!, next)).filter(
          ([key]) => asked.has(key) && !['id', 'object', 'type', 'parentId'].includes(key),
        )
      // Put back where it was, it has left nothing: its links to that place stay.
      if (
        args.moving &&
        !copy &&
        tx.get(next.id) &&
        origin.parentId === next.parentId &&
        edits().every(([, value]) => value === undefined)
      )
        return
      for (const update of connected) tx.updateNode(update.id, update.data)
      // Bindings now own the surface frame; retire legacy named-surface attachments atomically.
      for (const update of surfaceAttachmentUpdates(next.id, next.parentId, null))
        tx.updateNode(update.id, update.data)
      if (args.moving) {
        if (!tx.get(next.id)) {
          if (!stored) tx.createNode(next)
          return
        }
        if (copy) {
          if (plan) {
            const { creates, changes } = plan
            const { create, update } = placementEditChanges({ creates, changes })
            if (create.length || update.length) tx.applyNodeChanges({ create, update })
          }
          const placed = commitFreshPlacementSubtree(
            next.id,
            { ...next, visible: true },
            undefined,
            tx,
          )
          if (placed) committedId = placed
          return
        }
        if (origin.parentId !== next.parentId)
          tx.reparentNode(next.id, next.parentId as AnyNodeId | null)
        const changed = edits()
        const removals = changed
          .filter(([key, value]) => value === undefined && MOVE_REMOVES.has(key))
          .map(([key]) => key)
        const data = Object.fromEntries(changed.filter(([key]) => !removals.includes(key)))
        tx.updateNode(next.id, data as Partial<AnyNode>, removals)
      } else {
        const planned = placementEditChanges(plan ? { ...plan, node: next } : { node: next })
        const linked = supportsPortLinks(next)
          ? withPortPlacementLinks(useScene.getState().nodes, planned)
          : planned
        tx.applyNodeChanges({
          create: linked.create,
          update: linked.update,
          delete: planned.delete.filter((id) => tx.get(id)),
        })
        selection = placementEditSelection(plan ? { ...plan, node: next } : { node: next })
      }
    },
    cancel() {
      proposal = null
      plan = null
      publishIntentPlanSnap(null)
      args.onPreview?.(null)
    },
  }
  return {
    edit,
    start: () => {
      const running = runGesture(edit, {
        kind: args.moving ? 'family-move' : 'family-place',
        gesture: args.node.id,
        keepSelection: true,
        stale: stored ? () => !useScene.document.get(args.node.id) : undefined,
      })
      return {
        ...running,
        get active() {
          return running.active
        },
        /** Stays live when the scene changed since the last preview and now refuses it. */
        commit() {
          if (lastInput && seen !== useScene.getState().nodes && proposal?.valid) {
            const host = lastInput.host && useScene.document.get(lastInput.host.id)
            const parent = proposal.node.parentId
            const lost =
              (lastInput.host && !host) || (parent && !useScene.document.get(parent as AnyNodeId))
            if (lost) {
              proposal = { ...proposal, valid: false, reason: placementMessages.generic() }
              args.onPreview?.(proposal)
            } else running.preview({ ...lastInput, host })
            if (proposal && !proposal.valid) return
          }
          const scope = useInteractionScope.getState()
          try {
            running.commit()
          } catch (error) {
            useInteractionScope.setState(scope)
            committedId = args.node.id
            throw error
          }
          if (committedId !== args.node.id)
            useInteractionScope.getState().finishSubtree(args.node.id)
        },
      }
    },
    proposal: () => proposal,
    committedId: () => committedId,
    /** What the last commit selects: its plan's selection, else the committed node. */
    selection: () => selection ?? [committedId],
  }
}
