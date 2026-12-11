import {
  type AlignmentAnchor,
  type AlignmentGuide,
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  defaultI18n,
  type EditGesture,
  editRecord,
  evaluateSurface,
  type GesturePreview,
  isElementNode,
  movedOpeningCasingFaces,
  nodeAlignmentAnchors,
  nodeRegistry,
  openingHostFeatures,
  openingHostFields,
  type PlacementDefinition,
  type PlanBindingSnapResult,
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
  useScene,
  withPortPlacementLinks,
  worldPoses,
} from '@pascal-app/core'
import { composeFrames, frame, transformPoint } from '@pascal-app/core/procedural-items'
import { steppedRotation } from '../components/tools/item/placement-math'
import useInteractionScope from '../store/use-interaction-scope'
import { familyGroundPoint } from './family-surface-point'
import { commitFreshPlacementSubtree } from './fresh-planar-placement'
import {
  buildIntentPlanCommitPatch,
  publishIntentPlanSnap,
  resolveIntentPlanMoveSnap,
} from './intent-plan-move'
import { nodePatchesPreview } from './node-patch-preview'
import { snapSurfacePlacement, surfacePlacementBlocked } from './placement-family-snaps'
import { stripPlacementMetadataFlags } from './placement-metadata'
import { groundRelativePlacementPosition } from './placement-presentation'
import { runGesture } from './run-gesture'
import { surfaceAttachmentUpdates } from './surface-attachment'

export type PlacementInput = {
  /** The hit is expressed in the host's geometry frame, or the chosen parent's frame on empty ground. */
  point: [number, number, number]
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
}
export type PlacementProposal = {
  /** Parent-local landing point when the rendered support differs from the node origin. */
  placementPoint?: [number, number, number]
  node: AnyNode
  valid: boolean
  reason?: string
  guides?: AlignmentGuide[]
  bindingSnap?: PlanBindingSnapResult | null
}
const quantize = (value: number, step: number) =>
  step > 0 ? Math.round(value / step) * step : value

// Named `i18n` so the catalog extractor sees these refusal messages.
const i18n = defaultI18n
const placementMessages = {
  wall: () =>
    i18n._({ id: 'editor.placement.needsWall', message: 'Point at a wall to place this.' }),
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
    const placement = nodeRegistry.get(node.type)?.placement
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
  const floorPlaced = nodeRegistry.get(node.type)?.capabilities.floorPlaced
  return (
    Boolean(floorPlaced && (!floorPlaced.applies || floorPlaced.applies(node))) &&
    definition.surface !== undefined &&
    definition.surface(node) === undefined &&
    definition.options.surfaces.includes('floor')
  )
}

