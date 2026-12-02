import { type ChimneyNode, parseMaterialRef, type RoofSegmentNode } from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { getRoofSegmentBrushes } from '@pascal-app/viewer'
import { groupedGeometryToPlain } from '@pascal-app/viewer/geometry'
import { type BufferGeometry, Matrix4, Quaternion, Vector3 } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import { clipGeometryByHostSegmentTrim, segmentHasTrim } from '../shared/segment-trim-clip'
import { buildChimneyGeometry } from './geometry'
import { carveChimneyHoles } from './holes'
import { trimChimneyBodyAgainstRoof } from './roof-trim'

export type ChimneyGeometryDeps = {
  segment?: JsonValue
}

type SegmentBrushes = ReturnType<typeof getRoofSegmentBrushes>

const yAxis = new Vector3(0, 1, 0)

export function chimneySegmentLocalPose(node: Pick<ChimneyNode, 'position' | 'rotation'>) {
  const position: [number, number, number] = [node.position[0] ?? 0, 0, node.position[2] ?? 0]
  const rotationY = node.rotation ?? 0
  const matrix = new Matrix4().compose(
    new Vector3(...position),
    new Quaternion().setFromAxisAngle(yAxis, rotationY),
    new Vector3(1, 1, 1),
  )
  return { position, rotationY, matrix }
}

export function chimneyMaterialSlots(
  node: Pick<ChimneyNode, 'material' | 'materialPreset' | 'topMaterial' | 'topMaterialPreset'>,
): MaterialSlotDescriptor[] {
  const hasBody = Boolean(node.material || node.materialPreset)
  const surface: MaterialSlotDescriptor = {
    slotId: 'surface',
    material: node.material,
    presetRef: node.material ? undefined : node.materialPreset,
    surfaceRole: 'wall',
    shader: hasBody ? 'standard' : 'default',
    default: { color: '#b88872', roughness: 0.85, metalness: 0 },
  }
  const hasTop = Boolean(
    node.topMaterial || node.topMaterialPreset || node.material || node.materialPreset,
  )
  const topPresetIsRef = Boolean(node.topMaterialPreset && parseMaterialRef(node.topMaterialPreset))
  const top: MaterialSlotDescriptor = {
    slotId: 'top',
    materialRef: !node.topMaterial && topPresetIsRef ? node.topMaterialPreset : undefined,
    fallbackRef:
      !node.topMaterial && topPresetIsRef && !node.material ? node.materialPreset : undefined,
    presetRef: node.topMaterial
      ? undefined
      : node.topMaterialPreset
        ? topPresetIsRef
          ? undefined
          : node.topMaterialPreset
        : node.material
          ? undefined
          : node.materialPreset,
    material: node.topMaterial ?? node.material,
    surfaceRole: 'roof',
    shader: hasTop ? 'standard' : 'default',
    default: { color: '#a0a0a0', roughness: 0.75, metalness: 0 },
  }
  return [surface, top]
}

function appendGroupedPiece(
  out: PlainMeshPart[],
  geometry: BufferGeometry | null,
  pieceName: 'body' | 'cap' | 'flues',
  input: PlainGeometryInput<ChimneyNode, ChimneyGeometryDeps>,
  slots: readonly MaterialSlotDescriptor[],
  segment: RoofSegmentNode,
  localToSegment: Matrix4,
  hasTrim: boolean,
) {
  if (!geometry) return
  let active = geometry
  let clipped: BufferGeometry | null = null
  if (hasTrim) {
    clipped = clipGeometryByHostSegmentTrim(geometry, segment, localToSegment)
    if (clipped) active = clipped
  }
  try {
    const plain = groupedGeometryToPlain(active, input, slots, (materialIndex) => ({
      name: `chimney-${pieceName}`,
      surfaceRole: materialIndex === 1 ? 'roof' : 'wall',
      ifcRole: 'IfcChimney',
      occluder: true,
    }))
    for (const [index, part] of plain.parts.entries()) {
      out.push({
        ...part,
        partId: `${pieceName}:${index}`,
      })
    }
  } finally {
    clipped?.dispose()
  }
}

