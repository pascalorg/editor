import {
  type AnyNode,
  FLAT_GROUND_Y,
  persistedTerrainFieldOf,
  planRock,
  type RockLevel,
  type RockNode,
  rockSpan,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { BufferAttribute, BufferGeometry } from 'three'
import { ROCK_BASE_COLORS } from './colors'

export type RockGeometryDeps = {
  readonly footY?: number
  readonly topY?: number
}

export function resolveRockGeometryDependenciesForNodes(
  node: RockNode,
  nodes: Readonly<Record<string, AnyNode>>,
): RockGeometryDeps {
  const parent = node.parentId ? nodes[node.parentId] : undefined
  const site = parent?.type === 'site' ? parent : null
  const { footY, topY } = rockSpan(
    node,
    persistedTerrainFieldOf(site, nodes),
    site ? FLAT_GROUND_Y : 0,
  )
  return { footY, topY }
}

export function rockMaterialSlots(node: Pick<RockNode, 'rockType'>): MaterialSlotDescriptor[] {
  return [
    {
      slotId: 'stone',
      surfaceRole: 'floor',
      shader: 'standard',
      default: {
        color: ROCK_BASE_COLORS[node.rockType],
        roughness: node.rockType === 'river' ? 0.56 : 0.9,
        metalness: 0,
      },
    },
  ]
}

export const buildPlainRockGeometry: PlainGeometryBuilder<RockNode, RockGeometryDeps> = (input) => {
  const { node } = input
  const footY = input.deps?.footY ?? -0.3
  const topY = input.deps?.topY ?? node.height
  const level: RockLevel = input.detail === 'low' ? 'far' : 'near'
  const plan = planRock(node, { footY, topY })
  const mesh = plan.withinBudget ? plan.form.build(plan.input, level) : null
  const slots = rockMaterialSlots(node)
  const parts: PlainMeshPart[] = []

  if (mesh && mesh.position.length >= 9 && mesh.index.length >= 3) {
    const geometry = new BufferGeometry()
    try {
      const positions = new Float32Array(mesh.position)
      const indices = new Uint16Array(mesh.index)
      geometry.setAttribute('position', new BufferAttribute(positions, 3))
      geometry.setIndex(new BufferAttribute(indices, 1))
      geometry.computeVertexNormals()
      const normAttr = geometry.getAttribute('normal')
      const normals = new Float32Array(positions.length)
      for (let i = 0; i < normAttr.count; i += 1) {
        const nx = normAttr.getX(i)
        const ny = normAttr.getY(i)
        const nz = normAttr.getZ(i)
        const len = Math.hypot(nx, ny, nz)
        if (len > 1e-12) {
          normals[i * 3] = nx / len
          normals[i * 3 + 1] = ny / len
          normals[i * 3 + 2] = nz / len
        } else {
          normals[i * 3 + 1] = 1
        }
      }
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
      const part: PlainMeshPart = {
        partId: 'rock-body',
        name: 'rock-body',
        materialSlot: 'stone',
        surfaceRole: 'floor',
        positions,
        normals,
        indices,
        bounds: [minX, minY, minZ, maxX, maxY, maxZ],
        castShadow: true,
        receiveShadow: true,
        occluder: true,
        side: 'front',
      }
      part.bufferHash = geometryBufferHash(part)
      parts.push(part)
    } finally {
      geometry.dispose()
    }
  }

  return {
    parts,
    materialSlots: slots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'rock',
      builderVersion: 1,
      detail: input.detail,
      geometry: parts.map((part) => part.bufferHash ?? geometryBufferHash(part)),
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
