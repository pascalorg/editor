import {
  type AnyNode,
  type AnyNodeId,
  isNativeRoof,
  isNativeRoofSegment,
  isNativeSlab,
  isNativeWall,
  type LeanToExtensionNode,
  type RoofSegmentNode,
} from '@pascal-app/core'
import type { LegRecipe, LegSample } from '@pascal-app/editor'
import { createLeanToAssembly } from './assembly'
import {
  findConicalLeanToHostInPlan,
  isConicalLeanToHostOccupied,
  resolveConicalLeanToSurfaceHit,
} from './conical-host'
import { resolveLeanToWallSurfaceHit } from './layout'
import {
  findLeanToSlabEdgePlacement,
  type LeanToPlanPlacementTarget,
  leanToPlacementRotation,
  resolveLeanToFreestandingRunEndpointSnap,
  resolveLeanToFreestandingRunTarget,
  resolveLeanToPlanPlacement,
  resolveLeanToWallPlanTarget,
} from './placement'
import { isLeanToHostOnLevel } from './placement-scope'
import { resolveLeanToHostRoof } from './roof-attachment'

const plan = ([x, , z]: number[]): [number, number] => [x!, z!]

function pick(
  { raw, point, view, host }: LegSample,
  activeLevelId: AnyNodeId,
  nodes: Record<AnyNodeId, AnyNode>,
  form: LeanToExtensionNode['canopyForm'],
  rotation: number,
  id: LeanToExtensionNode['id'],
): LeanToPlanPlacementTarget | null {
  const cone = (node: LeanToExtensionNode) => ({
    node,
    valid: !isConicalLeanToHostOccupied(node.parentId as RoofSegmentNode['id'], nodes),
  })
  if (view === '2d') {
    const hit = findConicalLeanToHostInPlan(plan(raw), nodes, activeLevelId, {
      includeOccupied: true,
    })
    if (hit) return cone(hit.node)
  }
  if (host) {
    const on = nodes[host.id]
    if (!on) return null
    if (isNativeSlab(on)) {
      const node = findLeanToSlabEdgePlacement(plan(raw), nodes, activeLevelId)
      if (node?.hostSlabId === on.id) return { node, valid: true }
    } else if (!isLeanToHostOnLevel(on, nodes, activeLevelId)) return null
    else if (isNativeWall(on)) {
      const hit = resolveLeanToWallSurfaceHit(on, host.local, host.normal)
      return hit && resolveLeanToWallPlanTarget(on, hit.localX, hit.side, nodes, id)
    } else if (isNativeRoofSegment(on)) {
      const node = resolveConicalLeanToSurfaceHit(on, host.local, host.normal)
      return node && cone(node)
    } else if (isNativeRoof(on)) {
      for (const child of on.children) {
        const segment = nodes[child as AnyNodeId]
        if (!isNativeRoofSegment(segment)) continue
        const c = Math.cos(segment.rotation)
        const s = Math.sin(segment.rotation)
        const rotate = ([x, y, z]: number[]): [number, number, number] => [
          x! * c - z! * s,
          y!,
          x! * s + z! * c,
        ]
        const node = resolveConicalLeanToSurfaceHit(
          segment,
          rotate(host.local.map((v, i) => v - segment.position[i]!)),
          host.normal && rotate(host.normal),
        )
        if (node) return cone(node)
      }
      return null
    }
  }
  return resolveLeanToPlanPlacement({
    activeLevelId,
    id,
    nodes,
    point: plan(raw),
    freestandingPoint: plan(point),
    freestandingRotationY: rotation,
    freestandingCanopyForm: form,
  })
}

export const drawLeanTo: LegRecipe<null> = ({
  sample,
  start,
  options,
  parentId,
  nodes,
  modifiers,
  id,
  action,
}) => {
  if (!sample || !parentId || action === 'finish') return { accepted: false }
  const activeLevelId = parentId as AnyNodeId
  const root = id('lean-to-extension', 'root') as LeanToExtensionNode['id']
  const continuous = options.continuation === 'continuous'
  const canopyForm =
    options.canopyForm === 'gable' || options.canopyForm === 'butterfly'
      ? options.canopyForm
      : 'mono'
  const anchor = ([x, z]: [number, number]) => {
    const point: [number, number, number] = [x, 0, z]
    return { state: null, start: { point }, points: [point] }
  }
  let target: LeanToPlanPlacementTarget | null
  let next = null
  let complete = false
  if (continuous && start) {
    const run = {
      activeLevelId,
      nodes,
      id: root,
      start: plan(start.point),
      canopyForm,
      flipProjection: !!(Number(options.legTurns) % 2),
    } as const
    const proposedEnd = plan(sample.point)
    const snap =
      !modifiers.altKey && resolveLeanToFreestandingRunEndpointSnap({ ...run, proposedEnd })
    const end = snap ? snap.point : proposedEnd
    target = resolveLeanToFreestandingRunTarget({ ...run, end })
    complete = !!snap
    // Hover locates the snapped endpoint. Only its acceptance ends the chain.
    if (!complete || action !== 'click') next = anchor(end)
  } else {
    target = pick(
      sample,
      activeLevelId,
      nodes,
      canopyForm,
      leanToPlacementRotation(Number(options.turns ?? 0)),
      root,
    )
  }
  if (!target) return { accepted: false }
  // The schema supplies ids even for unbound optional hosts. Keep them stable on replan.
  const node: LeanToExtensionNode = {
    ...target.node,
    id: root,
    hostSlabId:
      target.node.hostKind === 'slab-edge'
        ? target.node.hostSlabId
        : (id('slab', 'host') as LeanToExtensionNode['hostSlabId']),
    hostRoofId:
      target.node.hostRoofId && nodes[target.node.hostRoofId]
        ? target.node.hostRoofId
        : (id('roof', 'host') as LeanToExtensionNode['hostRoofId']),
  }
  const preview = { node, complete }
  if (continuous && !start && node.hostKind === 'freestanding')
    return { accepted: true, next: anchor(plan(sample.point)), preview }
  if (!target.valid) return { accepted: false, preview }
  const assembly = createLeanToAssembly(node, resolveLeanToHostRoof(node, nodes), nodes, id)
  return {
    accepted: true,
    preview,
    next,
    leave: !continuous,
    edit: {
      node: assembly.extension,
      creates: assembly.children.map((child) => ({ node: child, parentId: child.parentId })),
      selection: [node.id],
    },
  }
}
