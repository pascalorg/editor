import type { AnyNode, DownspoutNode, GutterNode, RoofSegmentNode } from '@pascal-app/core'
import {
  downspoutMount,
  outletPosition,
  resolveGutterFrameEaveY,
  resolveGutterOutletById,
} from '@pascal-app/core'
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
import { buildDownspoutGeometry } from './geometry'
import { computeDownspoutRouting, type DownspoutRouting } from './routing'

export type DownspoutOutletPose = {
  x: number
  y: number
  z: number
}

export type DownspoutGeometryDeps = {
  routing?: JsonValue | null
  segment?: JsonValue
  gutter?: JsonValue
  outlet?: DownspoutOutletPose | null
  sharedEaveY?: number
}

const DEFAULT_FALLBACK = { color: '#ffffff', roughness: 0.7, metalness: 0.25 }
const yAxis = new Vector3(0, 1, 0)

export function resolveDownspoutDependencies(
  node: DownspoutNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): DownspoutGeometryDeps {
  const { gutterId, outletId } = downspoutMount(node)
  const gutter = gutterId ? (nodes[gutterId] as GutterNode | undefined) : undefined
  const segment = gutter?.roofSegmentId
    ? (nodes[gutter.roofSegmentId] as RoofSegmentNode | undefined)
    : undefined
  if (!gutter || !segment) return { routing: null, outlet: null }
  const outlet = resolveGutterOutletById(gutter, outletId)
  const routing = computeDownspoutRouting(gutter, segment, outletId)
  return {
    routing: (routing ?? null) as unknown as JsonValue | null,
    segment: segment as unknown as JsonValue,
    gutter: gutter as unknown as JsonValue,
    outlet: outlet ? { x: outlet.x, y: outlet.y, z: outlet.z } : null,
    ...(outlet ? { sharedEaveY: resolveGutterFrameEaveY(gutter, segment, nodes) } : {}),
  }
}

export function downspoutSegmentLocalPose(
  gutter: Pick<GutterNode, 'position' | 'rotation'>,
  segment: RoofSegmentNode,
  outlet: DownspoutOutletPose,
  sharedEaveY?: number,
) {
  const position = outletPosition(gutter, segment, outlet, sharedEaveY)
  const gutterRotY = gutter.rotation
  const matrix = new Matrix4().compose(
    new Vector3(...position),
    new Quaternion().setFromAxisAngle(yAxis, gutterRotY),
    new Vector3(1, 1, 1),
  )
  return { position, rotationY: gutterRotY, matrix }
}

export function downspoutMaterialSlots(
  node: Pick<DownspoutNode, 'slots' | 'material' | 'materialPreset'>,
): MaterialSlotDescriptor[] {
  return [roofAccessorySlotDescriptor('surface', node.slots?.surface, node, DEFAULT_FALLBACK)]
}

export const buildPlainDownspoutGeometry: PlainGeometryBuilder<
  DownspoutNode,
  DownspoutGeometryDeps
> = (input) => {
  const slots = downspoutMaterialSlots(input.node)
  const routing = (input.deps?.routing ?? null) as DownspoutRouting | null
  const raw = buildDownspoutGeometry(input.node, routing)
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  const gutter = input.deps?.gutter as GutterNode | undefined
  const outlet = input.deps?.outlet
  let active = raw
  if (segment && gutter && outlet && segmentHasTrim(segment)) {
    const pose = downspoutSegmentLocalPose(gutter, segment, outlet, input.deps?.sharedEaveY)
    const clipped = clipGeometryByHostSegmentTrim(raw, segment, pose.matrix)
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
      const part = copyPlainMeshPart(active, 'downspout', 'surface')
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: 'downspout-surface',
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
        builderId: 'downspout',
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
