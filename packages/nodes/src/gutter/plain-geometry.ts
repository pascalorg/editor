import type { AnyNode, AnyNodeId, GutterNode, RoofSegmentNode } from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { Matrix4, Quaternion, Vector3 } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import { roofAccessorySlotDescriptor } from '../shared/roof-accessory-plain'
import { clipGeometryByHostSegmentTrim, segmentHasTrim } from '../shared/segment-trim-clip'
import {
  computeGutterMitres,
  type GutterMitres,
  type GutterWithSegment,
  NO_MITRES,
} from './corner-mitre'
import { computeSharedEaveY } from './eave-align'
import { computeEaveY } from './eave-snap'
import { buildGutterGeometry } from './geometry'
import { segmentForGutterTrimClip } from './trim-clip'

export type GutterGeometryDeps = {
  segment?: JsonValue
  mitres?: { left: number; right: number }
  sharedEaveY?: number
}

const DEFAULT_FALLBACK = { color: '#ffffff', roughness: 0.7, metalness: 0.25 }
const yAxis = new Vector3(0, 1, 0)

export function leanToJointMitres(node: GutterNode): GutterMitres {
  const metadata =
    node.metadata && typeof node.metadata === 'object' && !Array.isArray(node.metadata)
      ? (node.metadata as Record<string, unknown>)
      : {}
  const value = metadata.leanToGutterMitres
  if (!(value && typeof value === 'object' && !Array.isArray(value))) return NO_MITRES
  const mitres = value as Record<string, unknown>
  return {
    left: typeof mitres.left === 'number' && Number.isFinite(mitres.left) ? mitres.left : 0,
    right: typeof mitres.right === 'number' && Number.isFinite(mitres.right) ? mitres.right : 0,
  }
}

export function resolveGutterDependencies(
  node: GutterNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): GutterGeometryDeps {
  const segmentId = node.roofSegmentId as AnyNodeId | undefined
  const segment = segmentId ? (nodes[segmentId] as RoofSegmentNode | undefined) : undefined
  if (!segment) return { mitres: leanToJointMitres(node) }

  const roofId = segment.parentId as AnyNodeId | undefined
  const roof = roofId ? (nodes[roofId] as { children?: readonly string[] } | undefined) : undefined
  const segById = new Map<string, RoofSegmentNode>()
  const siblingGutters: GutterNode[] = []
  const managedByLeanTo =
    typeof (node.metadata as Record<string, unknown> | undefined)?.managedByLeanTo === 'string'
      ? ((node.metadata as Record<string, unknown>).managedByLeanTo as string)
      : null

  for (const sid of roof?.children ?? []) {
    const seg = nodes[sid]
    if (seg?.type !== 'roof-segment') continue
    segById.set(seg.id, seg as RoofSegmentNode)
    for (const gid of (seg as RoofSegmentNode).children ?? []) {
      const g = nodes[gid]
      if (g?.type === 'gutter' && g.id !== node.id) siblingGutters.push(g as GutterNode)
    }
  }
  if (managedByLeanTo) {
    for (const candidate of Object.values(nodes)) {
      if (candidate?.type !== 'gutter' || candidate.id === node.id) continue
      const candidateMeta = candidate.metadata as Record<string, unknown> | undefined
      if (typeof candidateMeta?.managedByLeanTo !== 'string') continue
      const seg = candidate.roofSegmentId
        ? (nodes[candidate.roofSegmentId] as RoofSegmentNode | undefined)
        : undefined
      if (!seg || segById.has(seg.id)) continue
      segById.set(seg.id, seg)
      siblingGutters.push(candidate as GutterNode)
    }
  }

  const siblings: GutterWithSegment[] = []
  for (const g of siblingGutters) {
    const seg = g.roofSegmentId ? segById.get(g.roofSegmentId) : undefined
    if (seg) siblings.push({ gutter: g, segment: seg })
  }
  const computed = computeGutterMitres(node, segment, siblings)
  const joint = leanToJointMitres(node)
  const mitres: GutterMitres = {
    left: joint.left || computed.left,
    right: joint.right || computed.right,
  }
  const sharedEaveY = computeSharedEaveY(
    node,
    segment,
    siblings as unknown as Parameters<typeof computeSharedEaveY>[2],
  )
  return {
    segment: segment as unknown as JsonValue,
    mitres,
    ...(sharedEaveY !== undefined ? { sharedEaveY } : {}),
  }
}

export function gutterSegmentLocalPose(
  node: GutterNode,
  segment: RoofSegmentNode,
  sharedEaveY?: number,
) {
  const liveEaveY = sharedEaveY ?? computeEaveY(segment)
  const position: [number, number, number] = [
    node.position[0] ?? 0,
    liveEaveY,
    node.position[2] ?? 0,
  ]
  const rotationY = node.rotation ?? 0
  const matrix = new Matrix4().compose(
    new Vector3(...position),
    new Quaternion().setFromAxisAngle(yAxis, rotationY),
    new Vector3(1, 1, 1),
  )
  return { position, rotationY, matrix }
}

export function gutterMaterialSlots(
  node: Pick<GutterNode, 'slots' | 'material' | 'materialPreset'>,
): MaterialSlotDescriptor[] {
  return [roofAccessorySlotDescriptor('gutter', node.slots?.gutter, node, DEFAULT_FALLBACK)]
}

export const buildPlainGutterGeometry: PlainGeometryBuilder<GutterNode, GutterGeometryDeps> = (
  input,
) => {
  const slots = gutterMaterialSlots(input.node)
  const mitres = input.deps?.mitres ?? leanToJointMitres(input.node)
  const raw = buildGutterGeometry(input.node, mitres)
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  const clipSegment = segmentForGutterTrimClip(input.node, segment)
  let active = raw
  if (clipSegment && segmentHasTrim(clipSegment)) {
    const pose = gutterSegmentLocalPose(input.node, clipSegment, input.deps?.sharedEaveY)
    const clipped = clipGeometryByHostSegmentTrim(raw, clipSegment, pose.matrix)
    if (clipped) {
      raw.dispose()
      active = clipped
    }
  }
  try {
    const parts: PlainMeshPart[] = []
    if (
      active.userData?.placeholder !== true &&
      (active.getAttribute('position')?.count ?? 0) > 0
    ) {
      if (!active.getAttribute('normal')) active.computeVertexNormals()
      const part = copyPlainMeshPart(active, 'gutter', 'gutter')
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: 'gutter-surface',
        surfaceRole: 'roof',
        ifcRole: 'IfcPipeSegment',
        castShadow: true,
        receiveShadow: true,
        occluder: true,
      })
    }
    return {
      parts,
      materialSlots: slots,
      bounds: geometryBounds(parts),
      geometryHash: geometryHash({
        builderId: 'gutter',
        builderVersion: 1,
        detail: input.detail,
        geometry: parts.map((part) => part.bufferHash ?? geometryBufferHash(part)),
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  } finally {
    active.dispose()
  }
}
