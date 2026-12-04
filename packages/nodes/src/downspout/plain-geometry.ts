import type { AnyNode, DownspoutNode, GutterNode, RoofSegmentNode } from '@pascal-app/core'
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
import { computeEaveY } from '../gutter/eave-snap'
import { resolveGutterOutletById } from '../gutter/outlet-lookup'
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
}

const DEFAULT_FALLBACK = { color: '#ffffff', roughness: 0.7, metalness: 0.25 }
const yAxis = new Vector3(0, 1, 0)

export function resolveDownspoutDependencies(
  node: DownspoutNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): DownspoutGeometryDeps {
  const gutter = node.gutterId ? (nodes[node.gutterId] as GutterNode | undefined) : undefined
  const segment = gutter?.roofSegmentId
    ? (nodes[gutter.roofSegmentId] as RoofSegmentNode | undefined)
    : undefined
  if (!gutter || !segment) return { routing: null, outlet: null }
  const outlet = resolveGutterOutletById(gutter, node.outletId)
  const routing = computeDownspoutRouting(gutter, segment, node.outletId)
  return {
    routing: (routing ?? null) as unknown as JsonValue | null,
    segment: segment as unknown as JsonValue,
    gutter: gutter as unknown as JsonValue,
    outlet: outlet ? { x: outlet.x, y: outlet.y, z: outlet.z } : null,
  }
}

export function downspoutSegmentLocalPose(
  gutter: Pick<GutterNode, 'position' | 'rotation'>,
  segment: RoofSegmentNode,
  outlet: DownspoutOutletPose,
) {
  const liveEaveY = computeEaveY(segment)
  const gutterRotY = gutter.rotation ?? 0
  const gutterX = gutter.position[0] ?? 0
  const gutterZ = gutter.position[2] ?? 0
  const cos = Math.cos(gutterRotY)
  const sin = Math.sin(gutterRotY)
  const position: [number, number, number] = [
    gutterX + (outlet.x * cos + outlet.z * sin),
    liveEaveY + outlet.y,
    gutterZ + (-outlet.x * sin + outlet.z * cos),
  ]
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
    const pose = downspoutSegmentLocalPose(gutter, segment, outlet)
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
