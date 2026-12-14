import { type AnyNode, type HedgeNode, resolveSiteGround } from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { collectSiteLandscapeNodes } from '../shared/site-context'
import { buildHedge } from './hedge-mesh'

export type HedgeGeometryDeps = {
  readonly nodes?: Readonly<Record<string, JsonValue>>
}

export function resolveHedgeGeometryDependenciesForNodes(
  node: HedgeNode,
  nodes: Readonly<Record<string, AnyNode>>,
): HedgeGeometryDeps {
  return {
    nodes: collectSiteLandscapeNodes(node, nodes) as unknown as Record<string, JsonValue>,
  }
}

export function hedgeMaterialSlots(
  node: Pick<HedgeNode, 'leafColor' | 'stilts'>,
): MaterialSlotDescriptor[] {
  const bark: MaterialSlotDescriptor[] = node.stilts
    ? [
        {
          slotId: 'bark',
          surfaceRole: 'wood',
          shader: 'standard',
          default: { color: '#7a6855', roughness: 0.92, metalness: 0 },
        },
      ]
    : []
  return [
    {
      slotId: 'foliage',
      surfaceRole: 'foliage',
      shader: 'standard',
      default: {
        color: node.leafColor,
        roughness: 0.88,
        metalness: 0,
      },
    },
    ...bark,
  ]
}

function positionBounds(positions: Float32Array): [number, number, number, number, number, number] {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!
    const y = positions[i + 1]!
    const z = positions[i + 2]!
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z
  }
  return [minX, minY, minZ, maxX, maxY, maxZ]
}

export const buildPlainHedgeGeometry: PlainGeometryBuilder<HedgeNode, HedgeGeometryDeps> = (
  input,
) => {
  const { node } = input
  const sceneNodes = (input.deps?.nodes as Readonly<Record<string, AnyNode>> | undefined) ?? {
    [node.id]: node,
  }
  const ground = resolveSiteGround(node.parentId, sceneNodes)
  const bodyOnly = input.detail !== 'high'
  const { meshes } = buildHedge(node, ground, { bodyOnly })
  const slots = hedgeMaterialSlots(node)
  const parts: PlainMeshPart[] = []
  const shapeHashes: string[] = []

  for (let index = 0; index < meshes.length; index += 1) {
    const data = meshes[index]!
    if (data.position.length < 9 || data.index.length < 3) continue
    const positions = new Float32Array(data.position)
    const normals = new Float32Array(data.normal)
    const colors = new Float32Array(data.color)
    const indices =
      data.index instanceof Uint32Array ? new Uint32Array(data.index) : new Uint16Array(data.index)
    const part: PlainMeshPart = {
      partId: data.bark ? `hedge-trunks-${index}` : `hedge-body-${index}`,
      name: data.bark ? `hedge-trunks-${index}` : `hedge-body-${index}`,
      materialSlot: data.bark ? 'bark' : 'foliage',
      surfaceRole: data.bark ? 'wood' : 'foliage',
      positions,
      normals,
      colors,
      indices,
      bounds: positionBounds(positions),
      castShadow: true,
      receiveShadow: true,
      occluder: true,
      side: data.bark ? 'front' : 'double',
    }
    part.bufferHash = geometryBufferHash(part)
    shapeHashes.push(geometryBufferHash({ ...part, colors: undefined }))
    parts.push(part)
  }

  return {
    parts,
    materialSlots: slots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'hedge',
      builderVersion: 1,
      detail: input.detail,
      geometry: shapeHashes,
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