function appendSinglePiece(
  out: PlainMeshPart[],
  geometry: BufferGeometry | null,
  pieceName: 'cricket' | 'bands',
  segment: RoofSegmentNode,
  localToSegment: Matrix4,
  hasTrim: boolean,
) {
  if (!geometry) return
  let active = geometry
  let clipped: BufferGeometry | null = null
  if (hasTrim) {
    clipped = clipGeometryByHostSegmentTrim(geometry, segment, localToSegment)
    if (clipped) active = clipped
  }
  try {
    if (
      active.userData?.placeholder === true ||
      (active.getAttribute('position')?.count ?? 0) === 0
    ) {
      return
    }
    if (!active.getAttribute('normal')) active.computeVertexNormals()
    const part = copyPlainMeshPart(active, pieceName, 'surface')
    part.bufferHash = geometryBufferHash(part)
    out.push({
      ...part,
      name: `chimney-${pieceName}`,
      surfaceRole: 'wall',
      ifcRole: 'IfcChimney',
      castShadow: true,
      receiveShadow: true,
      occluder: true,
    })
  } finally {
    clipped?.dispose()
  }
}

export function buildChimneyPlainResult(
  input: PlainGeometryInput<ChimneyNode, ChimneyGeometryDeps>,
  cachedSegmentBrushes?: SegmentBrushes,
): PlainGeometryResult {
  const slots = chimneyMaterialSlots(input.node)
  const segment = input.deps?.segment as RoofSegmentNode | undefined
  if (!segment) {
    return {
      parts: [],
      materialSlots: slots,
      bounds: [0, 0, 0, 0, 0, 0],
      geometryHash: geometryHash({
        builderId: 'chimney',
        builderVersion: 1,
        detail: input.detail,
        geometry: [],
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  }

  const raw = buildChimneyGeometry(input.node, segment)
  const carved = carveChimneyHoles(raw.body, raw.cap, raw.flues, input.node, segment)
  const ownedBrushes = cachedSegmentBrushes === undefined ? getRoofSegmentBrushes(segment) : null
  const brushes = cachedSegmentBrushes ?? ownedBrushes
  let bodyGeo = carved.body
  try {
    if (brushes) {
      // `trimChimneyBodyAgainstRoof` disposes `carved.body` on success and returns the trimmed geometry.
      bodyGeo = trimChimneyBodyAgainstRoof(carved.body, segment, input.node, brushes)
    }
    const pose = chimneySegmentLocalPose(input.node)
    const hasTrim = segmentHasTrim(segment)
    const parts: PlainMeshPart[] = []
    appendGroupedPiece(parts, bodyGeo, 'body', input, slots, segment, pose.matrix, hasTrim)
    appendGroupedPiece(parts, carved.cap, 'cap', input, slots, segment, pose.matrix, hasTrim)
    appendGroupedPiece(parts, carved.flues, 'flues', input, slots, segment, pose.matrix, hasTrim)
    appendSinglePiece(parts, raw.cricket, 'cricket', segment, pose.matrix, hasTrim)
    appendSinglePiece(parts, raw.bands, 'bands', segment, pose.matrix, hasTrim)
    return {
      parts,
      materialSlots: slots,
      bounds: geometryBounds(parts),
      geometryHash: geometryHash({
        builderId: 'chimney',
        builderVersion: 1,
        detail: input.detail,
        geometry: parts.map((part) => ({
          id: part.partId,
          slot: part.materialSlot,
          buffers: part.bufferHash ?? geometryBufferHash(part),
        })),
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  } finally {
    bodyGeo.dispose()
    carved.cap?.dispose()
    carved.flues?.dispose()
    raw.cricket?.dispose()
    raw.bands?.dispose()
    if (ownedBrushes) {
      ownedBrushes.deckSlab.geometry.dispose()
      ownedBrushes.shinSlab.geometry.dispose()
      ownedBrushes.wallBrush.geometry.dispose()
      ownedBrushes.innerBrush.geometry.dispose()
    }
  }
}

export const buildPlainChimneyGeometry: PlainGeometryBuilder<ChimneyNode, ChimneyGeometryDeps> = (
  input,
) => buildChimneyPlainResult(input)
