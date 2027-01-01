import {
  type AlignmentAnchor,
  type AlignmentGuide,
  type AnyNode,
  cutsHost,
  defaultI18n,
  elementBaseKind,
  type FitContext,
  type Fitted,
  findLevelAncestorId,
  GROUND,
  isElementNode,
  nodeRegistry,
  openingHostFields,
  type PlacedDefinition,
  type PlanBindingSnapResult,
  relativeSurfaceFrame,
  resolveNodeSurfacePose,
  resolveSupportSlabPatch,
  type Surface,
  type SurfaceBinding,
  type SurfaceNeed,
  type SurfaceOffer,
  standsInHost,
  standsOnGround,
  surfaceLinks,
  surfaceMeets,
  surfaceNear,
  surfaceOf,
  surfacesOf,
  surfaceYaw,
  TUNING,
  type WindowNode,
} from '@pascal-app/core'
import { composeFrames } from '@pascal-app/core/procedural-items'
import { isSnappingOff } from '../store/use-editor'
import { type LegPicture, legExtension } from './drawing-outline-extension'
import { translateDrawing } from './drawing-translation'
import { familyGroundPoint } from './family-surface-point'
import { changedFields } from './gesture-changes'
import { buildIntentPlanCommitPatch, resolveIntentPlanMoveSnap } from './intent-plan-move'
import { nodeWith } from './node-with'
import {
  heldBy,
  heldSurface,
  isBackdrop,
  isGround,
  nearestCurve,
  needsOf,
  offerOf,
  putsBack,
  sameClass,
} from './placement-pick'
import {
  footprintSize,
  heldOnFace,
  insideOutline,
  largerThanTop,
  topRefuses,
} from './placement-room'
import {
  between,
  floorIn,
  type Nodes,
  type PlacePointer,
  type Point,
  poseOf,
  toWorld,
} from './placement-scene'
import {
  alignEdges,
  alignOnStorey,
  alignOnSurface,
  onGrid,
  onward,
  quantize,
  snapToAxis,
  snapToPort,
} from './placement-snap'
import { keptYaw, type Turns, turnedBy, turnedYaw, withYaw } from './placement-turn'

export type PlacementInput = Turns & {
  /** The hit is expressed in the host's geometry frame, or the chosen parent's frame on empty ground. */
  point: [number, number, number]
  /** Where what is moved by a grip stood when it was taken, in the same frame. */
  from?: [number, number, number]
  parentId: string | null
  /** The storey worked on when it was picked up; without one, its host's own. */
  pickedOn?: string | null
  /** The pointer itself, in the parent's frame: what it is on, at any height. */
  pointer?: PlacePointer
  /** The node it points at. */
  over?: string
  host?: AnyNode
  feature?: string
  alt?: boolean
  gridStep: number
  /** The height it goes back to where nothing takes it. */
  height?: number
  view: '2d' | '3d'
  contact?: Point
  side?: 'front' | 'back'
  /** It stands somewhere already, and in plan stays on that class of surface. */
  moving?: boolean
  /** It faces a way of its own, as what was put down before does: a copy, too. */
  faces?: boolean
  flipped?: boolean
  alignment?: { candidates: readonly AlignmentAnchor[]; magnetic: boolean }
  /** The pointed face of `host` offers no surface (a wall-mounted item's front or side). */
  unsupported?: boolean
  /** The pointer is on a wall that opens nowhere: no straight face for an opening. */
  unopenable?: boolean
  /** The pointer is where it took the node, which has not moved. */
  still?: boolean
  /** What is under the host, for what has no room on it. */
  under?: Omit<PlacementInput, 'parentId' | 'gridStep' | 'view'>
}

