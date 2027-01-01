import type {
  AnyNode,
  AnyNodeId,
  BoxVentNode,
  DownspoutNode,
  FrameContext,
  GutterNode,
  RidgeVentNode,
  RoofSegmentNode,
  SkylightNode,
  SolarPanelNode,
} from '@pascal-app/core'
import { downspoutMount, resolveGutterFrameEaveY, resolveGutterOutletById } from '@pascal-app/core'
import { type Frame, storedPlacementFrame } from '@pascal-app/core/procedural-items'
import { getRoofOuterSurfaceFrameAtPoint } from '@pascal-app/viewer/geometry'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { downspoutSegmentLocalPose } from '../downspout/plain-geometry'
import { gutterSegmentLocalPose } from '../gutter/plain-geometry'
import { ridgeVentSegmentLocalPose } from '../ridge-vent/plain-geometry'
import { solarPanelSegmentLocalPose } from '../solar-panel/plain-geometry'
import { slopeSeatedSegmentLocalPose } from './roof-accessory-plain'
import { surfaceQuatFromNormal } from './roof-surface'

/**
 * Frames for kinds a roof segment hosts, built from the same pose functions
 * their renderers mount with (slope tilt, deck and shingle lift, ridge, eave
 * and outlet poses), so handles, plan projection and every document reader
 * agree with what is drawn. Each is the node's pose in its parent segment.
 */

const _matrix = new Matrix4()
const yAxis = new Vector3(0, 1, 0)

function frameOf(position: readonly number[], quaternion: Quaternion): Frame {
  const e = _matrix.makeRotationFromQuaternion(quaternion).elements
  return {
    position: [position[0] ?? 0, position[1] ?? 0, position[2] ?? 0],
    axes: [
      [e[0]!, e[1]!, e[2]!],
      [e[4]!, e[5]!, e[6]!],
      [e[8]!, e[9]!, e[10]!],
    ],
  }
}

function hostSegment(ctx: FrameContext): RoofSegmentNode | null {
  return ctx.parent?.type === 'roof-segment' ? (ctx.parent as RoofSegmentNode) : null
}

/** Box, eyebrow and turbine vents and cupolas: seated on the slope, then yawed. */
export function slopeSeatedFrame(node: AnyNode, ctx: FrameContext): Frame {
  const segment = hostSegment(ctx)
  if (!segment) return storedPlacementFrame(node, ctx)
  const vent = node as BoxVentNode
  const pose = slopeSeatedSegmentLocalPose(vent.position, vent.rotation, segment)
  return frameOf(pose.position, pose.quaternion)
}

export function ridgeVentFrame(node: AnyNode, ctx: FrameContext): Frame {
  const pose = ridgeVentSegmentLocalPose(node as RidgeVentNode, hostSegment(ctx) ?? undefined)
  return frameOf(pose.position, new Quaternion().setFromAxisAngle(yAxis, pose.rotationY))
}

export function solarPanelFrame(node: AnyNode, ctx: FrameContext): Frame {
  const segment = hostSegment(ctx)
  if (!segment) return storedPlacementFrame(node, ctx)
  const pose = solarPanelSegmentLocalPose(node as SolarPanelNode, segment)
  return frameOf(pose.position, pose.quaternion)
}

/** The skylight renderer's pose: on the outer roof surface, tilted to it, then yawed. */
export function skylightFrame(node: AnyNode, ctx: FrameContext): Frame {
  const segment = hostSegment(ctx)
  if (!segment) return storedPlacementFrame(node, ctx)
  const skylight = node as SkylightNode
  const x = skylight.position[0] ?? 0
  const z = skylight.position[2] ?? 0
  const surface = getRoofOuterSurfaceFrameAtPoint(segment, x, z)
  const quaternion = surfaceQuatFromNormal(surface.normal, new Quaternion()).multiply(
    new Quaternion().setFromAxisAngle(yAxis, skylight.rotation ?? 0),
  )
  return frameOf([x, surface.point.y, z], quaternion)
}

/** Connected runs share a height in roof space, expressed here in the host segment. */
export function gutterFrame(node: AnyNode, ctx: FrameContext): Frame {
  const segment = hostSegment(ctx)
  if (!segment) return storedPlacementFrame(node, ctx)
  const gutter = node as GutterNode
  const sharedEaveY =
    (gutter.roofSegmentId ?? gutter.parentId) === segment.id
      ? resolveGutterFrameEaveY(gutter, segment, ctx.nodes)
      : undefined
  const pose = gutterSegmentLocalPose(gutter, segment, sharedEaveY)
  return frameOf(pose.position, new Quaternion().setFromAxisAngle(yAxis, pose.rotationY))
}

/** At its gutter's outlet, in the gutter's segment. */
export function downspoutFrame(node: AnyNode, ctx: FrameContext): Frame {
  const downspout = node as DownspoutNode
  const { gutterId, outletId } = downspoutMount(downspout)
  const gutter = gutterId ? (ctx.nodes[gutterId as AnyNodeId] as GutterNode | undefined) : undefined
  const segment = hostSegment(ctx)
  const outlet = gutter ? resolveGutterOutletById(gutter, outletId) : null
  if (!(gutter && segment && outlet && (gutter.roofSegmentId ?? gutter.parentId) === segment.id))
    return storedPlacementFrame(node, ctx)
  const sharedEaveY = resolveGutterFrameEaveY(gutter, segment, ctx.nodes)
  const pose = downspoutSegmentLocalPose(gutter, segment, outlet, sharedEaveY)
  return frameOf(pose.position, new Quaternion().setFromAxisAngle(yAxis, pose.rotationY))
}
