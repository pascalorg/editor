import {
  type AnyNode,
  resolveTreeGround,
  resolveTreeParameters,
  type TreeMesh,
  type TreeNode,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { collectSiteLandscapeNodes } from '../shared/site-context'
import { buildTree } from './build'
import { treeFoliage } from './season'

export type TreeGeometryDeps = {
  readonly groundY?: number
}

export function resolveTreeGeometryDependenciesForNodes(
  node: TreeNode,
  nodes: Readonly<Record<string, AnyNode>>,
): TreeGeometryDeps {
  const siteNodes = collectSiteLandscapeNodes(node, nodes)
  const groundY = resolveTreeGround(node, siteNodes).heightAt(node.position[0], node.position[2])
  return { groundY }
}

export function treeMaterialSlots(
  node: Pick<TreeNode, 'form' | 'foliage' | 'season'>,
): MaterialSlotDescriptor[] {
  return [
    {
      slotId: 'bark',
      surfaceRole: 'wood',
      shader: 'standard',
      default: { color: '#7a6855', roughness: 0.9, metalness: 0 },
    },
    {
      slotId: 'foliage',
      surfaceRole: 'foliage',
      shader: 'standard',
      default: { color: treeFoliage(node), roughness: 0.88, metalness: 0 },
    },
  ]
}

function buildCompactPart(
  mesh: TreeMesh,
  triangles: number[],
  partId: 'tree-bark' | 'tree-foliage',
  materialSlot: 'bark' | 'foliage',
  surfaceRole: 'wood' | 'foliage',
  side: 'front' | 'double',
  groundY: number,
): PlainMeshPart | null {
  if (triangles.length < 3) return null
  const remap = new Map<number, number>()
  const uniqueSources: number[] = []
  const compactIndices: number[] = []

  for (let i = 0; i < triangles.length; i += 1) {
    const src = triangles[i]!
    let dst = remap.get(src)
    if (dst === undefined) {
      dst = uniqueSources.length
      remap.set(src, dst)
      uniqueSources.push(src)
    }
    compactIndices.push(dst)
  }

  const vertexCount = uniqueSources.length
  const positions = new Float32Array(vertexCount * 3)
  const normals = new Float32Array(vertexCount * 3)
  const colors = new Float32Array(vertexCount * 3)
  const indices =
    vertexCount > 65535 ? new Uint32Array(compactIndices) : new Uint16Array(compactIndices)

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity

  for (let dst = 0; dst < vertexCount; dst += 1) {
    const src = uniqueSources[dst]!
    const src3 = src * 3
    const dst3 = dst * 3
    const px = mesh.position[src3]!
    const py = mesh.position[src3 + 1]!
    const pz = mesh.position[src3 + 2]!
    positions[dst3] = px
    positions[dst3 + 1] = py
    positions[dst3 + 2] = pz
    if (px < minX) minX = px
    if (py < minY) minY = py
    if (pz < minZ) minZ = pz
    if (px > maxX) maxX = px
    if (py > maxY) maxY = py
    if (pz > maxZ) maxZ = pz

    const nx = mesh.normal[src3]!
    const ny = mesh.normal[src3 + 1]!
    const nz = mesh.normal[src3 + 2]!
    const len = Math.hypot(nx, ny, nz)
    if (len > 1e-12) {
      normals[dst3] = nx / len
      normals[dst3 + 1] = ny / len
      normals[dst3 + 2] = nz / len
    } else {
      normals[dst3 + 1] = 1
    }

    colors[dst3] = mesh.color[src3]!
    colors[dst3 + 1] = mesh.color[src3 + 1]!
    colors[dst3 + 2] = mesh.color[src3 + 2]!
  }

  const localMatrix =
    Math.abs(groundY) > 1e-9
      ? new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, groundY, 0, 1])
      : undefined

  const part: PlainMeshPart = {
    partId,
    name: partId,
    materialSlot,
    surfaceRole,
    positions,
    normals,
    colors,
    indices,
    localMatrix,
    bounds: [minX, minY, minZ, maxX, maxY, maxZ],
    castShadow: true,
    receiveShadow: true,
    occluder: materialSlot === 'bark',
    side,
  }
  part.bufferHash = geometryBufferHash(part)
  return part
}

export const buildPlainTreeGeometry: PlainGeometryBuilder<TreeNode, TreeGeometryDeps> = (input) => {
  const { node } = input
  const parameters = resolveTreeParameters(node)
  const built = buildTree(parameters)
  const mesh = input.detail === 'high' ? built.near : built.far
  const groundY = input.deps?.groundY ?? 0
  const woodVertexCount = mesh.barkUV.length / 2
  const totalVertices = mesh.position.length / 3

  const woodTriangles: number[] = []
  const foliageTriangles: number[] = []
  for (let i = 0; i + 2 < mesh.index.length; i += 3) {
    const a = mesh.index[i]!
    const b = mesh.index[i + 1]!
    const c = mesh.index[i + 2]!
    if (a === b || b === c || c === a) continue
    if (a >= totalVertices || b >= totalVertices || c >= totalVertices) continue
    if (a < woodVertexCount && b < woodVertexCount && c < woodVertexCount) {
      woodTriangles.push(a, b, c)
    } else {
      foliageTriangles.push(a, b, c)
    }
  }

  const parts: PlainMeshPart[] = []
  const shapeHashes: string[] = []
  const barkPart = buildCompactPart(
    mesh,
    woodTriangles,
    'tree-bark',
    'bark',
    'wood',
    'front',
    groundY,
  )
  if (barkPart) {
    parts.push(barkPart)
    shapeHashes.push(geometryBufferHash({ ...barkPart, colors: undefined }))
  }
  const foliagePart = buildCompactPart(
    mesh,
    foliageTriangles,
    'tree-foliage',
    'foliage',
    'foliage',
    'double',
    groundY,
  )
  if (foliagePart) {
    parts.push(foliagePart)
    shapeHashes.push(geometryBufferHash({ ...foliagePart, colors: undefined }))
  }

  const usedSlots = new Set(parts.map((part) => part.materialSlot))
  const materialSlots = treeMaterialSlots(node).filter((slot) => usedSlots.has(slot.slotId))

  return {
    parts,
    materialSlots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: 'tree',
      builderVersion: 1,
      detail: input.detail,
      geometry: shapeHashes,
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