export type PlacementProposal = LegPicture & {
  /** Parent-local landing point when the rendered support differs from the node origin. */
  placementPoint?: [number, number, number]
  node: AnyNode
  valid: boolean
  /** It could be there, but for something else that is. */
  taken?: boolean
  reason?: string
  guides?: AlignmentGuide[]
  bindingSnap?: PlanBindingSnapResult | null
  /** What its kind changed to fit it there. */
  fitted?: Partial<AnyNode>
  /** What the kind's own landing asks of other nodes. */
  changes?: readonly { id: string; data: Partial<AnyNode> }[]
}
// Named `i18n` so the catalog extractor sees these refusal messages.
const i18n = defaultI18n
export const placementMessages = {
  wall: () =>
    i18n._({ id: 'editor.placement.needsWall', message: 'Point at a wall to place this.' }),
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
  outside: () =>
    i18n._({
      id: 'editor.placement.outsideSurface',
      message: 'Place the object inside the supporting surface.',
    }),
  fit: () =>
    i18n._({ id: 'editor.placement.doesNotFit', message: 'There isn’t room for this here.' }),
  blocked: () =>
    i18n._({
      id: 'editor.placement.blocked',
      message: 'This position overlaps another object. Hold Alt to place freely.',
    }),
  generic: () => i18n._({ id: 'editor.placement.invalid', message: 'This can’t be placed here.' }),
}

/** What to point at instead, by what the kind asks for. */
function needsMessage(needs: readonly SurfaceNeed[], input: PlacementInput): string {
  const [facing, ...others] = new Set(needs.map((need) => need.facing))
  if (others.length) return placementMessages.surface()
  if (facing === 'side')
    return input.unopenable ? placementMessages.curvedWall() : placementMessages.wall()
  if (facing === 'down') return placementMessages.ceiling()
  return facing === 'slope' ? placementMessages.roof() : placementMessages.surface()
}

/** Moves an outline so that the middle of its corners is at a point of the plan. */
function centredOn(
  node: AnyNode,
  outline: readonly (readonly [number, number])[],
  [x, , z]: readonly number[],
): Partial<AnyNode> {
  const middle = [0, 1].map(
    (axis) => outline.reduce((sum, point) => sum + point[axis]!, 0) / outline.length,
  )
  return translateDrawing(node, x! - middle[0]!, z! - middle[1]!)
}

/** A refused placement still follows the cursor, parented as on empty ground, with its reason. */
function refusedAtCursor(
  node: AnyNode,
  input: PlacementInput,
  nodes: Nodes,
  reason: string,
  elevation = 0,
): PlacementProposal {
  if (!('position' in node) || !Array.isArray(node.position)) {
    if (!input.host) return { node, valid: false, reason }
    const { polygon } = node as { polygon?: [number, number][] }
    if (!polygon) return { node, valid: false, reason }
    // An outline needs a cursor-local shape for the transient refused pose.
    node = nodeWith(node, centredOn(node, polygon, [0, 0, 0]))
  }
  const position = between(input.point, input.host?.id ?? input.parentId, input.parentId, nodes)
  const next = nodeWith(node, {
    parentId: input.parentId,
    position: [position[0], position[1] + elevation, position[2]],
  }) as AnyNode & {
    surfaceBinding?: SurfaceBinding
  }
  delete next.surfaceBinding
  Object.assign(next, turnedBy(next, input))
  if (isElementNode(next)) delete next.hostedBy
  return { node: next, valid: false, reason, placementPoint: position }
}

/** What a placement lands on: a surface of a host, a line of one, or, with neither, the ground. */
type Landing = {
  input: PlacementInput
  host?: AnyNode
  surface?: Surface
  offer?: SurfaceOffer
  /** How far along it, for a line. */
  along?: number
  /** It stands on the ground with its back to the surface. */
  back: boolean
}

/** Expresses the pointed place in the parent's frame, off any host. */
function offHost(input: PlacementInput, nodes: Nodes): PlacementInput {
  if (!input.host) return input
  const { host } = input
  const inParent = (at: Point) => between(at, host.id, input.parentId, nodes)
  return {
    ...input,
    host: undefined,
    feature: undefined,
    point: inParent(input.point),
    from: input.from && inParent(input.from),
  }
}

