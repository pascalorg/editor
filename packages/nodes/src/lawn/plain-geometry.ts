import {
  type AnyNode,
  LAWN_TINT,
  LawnBuildError,
  type LawnNode,
  planLawn,
  sampleLawnStrokes,
  valueNoise3,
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
import { linearColor } from '../shared/foliage'
import { collectSiteLandscapeNodes } from '../shared/site-context'

export type LawnGeometryDeps = {
  readonly nodes?: Readonly<Record<string, JsonValue>>
}

export function resolveLawnGeometryDependenciesForNodes(
  node: LawnNode,
  nodes: Readonly<Record<string, AnyNode>>,
): LawnGeometryDeps {
  return {
    nodes: collectSiteLandscapeNodes(node, nodes) as unknown as Record<string, JsonValue>,
  }
}

export function lawnMaterialSlots(node: Pick<LawnNode, 'color'>): MaterialSlotDescriptor[] {
  return [
    {
      slotId: 'turf',
      surfaceRole: 'foliage',
      shader: 'standard',
      default: {
        color: node.color,
        roughness: 0.95,
        metalness: 0,
      },
    },
  ]
}

export const buildPlainLawnGeometry: PlainGeometryBuilder<LawnNode, LawnGeometryDeps> = (input) => {
  const { node } = input
  const sceneNodes = (input.deps?.nodes as Readonly<Record<string, AnyNode>> | undefined) ?? {
    [node.id]: node,
  }
  const slots = lawnMaterialSlots(node)
  const parts: PlainMeshPart[] = []
  const shapeHashes: string[] = []

  let plan: ReturnType<typeof planLawn> | null = null
  try {
    plan = planLawn(node, sceneNodes)
  } catch (error) {
    if (!(error instanceof LawnBuildError && error.code === 'lawn_empty')) {
      throw error
    }
  }

  if (plan && plan.triangles.length > 0) {
    const triCount = plan.triangles.length
    const vertexCount = triCount * 3
    const positions = new Float32Array(vertexCount * 3)
    const normals = new Float32Array(vertexCount * 3)
    const colors = new Float32Array(vertexCount * 3)
    const indices =
      vertexCount > 65535 ? new Uint32Array(vertexCount) : new Uint16Array(vertexCount)
    const [r, g, b] = linearColor(plan.node.color)
    const grass = [
      r * LAWN_TINT.ground[0],
      g * LAWN_TINT.ground[1],
      b * LAWN_TINT.ground[2],
    ] as const
    const soil = linearColor('#66513a')

    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity

    for (let index = 0; index < triCount; index += 1) {
      let [a, bPt, c] = plan.triangles[index]!
      const crossY = (bPt[2] - a[2]) * (c[0] - a[0]) - (bPt[0] - a[0]) * (c[2] - a[2])
      if (crossY < 0) [bPt, c] = [c, bPt]
      const nx = (bPt[1] - a[1]) * (c[2] - a[2]) - (bPt[2] - a[2]) * (c[1] - a[1])
      const ny = (bPt[2] - a[2]) * (c[0] - a[0]) - (bPt[0] - a[0]) * (c[2] - a[2])
      const nz = (bPt[0] - a[0]) * (c[1] - a[1]) - (bPt[1] - a[1]) * (c[0] - a[0])
      const len = Math.hypot(nx, ny, nz) || 1
      const unx = nx / len
      const uny = ny / len
      const unz = nz / len

      const corners = [a, bPt, c] as const
      for (let corner = 0; corner < 3; corner += 1) {
        const pt = corners[corner]!
        const out = index * 9 + corner * 3
        positions[out] = pt[0]
        positions[out + 1] = pt[1]
        positions[out + 2] = pt[2]
        if (pt[0] < minX) minX = pt[0]
        if (pt[1] < minY) minY = pt[1]
        if (pt[2] < minZ) minZ = pt[2]
        if (pt[0] > maxX) maxX = pt[0]
        if (pt[1] > maxY) maxY = pt[1]
        if (pt[2] > maxZ) maxZ = pt[2]

        normals[out] = unx
        normals[out + 1] = uny
        normals[out + 2] = unz

        const strokes = sampleLawnStrokes(plan.node.strokes, pt[0], pt[2])
        const coverage = strokes.coverage
        const broad = valueNoise3(plan.node.seed + 53, pt[0] / 4.5, 0, pt[2] / 4.5)
        const detail = valueNoise3(plan.node.seed + 57, pt[0] / 0.9, 0, pt[2] / 0.9)
        const swath =
          Math.sin(pt[0] * 1.45 + pt[2] * 0.38 + broad * 0.4 + (plan.node.seed % 97)) *
          (1 - plan.node.roughness) ** 2
        const tone =
          (0.83 + broad * 0.19 + detail * 0.08 + swath * 0.18) / (0.5 + strokes.height * 0.5)
        for (let channel = 0; channel < 3; channel += 1) {
          colors[out + channel] =
            soil[channel]! * (1 - coverage) * 0.84 + grass[channel]! * coverage * tone
        }
        indices[index * 3 + corner] = index * 3 + corner
      }
    }

    const part: PlainMeshPart = {
      partId: 'lawn-ground',
      name: 'lawn-ground',
      materialSlot: 'turf',
      surfaceRole: 'foliage',
      positions,
      normals,
      colors,
      indices,
      bounds: [minX, minY, minZ, maxX, maxY, maxZ],
      castShadow: false,
      receiveShadow: true,
      occluder: false,
      side: 'double',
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
      builderId: 'lawn',
      builderVersion: 1,
      detail: input.detail,
      geometry: shapeHashes,
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