export function placeOnSurface(
  node: AnyNode,
  definition: PlacementDefinition,
  input: PlacementInput,
  nodes: Readonly<Record<string, AnyNode>>,
): PlacementProposal {
  if (definition.family !== 'place-on-surface') throw new Error('Wrong placement family')
  if (input.unsupported) return refusedAtCursor(node, input, nodes, placementMessages.surface())
  const standsOnFloor = isFloorStandingSurfacePlacement(node, definition, nodes)
  const requiredSurface = definition.surface?.(node)
  if (
    requiredSurface &&
    requiredSurface !== placementSurface(input.host, input.feature, (id) => nodes[id])
  )
    return refusedAtCursor(
      node,
      input,
      nodes,
      requiredSurface === 'wall' || requiredSurface === 'ceiling' || requiredSurface === 'roof'
        ? placementMessages[requiredSurface]()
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
    const point = relativeSurfaceFrame(frame(world), parent ?? frame([0, 0, 0])).position
    input = { ...input, host: undefined, feature: undefined, point: [point[0], 0, point[2]] }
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
    }
  }
  if (
    input.host &&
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
  let lineCoordinates: { u: number; v: number } | undefined
  if (
    input.host &&
    placementSurface(input.host) === 'roof' &&
    definition.options.snapTo?.some((s) => s === 'ridge' || s === 'eave')
  ) {
    const lines = roofSurfaceLines(input.host).filter((line) =>
      definition.options.snapTo?.some((s) => line.feature.startsWith(`${s}:`)),
    )
    let distance = Infinity
    for (const line of lines) {
      const at = roofLineCoordinates(line, input.point)
      const u = Math.max(0, Math.min(at.length, quantize(at.u, step)))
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
      next.hostedBy = { hostId: input.host.id, surfaceId: feature, cutMode: 'none' }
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
      .get(node.type)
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
      const yaw = Math.atan2(normal[0], normal[2]) + turn * (Math.PI / 4)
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
      const along = (axis: readonly number[]) =>
        quantize(
          axis.reduce((sum, v, i) => sum + v * delta[i]!, 0),
          step,
        )
      const a = along(origin.axes[0]),
        b = along(origin.axes[2])
      const point = origin.position.map(
        (v, i) => v + a * origin.axes[0][i]! + b * origin.axes[2][i]!,
      ) as [number, number, number]
      coordinates = surfaceCoordinates(input.host, feature, point)
    }
    const roof = placementSurface(input.host) === 'roof'
    next.surfaceBinding = {
      target: input.host.id,
      feature,
      u: roof ? coordinates.u : quantize(coordinates.u, step),
      v: roof ? coordinates.v : quantize(coordinates.v, step),
      offset: previousBinding?.offset ?? definition.offset?.(node, !!input.moving) ?? 0,
      pose: definition.options.pose,
    }
    if (!input.alt && input.view === '2d' && placementSurface(input.host) === 'wall') {
      const boundary = surfaceBoundary(input.host, feature, (id) => nodes[id]).map((point) =>
        surfaceCoordinates(input.host!, feature!, point, (id) => nodes[id]),
      )
      if (boundary.length) {
        const bounds = nodeRegistry
          .get(next.type)
          ?.capabilities.floorPlaced?.footprint?.(next, { nodes })
        const width = bounds?.dimensions[0] ?? 0
        const height = bounds?.dimensions[1] ?? 0
        const minU = Math.min(...boundary.map((p) => p.u)) + width / 2
        const maxU = Math.max(...boundary.map((p) => p.u)) - width / 2
        const minV = Math.min(...boundary.map((p) => p.v))
        const maxV = Math.max(...boundary.map((p) => p.v)) - height
        if (minU > maxU || minV > maxV)
          return { node: next, valid: false, reason: placementMessages.fit() }
        next.surfaceBinding.u = Math.max(minU, Math.min(maxU, next.surfaceBinding.u))
        next.surfaceBinding.v = Math.max(minV, Math.min(maxV, next.surfaceBinding.v))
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
    if (parentId !== (input.host?.id ?? input.parentId)) {
      const poses = worldPoses(nodes, { explicitParents: true })
      const fromId = input.host?.id ?? input.parentId
      const from = fromId ? poses.pose(fromId) : null
      const to = parentId ? poses.pose(parentId) : null
      point = relativeSurfaceFrame(
        frame(from ? transformPoint(from, point) : point),
        to ?? frame([0, 0, 0]),
      ).position
    }
    next.position = [
      quantize(point[0], step),
      point[1] + (previousBinding?.offset ?? definition.offset?.(node, !!input.moving) ?? 0),
      quantize(point[2], step),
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
        .get(next.type)
        ?.capabilities.floorPlaced?.footprint?.(next, { nodes })
      const size = footprint?.dimensions ?? ([0, 0, 0] as const)
      const rotation =
        'rotation' in next
          ? Array.isArray(next.rotation)
            ? next.rotation
            : ([0, next.rotation, 0] as [number, number, number])
          : ([0, 0, 0] as [number, number, number])
      const bounds = nodeRegistry.get(next.type)?.capabilities.dragBounds?.(next, nodes)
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
      threshold: 0.08,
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
      threshold: 0.08,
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
        quantize(input.point[0], input.alt ? 0 : input.gridStep),
        input.point[1],
        input.point[2],
      ],
      side: input.side,
      nodes,
      free: !!input.alt,
    })
    if (result) return result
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
  if (!definition.options.hosts.includes('wall') || !host || !openingHostFeatures(host).length)
    return refusedAtCursor(
      // Host-chart openings need a transient pose for their hostless fallback geometry.
      'position' in node
        ? node
        : ({ ...node, position: [0, 0, 0] } as AnyNode & { position: [number, number, number] }),
      input,
      nodes,
      definition.options.hosts.includes('wall')
        ? placementMessages.wall()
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
    ),
    definition.options.vertical === 'bottom'
      ? original.height / 2
      : input.view === '2d'
        ? original.position[1]
        : quantize(input.point[1] - original.height / 2, step) + original.height / 2,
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
  const clamped =
    !input.alt && definition.clamp
      ? definition.clamp(node, host, point, nodes, input.feature)
      : { position: point, valid: true }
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

/** One controller per family; both canvas adapters supply the same host-local input. */
export function createPlacementFamilyGesture(args: {
  node: AnyNode
  definition: PlacementDefinition
  moving?: boolean
  flipped?: boolean
  onPreview?: (proposal: PlacementProposal | null) => void
}) {
  let proposal: PlacementProposal | null = null
  let committedId = args.node.id
  let moveOverrides: GesturePreview['overrides']
  let boundState: boolean | undefined
  let removals: readonly string[] = []
  let lastAlt = false
  const connectivity = args.moving
    ? analyzePortConnectivity(args.node, useScene.getState().nodes)
    : null
  let connected: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  const hostOverrides = new Map<string, { host: AnyNode; override: { children: string[] } }>()
  const propose =
    args.definition.family === 'place-on-surface' ? placeOnSurface : placeHostedOpening
  const edit: EditGesture<PlacementInput> = {
    begin() {},
    preview(input): GesturePreview {
      lastAlt = !!input.alt
      proposal = propose(
        args.node,
        args.definition,
        { ...input, moving: args.moving },
        useScene.getState().nodes,
      )
      const nodes = useScene.getState().nodes
      if (proposal.valid && !args.moving && args.definition.create) {
        const prepared = args.definition.create(proposal.node, nodes)
        proposal.node = { ...proposal.node, ...prepared.node } as AnyNode
        removals = prepared.remove ?? []
      }
      if (args.definition.family === 'place-on-surface' && args.definition.placedFields)
        proposal.node = {
          ...proposal.node,
          ...args.definition.placedFields(proposal.node, {
            nodes,
            supportElevation: null,
            host: input.host,
            side: input.side,
            moving: args.moving,
          }),
        } as AnyNode
      const reason =
        proposal.valid && (!input.alt || args.definition.create)
          ? args.definition.validate?.(proposal.node, nodes)
          : null
      if (reason) proposal = { ...proposal, valid: false, reason }
      const movable = nodeRegistry.get(proposal.node.type)?.capabilities?.movable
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
      if (!proposal.valid && !proposal.reason)
        proposal = { ...proposal, reason: placementMessages.generic() }
      publishIntentPlanSnap(proposal.bindingSnap ?? null)
      args.onPreview?.(proposal)
      if (
        args.moving &&
        proposal.valid &&
        placementUsesRigidPreview(proposal.node, args.node, args.definition)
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
                  ? groundRelativePlacementPosition(next, args.node, nodes)
                  : next.position,
              ...('rotation' in next ? { rotation: next.rotation } : {}),
            },
          },
          ...connected,
        ])
        const bound = 'surfaceBinding' in next && !!next.surfaceBinding
        if (boundState !== bound) {
          boundState = bound
          const originalBound = 'surfaceBinding' in args.node && !!args.node.surfaceBinding
          moveOverrides =
            !args.node.visible || bound !== originalBound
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
          args.moving ? args.node.parentId : null,
          proposal.valid ? proposal.node.parentId : null,
        ])) {
          const host = hostId ? nodes[hostId] : undefined
          if (!host || !('children' in host)) continue
          const children = [
            ...host.children.filter((id) => id !== args.node.id),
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
        ? {
            ...nodePatchesPreview(connected),
            overrides: {
              ...nodePatchesPreview(connected).overrides,
              ...openingOverrides,
              [args.node.id]: { ...openingOverrides[args.node.id], visible: false },
            },
            draftNodes: [proposal.node],
          }
        : { draftNodes: [proposal.node], overrides: openingOverrides }
    },
    commit(tx) {
      if (
        !proposal?.valid ||
        ((!lastAlt || args.definition.create) &&
          args.definition.validate?.(proposal.node, useScene.getState().nodes))
      )
        return
      let next = {
        ...proposal.node,
        metadata: stripPlacementMetadataFlags(
          tx.get(proposal.node.id)?.metadata ?? proposal.node.metadata,
        ),
      } as AnyNode
      if (!args.moving && args.definition.create) {
        const prepared = args.definition.create(next, useScene.getState().nodes)
        next = prepared.node
        removals = prepared.remove ?? []
      }
      for (const update of connected) tx.updateNode(update.id, update.data)
      // Bindings now own the surface frame; retire legacy named-surface attachments atomically.
      for (const update of surfaceAttachmentUpdates(next.id, next.parentId, null))
        tx.updateNode(update.id, update.data)
      if (args.moving) {
        if (!tx.get(next.id)) {
          tx.createNode(next)
          return
        }
        if (args.node.metadata?.isNew) {
          const placed = commitFreshPlacementSubtree(
            next.id,
            { ...next, visible: true },
            undefined,
            tx,
          )
          if (placed) committedId = placed
          return
        }
        const current = tx.get(next.id)
        if (!current) return
        if (current.parentId !== next.parentId)
          tx.reparentNode(next.id, next.parentId as AnyNodeId | null)
        const data = Object.fromEntries(
          Object.entries(next).filter(
            ([key, value]) =>
              !['id', 'object', 'type', 'parentId'].includes(key) &&
              JSON.stringify(value) !== JSON.stringify((current as Record<string, unknown>)[key]),
          ),
        )
        const removals = [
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
        ].filter((key) => (next as Record<string, unknown>)[key] === undefined)
        tx.updateNode(next.id, data as Partial<AnyNode>, removals)
      } else {
        for (const id of removals) if (tx.get(id as AnyNodeId)) tx.deleteNode(id as AnyNodeId)
        const planned = {
          create: [{ node: next, parentId: next.parentId as AnyNodeId }],
          update: [] as { id: AnyNodeId; data: Partial<AnyNode> }[],
        }
        const changes = supportsPortLinks(next)
          ? withPortPlacementLinks(useScene.getState().nodes, planned)
          : planned
        for (const op of changes.create) tx.createNode(op.node)
        for (const op of changes.update) tx.updateNode(op.id, op.data)
      }
    },
    cancel() {
      proposal = null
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
      })
      return {
        ...running,
        get active() {
          return running.active
        },
        commit() {
          const scope = useInteractionScope.getState()
          try {
            running.commit()
            // Site geometry samples ground at its authored anchor. Rigid previews only move
            // its frame; rebuild once after committing the new anchor.
            if (
              args.moving &&
              args.definition.family === 'place-on-surface' &&
              args.definition.options.parent === 'site'
            )
              useScene.getState().markDirty(committedId)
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
  }
}