/** What owns it by its kind; undefined: its host, or whoever owns the ground there. */
const scopeOf = (node: AnyNode, { parent }: PlacedDefinition) => {
  const scope = nodeRegistry.forNode(node)?.floorplanScope
  return scope && scope !== 'level' ? scope : parent
}

/** One that is there already can still be moved on it. */
const isSlid = (node: AnyNode, host: AnyNode, { moving }: PlacementInput, nodes: Nodes) =>
  !!moving && heldBy(nodes[node.id] ?? node, nodes) === host

/**
 * Whether the pointed place of a host is on the storey the node goes to: the host's own, one its
 * kind says it reaches, or one whose floor it rises past there. A roof is over all storeys.
 */
function isOnStorey(
  host: AnyNode,
  surface: Surface | null | undefined,
  { point, parentId, view }: PlacementInput,
  nodes: Nodes,
) {
  // The plan of a storey offers only what is drawn on it.
  if (view === '2d') return true
  const [on, own] = [host.id, parentId ?? ''].map((id) => findLevelAncestorId(id, nodes))
  if (!on || !own || on === own) return true
  for (let at: AnyNode | undefined = host; at && at.id !== on; at = nodes[at.parentId ?? ''])
    if (
      nodeRegistry.forNode(at)?.floorplanLinkedLevelIds?.(at, nodes).includes(own) ||
      surfacesOf(at, (id) => nodes[id]).some(({ facing }) => facing === 'slope')
    )
      return true
  const base = poseOf(own, nodes).position[1]
  const above = (at: Point) => toWorld(at, host.id, nodes)[1] > base
  return (
    poseOf(on, nodes).position[1] < base &&
    above(point) &&
    !!surface?.boundary().some(({ u, v }) => above(surface.frame(u, v).position))
  )
}

/** What the pointed place offers the node; a string says why it cannot go there. */
function landingOf(
  node: AnyNode,
  definition: PlacedDefinition,
  input: PlacementInput,
  nodes: Nodes,
): Landing | string {
  const get = (id: string) => nodes[id]
  if (input.unsupported) return placementMessages.surface()
  const needs = needsOf(node, definition, nodes)
  const pointed = input.host
  // What is drawn on the ground of a site follows that ground, whatever stands on it.
  if (pointed && scopeOf(node, definition) === 'site' && !('position' in node))
    return { input: offHost(input, nodes), back: false }
  const curve =
    pointed &&
    nearestCurve(
      [pointed],
      needs,
      toWorld(input.point, pointed.id, nodes),
      nodes,
      input.alt ? 0 : input.gridStep,
      undefined,
      input.from && toWorld(input.from, pointed.id, nodes),
    )
  if (curve) input = { ...input, host: curve.host, feature: curve.feature, point: curve.point }
  const { host } = input
  const surface =
    host &&
    (input.feature
      ? surfaceOf(host, input.feature, get)
      : surfaceNear(host, input.point, get, (near) => surfaceMeets(near, needs)))
  const there =
    !!host && (isSlid(node, host, input, nodes) || isOnStorey(host, surface, input, nodes))
  if (there && surface && putsBack(node, definition, nodes) && isBackdrop(host, surface))
    return { input, host, surface, offer: surface, back: true }
  const offer = host && offerOf(host, surface, node)
  if (
    there &&
    offer &&
    !surface?.endless &&
    surfaceMeets(offer, needs) &&
    surface?.over(input.point) !== false
  )
    return { input, host, surface, offer, along: curve?.u, back: false }
  // Not what it goes on: what stands on the ground stands under it, anything else is refused.
  if (!standsOnGround(needs)) return needsMessage(needs, input)
  if (!host) return { input, back: false }
  const under = offHost(input, nodes)
  return { input: { ...under, point: [under.point[0], 0, under.point[2]] }, back: false }
}

/** What owns the nodes of a scope from a storey up: the storey itself, its building or the site. */
export function ownerOf(
  from: string | null,
  scope: 'level' | 'building' | 'site',
  nodes: Nodes,
): string | null {
  let at = nodes[from ?? '']
  for (let guard = 0; at && guard < 16; guard++, at = nodes[at.parentId ?? ''])
    if (at.type === scope) return at.id
  return null
}

