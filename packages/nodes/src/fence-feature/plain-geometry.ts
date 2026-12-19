import {
  type AnyNode,
  type AnyNodeId,
  type FenceFeatureData,
  type FenceFeatureNode,
  type FenceNode,
  type FenceWithFeatures,
  fenceFeatureData,
  type GeometryContext,
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
  getFenceGateLeaves,
  isFenceFeatureNode,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import { BoxGeometry, Matrix4, Quaternion, Vector3 } from 'three'
import { getFenceFeatureDimensions, getFenceGateSlideClearance } from '../fence/geometry-parts'
import {
  buildPlainFenceGeometry,
  createHeadlessFenceContext,
  type FenceGeometryDeps,
  fenceMeshParentMatrix,
  getFenceLocalFrame,
  rebaseFenceNodeToFrame,
  resolveFenceGeometryDependencies,
} from '../fence/plain-geometry'
import { copyPlainMeshPart } from '../shared/plain-geometry'

export type FenceFeatureGeometryDeps = {
  host?: JsonValue
  /** The host fence's other gates and openings: a sliding gate parks its leaves clear of them. */
  neighbors?: JsonValue[]
  fenceDeps?: FenceGeometryDeps
  pickSupport?: number
}

const yAxis = new Vector3(0, 1, 0)

const PICK_SLOT: MaterialSlotDescriptor = {
  slotId: 'fence-feature-pick',
  shader: 'basic',
  parameters: { visible: false },
}

export function resolveFenceFeatureGeometryDependencies(
  node: FenceFeatureNode,
  ctx?: GeometryContext,
): FenceFeatureGeometryDeps {
  const host = ctx?.parent
  if (host?.type !== 'fence') return {}
  const hostWithFeature = { ...host, features: [fenceFeatureData(node)] }
  const fenceDeps = resolveFenceGeometryDependencies(hostWithFeature, ctx, 'features')
  const length = Math.max(getFenceCenterlineLength(host), 0.001)
  const startT = (node.center - node.width / 2) / length
  const endT = (node.center + node.width / 2) / length
  const a = getFenceCenterlineFrameAt(host, startT).point
  const b = getFenceCenterlineFrameAt(host, endT).point
  const followsSurface = (host.path?.length ?? 0) >= 2 || Math.abs(host.curveOffset ?? 0) > 1e-4
  const selectedHost =
    host.surfaceMode === 'selected'
      ? ((host.supportSurfaceNodeId ?? host.supportSlabId) as AnyNodeId | undefined)
      : undefined
  const relativeHeight = (x: number, z: number) =>
    followsSurface && host.surfaceMode !== 'level'
      ? (ctx?.supportHeightAt?.(x, z, selectedHost) ?? 0) -
        (ctx?.supportHeightAt?.(...host.start, selectedHost) ?? 0)
      : 0
  const pickSupport = Math.max(relativeHeight(a.x, a.y), relativeHeight(b.x, b.y))
  const neighbors = (host.children ?? [])
    .map((id) => ctx?.resolve(id as AnyNodeId))
    .filter(isFenceFeatureNode)
    .filter((other) => other.id !== node.id && other.visible !== false)
    .map(fenceFeatureData)
  return {
    host: host as unknown as JsonValue,
    ...(neighbors.length > 0 && { neighbors: neighbors as unknown as JsonValue[] }),
    fenceDeps,
    pickSupport,
  }
}

export function resolveFenceFeatureGeometryDependenciesForNodes(
  node: FenceFeatureNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): FenceFeatureGeometryDeps {
  const host = node.parentId ? nodes[node.parentId] : undefined
  if (host?.type !== 'fence') return {}
  return resolveFenceFeatureGeometryDependencies(node, {
    ...createHeadlessFenceContext(host, nodes),
    parent: host,
  })
}

function quantize(value: number): number {
  const rounded = Math.round(value * 1e6)
  return rounded === 0 ? 0 : rounded
}

export const buildPlainFenceFeatureGeometry: PlainGeometryBuilder<
  FenceFeatureNode,
  FenceFeatureGeometryDeps
> = (input): PlainGeometryResult => {
  const host = input.deps?.host as FenceNode | undefined
  if (host?.type !== 'fence') {
    return {
      parts: [],
      materialSlots: [],
      bounds: [0, 0, 0, 0, 0, 0],
      geometryHash: geometryHash({
        builderId: input.node.type,
        builderVersion: 1,
        detail: input.detail,
        geometry: [],
      }),
      detail: input.detail,
      depsVersion: input.depsVersion,
      previewGeneration: input.previewGeneration,
    }
  }

  const featureData = fenceFeatureData(input.node)
  const neighborFeatures = (input.deps?.neighbors ?? []) as unknown as FenceFeatureData[]
  const hostWithNeighbors: FenceWithFeatures = { ...host, neighborFeatures }
  const baseResult = buildPlainFenceGeometry({
    node: { ...hostWithNeighbors, features: [featureData] },
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
    deps: {
      ...(input.deps?.fenceDeps ?? {}),
      mode: 'features',
      features: [featureData as unknown as JsonValue],
    },
  })

  const frame = getFenceLocalFrame(host)
  const localHost = rebaseFenceNodeToFrame(hostWithNeighbors, frame, true)
  const lift = input.deps?.fenceDeps?.lift ?? 0
  const meshParentMatrix = fenceMeshParentMatrix(frame, lift)
  const meshParentId = baseResult.groups?.[1]?.id ?? 'fence-mesh-parent'

  const length = Math.max(getFenceCenterlineLength(localHost), 0.001)
  const resolvedFeature = {
    ...featureData,
    startT: (input.node.center - input.node.width / 2) / length,
    endT: (input.node.center + input.node.width / 2) / length,
    centerT: input.node.center / length,
  }
  const a = getFenceCenterlineFrameAt(localHost, resolvedFeature.startT).point
  const b = getFenceCenterlineFrameAt(localHost, resolvedFeature.endT).point
  const support = input.deps?.pickSupport ?? 0
  const dimensions = getFenceFeatureDimensions(localHost, featureData)
  const bottom = Math.min(dimensions.bottom, dimensions.postBottom)
  const height =
    Math.max(dimensions.bottom + dimensions.height, dimensions.postBottom + dimensions.postHeight) -
    bottom
  const spans =
    input.node.type === 'fence-gate'
      ? getFenceGateLeaves(
          localHost,
          resolvedFeature,
          resolvedFeature.operation === 'slide'
            ? getFenceGateSlideClearance(localHost, featureData)
            : undefined,
        ).map((leaf) => ({
          a: leaf.hinge,
          b: leaf.end,
        }))
      : [{ a, b }]

  const parts = [...baseResult.parts]
  const pickShapeEntries: JsonValue[] = []
  for (const [index, span] of spans.entries()) {
    const spanWidth = Math.hypot(span.b.x - span.a.x, span.b.y - span.a.y)
    const spanDepth = Math.max(host.thickness, 0.12)
    const box = new BoxGeometry(spanWidth, height, spanDepth)
    try {
      const pickLocalMatrix = new Matrix4().compose(
        new Vector3(
          (span.a.x + span.b.x) / 2,
          support + bottom + height / 2,
          (span.a.y + span.b.y) / 2,
        ),
        new Quaternion().setFromAxisAngle(
          yAxis,
          -Math.atan2(span.b.y - span.a.y, span.b.x - span.a.x),
        ),
        new Vector3(1, 1, 1),
      )
      const pickWorldMatrix = new Matrix4().multiplyMatrices(meshParentMatrix, pickLocalMatrix)
      const part = copyPlainMeshPart(box, `pick-${index}`, PICK_SLOT.slotId, pickWorldMatrix)
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: `pick-${index}`,
        parentId: meshParentId,
        side: 'double',
        metadata: { pascalExport: 'strip' },
        occluder: false,
      })
      pickShapeEntries.push({
        w: quantize(spanWidth),
        h: quantize(height),
        d: quantize(spanDepth),
        center: [
          quantize((span.a.x + span.b.x) / 2),
          quantize(support + bottom + height / 2),
          quantize((span.a.y + span.b.y) / 2),
        ],
        yaw: quantize(-Math.atan2(span.b.y - span.a.y, span.b.x - span.a.x)),
      })
    } finally {
      box.dispose()
    }
  }

  const materialSlots =
    spans.length > 0 ? [...baseResult.materialSlots, PICK_SLOT] : baseResult.materialSlots

  return {
    ...baseResult,
    parts,
    materialSlots,
    bounds: geometryBounds(parts),
    geometryHash: geometryHash({
      builderId: input.node.type,
      builderVersion: 1,
      detail: input.detail,
      geometry: {
        base: baseResult.geometryHash,
        picks: pickShapeEntries,
      },
    }),
  }
}
