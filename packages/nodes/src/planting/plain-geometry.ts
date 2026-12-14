import {
  type AnyNode,
  type PlantingNode,
  resolvePlantingAccept,
  resolveSiteGround,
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
import { collectSiteLandscapeNodes } from '../shared/site-context'
import { buildPlanting } from './planting-mesh'

export type PlantingGeometryDeps = {
  readonly nodes?: Readonly<Record<string, JsonValue>>
}

export function resolvePlantingGeometryDependenciesForNodes(
  node: PlantingNode,
  nodes: Readonly<Record<string, AnyNode>>,
): PlantingGeometryDeps {
  return {
    nodes: collectSiteLandscapeNodes(node, nodes) as unknown as Record<string, JsonValue>,
  }
}

export function plantingMaterialSlots(
  node: Pick<PlantingNode, 'ground' | 'plants'>,
): MaterialSlotDescriptor[] {
  const groundColor = node.ground === 'soil' ? '#5a4634' : '#4a3728'
  const foliageColor = node.plants[0]?.leafColor ?? '#609343'
  return [
    {
      slotId: 'ground',
      surfaceRole: 'floor',
      shader: 'standard',
      default: { color: groundColor, roughness: 0.96, metalness: 0 },
    },
    {
      slotId: 'foliage',
      surfaceRole: 'foliage',
      shader: 'standard',
      default: { color: foliageColor, roughness: 0.88, metalness: 0 },
    },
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

export const buildPlainPlantingGeometry: PlainGeometryBuilder<
  PlantingNode,
  PlantingGeometryDeps
> = (input) => {
  const { node } = input
  const sceneNodes = (input.deps?.nodes as Readonly<Record<string, AnyNode>> | undefined) ?? {
    [node.id]: node,
  }
  const ground = resolveSiteGround(node.parentId, sceneNodes)
  const accept = resolvePlantingAccept(node, sceneNodes, ground)
  const bodyOnly = input.detail !== 'high'
  const { plan, meshes } = buildPlanting(node, ground, accept, { bodyOnly })

  const hasGroundMesh = plan.input.groundTriangles > 0
  const allSlots = new Map(plantingMaterialSlots(node).map((slot) => [slot.slotId, slot]))
  const usedSlotIds = new Set<string>()
  const parts: PlainMeshPart[] = []
  const shapeHashes: string[] = []

  for (let index = 0; index < meshes.length; index += 1) {
    const data = meshes[index]!
    if (data.position.length < 9 || data.index.length < 3) continue
    const isGround = hasGroundMesh && index === 0
    const slotId = isGround ? 'ground' : 'foliage'
    const positions = new Float32Array(data.position)
    const normals = new Float32Array(data.normal)
    const colors = new Float32Array(data.color)
    const indices =
      data.index instanceof Uint32Array ? new Uint32Array(data.index) : new Uint16Array(data.index)
    const part: PlainMeshPart = {
      partId: isGround ? 'planting-ground' : `planting-body-${hasGroundMesh ? index - 1 : index}`,
      name: isGround ? 'planting-ground' : `planting-body-${hasGroundMesh ? index - 1 : index}`,
      materialSlot: slotId,
      surfaceRole: isGround ? 'floor' : 'foliage',
      positions,
      normals,
      colors,
      indices,
      bounds: positionBounds(positions),
      castShadow: true,
      receiveShadow: true,
      occluder: !isGround,
      side: 'double',
    }
    part.bufferHash = geometryBufferHash(part)
    shapeHashes.push(geometryBufferHash({ ...part, colors: undefined }))
    parts.push(part)
    usedSlotIds.add(slotId)
  }

  const materialSlots: MaterialSlotDescriptor[] = []
  for (const slotId of usedSlotIds) {
    const slot = allSlots.get(slotId)
    if (slot) materialSlots.push(slot)
  }

  return {
    parts,
    materialSlots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'planting',
      builderVersion: 1,
      detail: input.detail,
      geometry: shapeHashes,
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