type Standing = AnyNode & { position: [number, number, number]; surfaceBinding?: SurfaceBinding }

/** Stands on the ground with its back to an upright face; false when there is no room for it. */
function standAgainst(
  next: Standing,
  host: AnyNode,
  surface: Surface,
  input: PlacementInput,
  nodes: Nodes,
): boolean {
  // Contact is only where it is put down: never a binding to the wall.
  for (const link of ['surfaceBinding', 'wallId', 'surfaceRotation'])
    if (link in next) delete (next as Record<string, unknown>)[link]
  const [width, , depth] = footprintSize(next, nodes)
  const from = input.from && surface.at(input.from).u
  const raw = { u: quantize(surface.at(input.point).u, input.alt ? 0 : input.gridStep, from), v: 0 }
  const held = !input.alt && input.view === '2d' ? heldOnFace(surface, [width, 0], raw) : raw
  const at = relativeSurfaceFrame(
    composeFrames(
      poseOf(host.id, nodes),
      surface.frame(held ? onward(raw.u, held.u, from) : raw.u, 0),
    ),
    poseOf(next.parentId, nodes),
  )
  const [x, , z] = at.axes[1]
  next.position = [at.position[0] + (x * depth) / 2, 0, at.position[2] + (z * depth) / 2]
  if ('rotation' in next) {
    const yaw = Math.atan2(x, z) + (input.turn ?? 0) * TUNING.turn.key
    Object.assign(next, { rotation: Array.isArray(next.rotation) ? [0, yaw, 0] : yaw })
  }
  if (held && isGround(next.parentId ? nodes[next.parentId] : undefined))
    Object.assign(next, resolveSupportSlabPatch(next, nodes))
  return !!held
}

/** The host's own names for one of its surfaces, as far as the kind stores them. */
function linksTo(node: AnyNode, host: AnyNode, surface: string): Partial<AnyNode> {
  const stored = nodeRegistry.forNode(node)?.schema.shape ?? {}
  return Object.fromEntries(
    Object.entries(surfaceLinks(host, surface)).filter(([field]) => field in stored),
  )
}

const poseOnSurface = (next: Standing, nodes: Nodes) =>
  resolveNodeSurfacePose(
    next,
    next.surfaceBinding!,
    next.parentId,
    nodes,
    'surfaceRotation' in next ? next.surfaceRotation : 0,
  )

/** Binds the node to a surface; false when there is no room for it. */
function bindTo(
  next: Standing,
  node: AnyNode,
  host: AnyNode,
  surface: Surface,
  { input, along }: Landing,
  pose: SurfaceBinding['pose'],
  nodes: Nodes,
): boolean {
  const turn = input.turn ?? 0
  const had = 'surfaceBinding' in node ? node.surfaceBinding : undefined
  const at = along === undefined ? surface.at(input.point) : { u: along, v: 0 }
  const from = input.from && surface.at(input.from)
  let { u, v } =
    along === undefined ? onGrid(surface, at, input.alt ? 0 : input.gridStep, from) : at
  // The nearest line of the grid may be past the edge of a roof.
  if (surface.facing === 'slope' && !surface.over(surface.frame(u, v).position)) ({ u, v } = at)
  Object.assign(next, linksTo(node, host, surface.id))
  const binding = { target: host.id, feature: surface.id, u, v, offset: had?.offset ?? 0, pose }
  next.surfaceBinding = binding
  if (!input.alt && input.view === '2d' && surface.facing === 'side') {
    // The plan moves nothing up or down: what already hangs there keeps its height.
    const [width, height] = footprintSize(next, nodes)
    const held = heldOnFace(surface, [width, from ? 0 : height], binding)
    if (!held) return false
    Object.assign(binding, from ? { u: onward(u, held.u, from.u) } : held)
  }
  const face = surface.frame(at.u, at.v)
  const upright = Math.abs(face.axes[1][1]) < 0.1
  // World yaw is not a turn about a vertical face's normal: that would roll the item.
  if (upright && pose === 'normal') Object.assign(next, { surfaceRotation: 0 })
  else if (input.faces && !had && 'rotation' in node) {
    const yaw = keptYaw(node, host.id, nodes)
    if (yaw !== null) Object.assign(next, { surfaceRotation: yaw - surfaceYaw(face) })
  }
  if (turn && !upright)
    Object.assign(next, {
      surfaceRotation: turnedYaw(('surfaceRotation' in next && next.surfaceRotation) || 0, turn),
    })
  Object.assign(next, poseOnSurface(next, nodes))
  if (pose === 'vertical' && 'rotation' in node) {
    if (Array.isArray(node.rotation)) {
      // What hangs is turned to its face, whichever way that looks.
      const kept = input.faces && !upright ? keptYaw(node, next.parentId, nodes) : null
      const yaw = kept ?? node.rotation[1]
      Object.assign(next, { rotation: [0, yaw, 0] })
      Object.assign(next, turnedBy(next, input))
    } else if (typeof node.rotation === 'number' && along === undefined && turn)
      Object.assign(next, { rotation: turnedYaw(node.rotation, turn) })
  }
  return true
}

/** Stands the node on the ground, or on a host that offers no surface to bind to. */
function stand(
  next: Standing,
  node: AnyNode,
  input: PlacementInput,
  parent: ReturnType<typeof scopeOf>,
  nodes: Nodes,
) {
  delete next.surfaceBinding
  const step = input.alt ? 0 : input.gridStep
  const inParent = (point: Point) =>
    between(point, input.host?.id ?? input.parentId, next.parentId, nodes)
  const [x, y, z] = inParent(input.point)
  const from = input.from && inParent(input.from)
  const raise = ('surfaceBinding' in node && node.surfaceBinding?.offset) || 0
  next.position = [quantize(x, step, from?.[0]), y + raise, quantize(z, step, from?.[2])]
  if (
    input.faces &&
    node.parentId !== next.parentId &&
    Array.isArray((next as { rotation?: unknown }).rotation)
  ) {
    const yaw = keptYaw(node, next.parentId, nodes)
    if (yaw !== null)
      Object.assign(
        next,
        withYaw(next, () => yaw),
      )
  }
  Object.assign(next, turnedBy(next, input))
  if (parent === 'site') next.position[1] = 0
  if (parent === 'level') Object.assign(next, resolveSupportSlabPatch(next, nodes))
}

function placeOn(
  node: AnyNode,
  definition: PlacedDefinition,
  input: PlacementInput,
  nodes: Nodes,
): PlacementProposal {
  const { pose = 'normal', snapTo } = definition
  const parent = scopeOf(node, definition)
  const landing = landingOf(node, definition, input, nodes)
  const needs = needsOf(node, definition, nodes)
  const cuts = cutsHost(needs)
  if (typeof landing === 'string')
    // What its host's line places has no position of its own until it is on one.
    return cuts
      ? refusedAtCursor(
          { position: [0, 0, 0], ...node } as AnyNode,
          input,
          nodes,
          landing,
          middleOf(node, needs, nodes),
        )
      : refusedAtCursor(node, input, nodes, landing)
  if (cuts) return cutInto(node, definition, needs, landing, nodes)
  input = landing.input
  const { host, surface, offer, back, along } = landing
  if (
    input.view === '2d' &&
    input.moving &&
    !sameClass(heldSurface(node, needs, nodes) ?? GROUND, (!back && offer) || GROUND)
  )
    return refusedAtCursor(node, input, nodes, placementMessages.otherSurface())
  const carried = host && 'children' in host && offer?.carries && !back
  const parentId = parent
    ? ownerOf(input.parentId, parent, nodes)
    : carried
      ? host.id
      : input.parentId
  if (parent && !parentId) return refusedAtCursor(node, input, nodes, placementMessages.surface())
  for (let at = host; at; at = at.parentId ? nodes[at.parentId] : undefined)
    if (at.id === node.id) return refusedAtCursor(node, input, nodes, placementMessages.surface())

  const next = { ...node, parentId } as Standing
  if (isElementNode(next)) {
    next.containedIn = (parent ? parentId : input.parentId) as typeof next.containedIn
    if (!parent && host && surface && !back)
      next.hostedBy = {
        hostId: host.id,
        surfaceId: surface.id,
        cutMode: elementBaseKind(next.type)?.traits.includes('aperture') ? 'through' : 'none',
      }
    else delete next.hostedBy
    delete next.partOf
  }

  let room = true
  if (!host || !surface) stand(next, node, input, parent, nodes)
  else if (back) room = standAgainst(next, host, surface, input, nodes)
  else room = bindTo(next, node, host, surface, landing, pose, nodes)
  if (!room) return { node: next, valid: false, reason: placementMessages.fit() }
  // What is drawn as an outline has no place of its own: its corners carry it.
  const outline = 'position' in node ? null : (node as { polygon?: [number, number][] }).polygon
  const placementPoint =
    parent === 'site' && !next.surfaceBinding
      ? familyGroundPoint(parentId ? nodes[parentId] : undefined, next.position, nodes)
      : undefined
  if (outline) Object.assign(next, centredOn(node, outline, next.position))
  if (outline) delete (next as Partial<Standing>).position
  if (isElementNode(next)) {
    delete next.planBinding
    // A move on its storey changes neither of its ends; what else carries it has its own height.
    if (parentId !== node.parentId) {
      delete next.base
      delete next.top
    }
  }

  let guides: AlignmentGuide[] = []
  let bindingSnap: PlanBindingSnapResult | null = null
  if (!input.alt && host && surface && next.surfaceBinding && along === undefined) {
    const aligned = alignOnSurface(next, host, surface, input.parentId, nodes)
    guides = aligned.guides
    if (input.alignment?.magnetic && aligned.at) {
      next.surfaceBinding = { ...next.surfaceBinding, ...aligned.at }
      Object.assign(next, poseOnSurface(next, nodes))
    }
  }
  if (!input.alt && input.alignment && parentId === input.parentId && !offer?.carries)
    guides = alignOnStorey(next, host, input.alignment, nodes)
  if (snapTo?.includes('axis') && !back) {
    if (!input.alt && !isSnappingOff() && (!next.surfaceBinding || !offer?.carries))
      snapToAxis(next, host, input.point, nodes)
    if ('position' in next && parentId === input.parentId) {
      bindingSnap = resolveIntentPlanMoveSnap({
        node,
        nodes,
        point: [input.point[0], input.point[2]],
        levelId: parentId,
        enabled: !input.alt && input.gridStep > 0,
      })
      Object.assign(next, buildIntentPlanCommitPatch(node, bindingSnap))
      if (bindingSnap && !bindingSnap.willUnbind) {
        next.position = [bindingSnap.point[0], next.position[1], bindingSnap.point[1]]
        delete next.surfaceBinding
      }
    }
  }
  const ground = host ?? (parentId ? nodes[parentId] : undefined)
  const bound = next.surfaceBinding
  const context = {
    ...fitting(input, nodes),
    host: ground!,
    surface: back ? undefined : surface,
    facing: bound && offer?.facing,
    at: bound && { u: bound.u, v: bound.v },
    from: node,
    turned: (yaw: number) => turnedYaw(yaw, input.turn ?? 0),
  }
  let mated = next
  if (!input.alt && snapTo?.includes('port'))
    mated = snapToPort(next, host ? next.position : input.point, input.pointer, nodes, (way) => {
      const turned = definition.fit?.(next, { ...context, facing: way }).node
      return turned ?? next
    })
  if (mated !== next) context.facing = undefined
  else if (host && offer && !back && 'position' in next) {
    const refused = holds(next, host, surface, offer, input, nodes)
    if (refused)
      return {
        node: next,
        valid: false,
        taken: refused === 'blocked',
        reason: placementMessages[refused](),
      }
  }
  return {
    guides,
    bindingSnap,
    placementPoint,
    ...(ground ? fitted(mated, definition, context) : { node: mated, valid: true }),
  }
}

/**
 * Why a host does not hold what has come down on it. Alt lets go of the room there is, never of
 * what holds it.
 */
function holds(
  next: Standing,
  host: AnyNode,
  surface: Surface | undefined,
  offer: SurfaceOffer,
  input: PlacementInput,
  nodes: Nodes,
): 'outside' | 'blocked' | null {
  const { surfaceBinding: at } = next
  const there = isSlid(next, host, input, nodes)
  if (offer.facing === 'side') {
    if (!at || !surface) return null
    // Under the floor of the storey goes only what is aimed there: in plan, what was there.
    const aimed = input.view === '2d' ? surface.at(input.point).v : input.moving ? at.v : Infinity
    const floor = there ? -Infinity : Math.min(floorIn(host, input.parentId, nodes), aimed)
    return insideOutline(surface, at) && at.v > floor - 1e-6 ? null : 'outside'
  }
  if (offer.facing !== 'up' || !offer.carries) return null
  const refused = topRefuses(next, host, surface, nodes)
  if (refused === 'blocked') return input.alt ? null : refused
  return refused ?? (!there && largerThanTop(next, host, surface, nodes) ? 'outside' : null)
}

/** A node where the pointer has it, or on what is under that when it is not a place for it. */
export function placeNode(
  node: AnyNode,
  definition: PlacedDefinition,
  input: PlacementInput,
  nodes: Nodes,
): PlacementProposal {
  // A drawn assembly fits its own parts in the frame it was drawn in.
  if (node.parentId && legExtension(node.type)?.move === definition) {
    const host = nodes[node.parentId]
    if (!host) return { node, valid: false }
    const point = between(input.point, input.host?.id ?? input.parentId, host.id, nodes)
    const context = {
      ...fitting(input, nodes),
      point,
      host,
      surface: surfaceNear(host, point, (id) => nodes[id]),
      free: !!input.alt,
      view: input.view,
      contact: input.contact,
      from: node,
      turned: (yaw: number) => turnedYaw(yaw, input.turn ?? 0),
    }
    return fitted(node, definition, context)
  }
  const { under, ...first } = input
  const placed = placeOn(node, definition, first, nodes)
  if (placed.valid || placed.taken || !under) return placed
  const host = under.host && nodes[under.host.id]
  return placeOn(node, definition, { ...first, feature: undefined, ...under, host }, nodes)
}

const fitting = (input: PlacementInput, nodes: Nodes) => ({
  point: input.point,
  side: input.side,
  nodes,
  free: !!input.alt || !input.alignment?.magnetic,
  gridStep: input.alt ? 0 : input.gridStep,
  height: input.height,
  pointer: input.pointer,
  over: input.over,
  alt: !!input.alt,
})

/** What its kind makes of where the node came down. */
function fitted(
  node: AnyNode,
  definition: PlacedDefinition,
  { alt, ...at }: FitContext & { alt: boolean },
): PlacementProposal {
  const made: (Fitted & LegPicture) | undefined = definition.fit?.(node, at)
  if (!made) return { node, valid: true }
  const refused = made.refused && !(made.refused.alt && alt) ? made.refused : null
  return {
    node: made.node,
    valid: !refused,
    ...(made.guides && { guides: made.guides }),
    changes: made.changes,
    preview: made.preview,
    selection: made.selection,
    fitted: changedFields(node, made.node),
    ...(refused && { reason: refused.reason }),
  }
}

/** How high the lower edge of an opening is over its host's foot when nothing says how high. */
const SILL = 0.5

type Cut = AnyNode & Pick<WindowNode, 'position' | 'rotation' | 'width' | 'height'>

/** How high the middle of an opening is with nothing to say where. */
function middleOf(node: AnyNode, needs: readonly SurfaceNeed[], nodes: Nodes): number {
  const { position, height = 0 } = node as Partial<Cut>
  if (!position) return 0
  if (standsInHost(needs)) return height / 2
  return hasHeight(node, needs, nodes) ? position[1] : SILL + height / 2
}

/** Whether an opening has a height: it is in a host, or was when it was copied. */
const hasHeight = (node: AnyNode, needs: readonly SurfaceNeed[], nodes: Nodes) =>
  !!node.metadata?.keepsHeight || heldSurface(node, needs, nodes)?.facing !== 'up'

/**
 * Puts an opening in its host: held where the host has room for it, and written on the host's own
 * chart, or, in a line, where its kind keeps the place.
 */
function cutInto(
  node: AnyNode,
  definition: PlacedDefinition,
  needs: readonly SurfaceNeed[],
  { input, host, surface, along }: Landing,
  nodes: Nodes,
): PlacementProposal {
  if (!host || !surface) throw new Error('An opening has a host')
  const at = along === undefined ? surface.at(input.point) : { u: along, v: 0 }
  // R turns it to the other side of its host.
  const turned = (yaw: number) => (input.flipped ? (yaw ? 0 : Math.PI) : yaw)
  const context = {
    ...fitting(input, nodes),
    ...{ host, surface, facing: surface.facing, at, from: node, turned },
  }
  if (along !== undefined) return fitted(nodeWith(node, { parentId: host.id }), definition, context)
  const from = node as Cut
  const stands = standsInHost(needs)
  const yaw = turned((input.side ? input.side === 'back' : from.rotation?.[1]) ? Math.PI : 0)
  const off = node.parentId === host.id ? from.position[2] : 0
  const proposal = fitted(
    nodeWith(node, {
      parentId: host.id,
      position: [at.u, from.position[1], off],
      rotation: [0, yaw, 0],
      side: yaw ? 'back' : 'front',
    }),
    definition,
    context,
  )
  const next = proposal.node as Cut
  const half = next.height / 2
  const upright = surface.facing === 'side'
  const slid = input.moving && from.parentId === host.id
  // In plan it keeps its height, or is given one.
  const level = !stands && input.view === '2d'
  const sill = from.position[1] - from.height / 2
  const storey = upright ? floorIn(host, input.parentId, nodes) : 0
  // A door goes on the floor, but for one moved in plan or along its wall.
  const over =
    stands && !(input.moving && (slid || input.view === '2d'))
      ? 0
      : upright && !hasHeight(node, needs, nodes)
        ? SILL
        : sill - (upright ? floorIn(heldBy(node, nodes), input.pickedOn, nodes) : 0)
  const foot = storey + over
  // Nothing goes under the floor of the storey but what was.
  const floor = slid || ((level || input.moving) && over < -1e-6) ? 0 : storey
  const taken = input.from && surface.at(input.from)
  const { u, v } = onGrid(
    surface,
    { u: next.position[0], v: at.v - half },
    context.gridStep,
    taken && { u: taken.u, v: taken.v - half },
  )
  let place: [number, number] = [u, (stands || level ? foot : v) + half]
  // All openings share sill, centre and head and edge alignment, in either view.
  if (!context.free)
    place = place.map((value, axis) =>
      axis === 0 || (!stands && !level) ? alignEdges(value, next, host, axis, nodes) : value,
    ) as typeof place
  if (floor) place[1] = Math.max(place[1], floor + half)
  // Alt lets go of the room there is, never of what the kind goes on.
  const roomIn = input.alt ? undefined : nodeRegistry.forNode(host)?.capabilities.openingRoom
  const room = roomIn?.(host, surface.id, { node: next, at: place, stands }, nodes)
  const [x, y] = room?.at ?? place
  const fits = room?.fits !== false && (stands || !floor || y > floor + half - 1e-6)
  return {
    ...proposal,
    node: nodeWith(
      next,
      room?.data,
      { position: [x, y, off] },
      openingHostFields(host, surface.id),
      // One started on another storey is of its host's from here on.
      isElementNode(next) && { containedIn: findLevelAncestorId(host.id, nodes) },
    ),
    valid: proposal.valid && fits,
    ...(!fits && { reason: placementMessages.fit() }),
  }
}
