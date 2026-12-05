import {
  type AnyNode,
  type AnyNodeId,
  FENCE_SLOT_DEFAULTS,
  type FenceFeatureData,
  type FenceNode,
  type FenceSlotId,
  type FenceWithFeatures,
  fenceWithFeatures,
  findLevelAncestorId,
  floorConstructionLift,
  type GeometryContext,
  getFenceCenterlineFrameAt,
  getFenceCenterlineLength,
  getSlabSlopePlane,
  hasSlabSlope,
  levelBaseElevationAt,
  liftedManualSlab,
  type MaterialSchema,
  nodeRegistry,
  plateLevelContext,
  type SlabNode,
  sampleSlabSlopePlane,
} from '@pascal-app/core'
import {
  geometryBounds,
  geometryBufferHash,
  geometryHash,
  type JsonValue,
  type MaterialSlotDescriptor,
  type PlainGeometryBuilder,
  type PlainGeometryGroup,
  type PlainGeometryInput,
  type PlainGeometryResult,
  type PlainMeshPart,
} from '@pascal-app/core/geometry'
import { createNodeTopSurfaceHeightSampler } from '@pascal-app/viewer/geometry'
import { type BufferGeometry, Matrix4, Quaternion, Vector3 } from 'three'
import { copyPlainMeshPart } from '../shared/plain-geometry'
import { slabSupportHeightAt } from '../slab/support-height'
import {
  type FenceCornerNeighbors,
  type FenceGateLeafGeometry,
  generateFenceSlotGeometries,
} from './geometry-parts'
import {
  isValidSelectedNonSlabSurface,
  resolveFenceLiftElevation,
  resolveSelectedNonSlabFlatTop,
} from './lift'

export const FENCE_SLOT_ORDER: readonly FenceSlotId[] = ['posts', 'infill', 'base', 'rail']

export type FenceGeometryDeps = {
  mode?: 'body' | 'features'
  lift?: number
  features?: readonly JsonValue[]
  previewFeatures?: readonly JsonValue[]
  omittedPosts?: readonly ('start' | 'end')[]
  cornerNeighbors?: Partial<Record<'start' | 'end', JsonValue>>
  /** Relative support heights sampled evenly along t in [0, 1] for curved terrain-following fences. */
  terrainProfile?: readonly number[]
}

export type FenceLocalFrame = {
  originX: number
  originZ: number
  angle: number
  cos: number
  sin: number
  span: number
}

const yAxis = new Vector3(0, 1, 0)

export function getFenceLocalFrame(fence: Pick<FenceNode, 'start' | 'end'>): FenceLocalFrame {
  const originX = fence.start[0] ?? 0
  const originZ = fence.start[1] ?? 0
  const dx = (fence.end[0] ?? 0) - originX
  const dz = (fence.end[1] ?? 0) - originZ
  const span = Math.hypot(dx, dz)
  const angle = span > 1e-9 ? Math.atan2(dz, dx) : 0
  return {
    originX,
    originZ,
    angle,
    cos: Math.cos(angle),
    sin: Math.sin(angle),
    span,
  }
}

function snapZero(value: number): number {
  return Math.abs(value) < 1e-12 ? 0 : value
}

export function fencePointToLocal(
  frame: FenceLocalFrame,
  point: readonly [number, number],
): [number, number] {
  const rx = point[0] - frame.originX
  const rz = point[1] - frame.originZ
  return [snapZero(rx * frame.cos + rz * frame.sin), snapZero(-rx * frame.sin + rz * frame.cos)]
}

export function fenceVectorToLocal(
  frame: FenceLocalFrame,
  vector: readonly [number, number],
): [number, number] {
  return [
    snapZero(vector[0] * frame.cos + vector[1] * frame.sin),
    snapZero(-vector[0] * frame.sin + vector[1] * frame.cos),
  ]
}

export function rebaseFenceNodeToFrame<T extends FenceNode>(
  fence: T,
  frame: FenceLocalFrame,
  isPrimary = false,
): T {
  const start: [number, number] = isPrimary ? [0, 0] : fencePointToLocal(frame, fence.start)
  const end: [number, number] = isPrimary
    ? [snapZero(frame.span), 0]
    : fencePointToLocal(frame, fence.end)
  const path = fence.path?.map((point) => fencePointToLocal(frame, point))
  const tangents = fence.tangents?.map((tangent) =>
    tangent ? fenceVectorToLocal(frame, tangent) : null,
  )
  return {
    ...fence,
    start,
    end,
    ...(path ? { path } : {}),
    ...(tangents ? { tangents } : {}),
  }
}

export function fenceMeshParentMatrix(frame: FenceLocalFrame, lift: number): Matrix4 {
  return new Matrix4().compose(
    new Vector3(frame.originX, lift, frame.originZ),
    new Quaternion().setFromAxisAngle(yAxis, -frame.angle),
    new Vector3(1, 1, 1),
  )
}

function sanitizeLegacyFenceMaterial(
  material: MaterialSchema | undefined,
): MaterialSchema | undefined {
  if (!material) return undefined
  return {
    ...material,
    properties: {
      color: '#ffffff',
      roughness: 0.9,
      metalness: 0,
      side: 'front',
      ...material.properties,
      opacity: 1,
      transparent: false,
    },
  }
}

export function fenceMaterialSlots(
  node: Pick<FenceNode, 'slots' | 'material' | 'materialPreset'>,
): MaterialSlotDescriptor[] {
  const legacyMaterial = node.materialPreset
    ? undefined
    : sanitizeLegacyFenceMaterial(node.material)
  return FENCE_SLOT_ORDER.map((slotId) => ({
    slotId,
    shader: 'default',
    defaultRef: FENCE_SLOT_DEFAULTS[slotId],
    materialRef: node.slots?.[slotId],
    presetRef: node.materialPreset,
    material: legacyMaterial,
    surfaceRole: 'joinery',
    default: {
      color: FENCE_SLOT_DEFAULTS[slotId].startsWith('#') ? FENCE_SLOT_DEFAULTS[slotId] : '#ffffff',
      metalness: 0,
      roughness: 0.8,
    },
  }))
}

export function sharedFenceCorners(
  node: FenceNode,
  siblings: readonly AnyNode[],
): { omittedPosts: ('start' | 'end')[]; neighbors: FenceCornerNeighbors } {
  const omitted = new Set<'start' | 'end'>()
  const neighbors: FenceCornerNeighbors = {}
  for (const sibling of siblings) {
    if (sibling.type !== 'fence' || sibling.visible === false || sibling.id === node.id) continue
    for (const endpoint of ['start', 'end'] as const) {
      const point = node[endpoint]
      if (
        ![sibling.start, sibling.end].some(
          (other) => Math.hypot(point[0] - other[0], point[1] - other[1]) < 0.001,
        )
      ) {
        continue
      }
      if (
        sibling.height > node.height ||
        (sibling.height === node.height && sibling.id < node.id)
      ) {
        omitted.add(endpoint)
      }
      if (!neighbors[endpoint]) neighbors[endpoint] = sibling
    }
  }
  return { omittedPosts: [...omitted], neighbors }
}

function sampleTerrainProfile(
  node: FenceNode,
  supportAt: (x: number, z: number) => number,
  sampledStart: number,
): number[] | undefined {
  const length = Math.max(getFenceCenterlineLength(node), 0.01)
  const count = Math.min(512, Math.max(2, Math.ceil(length / 0.06)))
  const samples = new Array<number>(count + 1)
  let nonZero = false
  for (let i = 0; i <= count; i += 1) {
    const pt = getFenceCenterlineFrameAt(node, i / count).point
    const rel = supportAt(pt.x, pt.y) - sampledStart
    const value = Math.abs(rel) < 1e-7 ? 0 : rel
    if (value !== 0) nonZero = true
    samples[i] = value
  }
  return nonZero ? samples : undefined
}

export function createTerrainHeightLookup(
  localFence: FenceNode,
  profile: readonly number[],
): (x: number, z: number) => number {
  const count = profile.length - 1
  if (count <= 0) return () => profile[0] ?? 0
  const points = Array.from(
    { length: count + 1 },
    (_, index) => getFenceCenterlineFrameAt(localFence, index / count).point,
  )
  return (x: number, z: number) => {
    let bestT = 0
    let bestDistSq = Number.POSITIVE_INFINITY
    for (let index = 1; index <= count; index += 1) {
      const prev = points[index - 1]!
      const next = points[index]!
      const dx = next.x - prev.x
      const dz = next.y - prev.y
      const lenSq = dx * dx + dz * dz
      const frac =
        lenSq > 1e-8 ? Math.max(0, Math.min(1, ((x - prev.x) * dx + (z - prev.y) * dz) / lenSq)) : 0
      const px = prev.x + dx * frac
      const pz = prev.y + dz * frac
      const distSq = (x - px) ** 2 + (z - pz) ** 2
      if (distSq < bestDistSq) {
        bestDistSq = distSq
        bestT = (index - 1 + frac) / count
      }
    }
    const scaled = bestT * count
    const lo = Math.min(count, Math.max(0, Math.floor(scaled)))
    const hi = Math.min(count, lo + 1)
    const a = profile[lo]!
    const b = profile[hi]!
    // Keep abrupt step transitions (>= 0.12m) crisp rather than smearing across the edge.
    if (Math.abs(b - a) >= 0.12) return scaled - lo < 0.5 ? a : b
    return a + (b - a) * (scaled - lo)
  }
}

/**
 * The fence's building as the height of a surface it stands on reads it: every storey and what
 * stands on it, beside the fence's own storey. A ceiling's height is bound by the floor of the
 * storey above, which the fence's storey alone does not hold. `from` is the fence's parent (its
 * level) or, for a gate or opening drawn on its own, the fence.
 */
export function buildingScene(
  from: AnyNode | null,
  resolve: GeometryContext['resolve'],
  storey: Record<string, AnyNode>,
): Record<string, AnyNode> {
  const nodes = { ...storey }
  // At most two links up (fence → level → building), so a malformed cycle cannot hang a rebuild.
  let building = from
  for (let hops = 0; building && building.type !== 'building' && hops < 2; hops++)
    building = building.parentId ? (resolve(building.parentId as AnyNodeId) ?? null) : null
  if (building?.type !== 'building') return nodes
  for (const levelId of building.children) {
    const other = resolve(levelId as AnyNodeId)
    if (other?.type !== 'level') continue
    nodes[other.id] = other
    for (const childId of other.children) {
      const child = resolve(childId as AnyNodeId)
      if (child) nodes[child.id] = child
    }
  }
  return nodes
}

export function resolveFenceGeometryDependencies(
  node: FenceWithFeatures,
  ctx?: GeometryContext,
  mode: 'body' | 'features' = 'body',
): FenceGeometryDeps {
  const previewFeatures = mode === 'body' ? (node.features ?? []) : []
  const withFeatures = mode === 'body' ? fenceWithFeatures(node, ctx?.children ?? []) : node
  const nodes =
    ctx?.sceneNodes ?? (ctx ? (plateLevelContext(ctx.parent, ctx.resolve).nodes ?? {}) : {})
  const constructionLift = floorConstructionLift(nodes, withFeatures)
  const startGround = (ctx?.levelBaseAt?.(node.start[0], node.start[1]) ?? 0) + constructionLift
  const selectedMode = node.surfaceMode === 'selected'
  const surfaceId =
    !node.supportSlabId || selectedMode
      ? (node.supportSurfaceNodeId as AnyNodeId | undefined)
      : undefined
  const surfaceAt = surfaceId
    ? (x: number, z: number) => ctx?.surfaceHeightAt?.(surfaceId, x, z) ?? null
    : undefined
  const startSurface = surfaceAt?.(node.start[0], node.start[1]) ?? null
  const startBase = startSurface ?? startGround
  const followsTerrain = (node.path?.length ?? 0) >= 2 || Math.abs(node.curveOffset ?? 0) > 1e-4
  const chosenHost = selectedMode ? (node.supportSurfaceNodeId as AnyNodeId | undefined) : undefined
  const primarySlabId = selectedMode
    ? (node.supportSurfaceNodeId ?? node.supportSlabId)
    : (node.supportSlabId ?? node.supportSurfaceNodeId)
  let rawHostSlab = primarySlabId && ctx ? ctx.resolve(primarySlabId as AnyNodeId) : undefined
  const hasSelectedNonSlabSurface = isValidSelectedNonSlabSurface(
    node,
    rawHostSlab,
    startSurface !== null,
  )
  if (
    selectedMode &&
    !hasSelectedNonSlabSurface &&
    (rawHostSlab?.type !== 'slab' || (rawHostSlab.parentId ?? null) !== (node.parentId ?? null)) &&
    node.supportSlabId &&
    node.supportSlabId !== primarySlabId &&
    ctx
  ) {
    rawHostSlab = ctx.resolve(node.supportSlabId as AnyNodeId)
  }
  const surfaceNodes =
    surfaceId && ctx ? (ctx.sceneNodes ?? buildingScene(ctx.parent, ctx.resolve, nodes)) : nodes
  const selectedFlatTop = hasSelectedNonSlabSurface
    ? resolveSelectedNonSlabFlatTop(rawHostSlab, nodes, surfaceNodes)
    : null
  const slopedHostSlab =
    rawHostSlab?.type === 'slab' &&
    (rawHostSlab.parentId ?? null) === (node.parentId ?? null) &&
    hasSlabSlope(rawHostSlab as SlabNode)
      ? liftedManualSlab(nodes, rawHostSlab as SlabNode)
      : null
  const sampledSupport = slopedHostSlab
    ? (() => {
        const plane = getSlabSlopePlane(slopedHostSlab)
        return (x: number, z: number) => sampleSlabSlopePlane(plane, x, z)
      })()
    : followsTerrain && hasSelectedNonSlabSurface
      ? (x: number, z: number) => {
          const direct = surfaceAt?.(x, z)
          if (typeof direct === 'number' && Number.isFinite(direct)) return direct
          if (selectedFlatTop !== null) return selectedFlatTop
          const fallbackGround = ctx?.levelBaseAt
            ? ctx.levelBaseAt(x, z) + constructionLift
            : startGround
          const viaScene = ctx?.supportHeightAt?.(x, z, chosenHost)
          return typeof viaScene === 'number' && Number.isFinite(viaScene)
            ? Math.max(viaScene, fallbackGround)
            : fallbackGround
        }
      : followsTerrain && !node.supportSlabId && ctx?.supportHeightAt
        ? (x: number, z: number) =>
            Math.max(
              ctx.supportHeightAt!(x, z, chosenHost),
              (ctx.levelBaseAt?.(x, z) ?? 0) + constructionLift,
            )
        : undefined
  const levelHeight =
    node.surfaceMode === 'level' ? sampledSupport?.(node.start[0], node.start[1]) : undefined
  const supportAt = levelHeight !== undefined ? () => levelHeight : sampledSupport
  const sampledStart = supportAt?.(node.start[0], node.start[1]) ?? startBase
  const baseLift = ctx
    ? resolveFenceLiftElevation(
        withFeatures,
        (id) => {
          const host = ctx.resolve(id as AnyNodeId)
          return host?.type === 'slab' ? liftedManualSlab(nodes, host) : host
        },
        startGround,
        nodes,
        surfaceNodes,
      )
    : 0
  const lift = supportAt
    ? sampledStart + (node.supportOffset ?? 0)
    : startSurface !== null && (!node.supportSlabId || hasSelectedNonSlabSurface)
      ? startSurface + (node.supportOffset ?? 0)
      : baseLift
  const corners =
    mode === 'body' && ctx ? sharedFenceCorners(withFeatures, ctx.siblings) : undefined
  const terrainProfile =
    supportAt && levelHeight === undefined
      ? sampleTerrainProfile(withFeatures, supportAt, sampledStart)
      : undefined

  return {
    mode,
    lift,
    features: (withFeatures.features ?? []) as unknown as JsonValue[],
    ...(previewFeatures.length > 0
      ? { previewFeatures: previewFeatures as unknown as JsonValue[] }
      : {}),
    ...(corners && corners.omittedPosts.length > 0 ? { omittedPosts: corners.omittedPosts } : {}),
    ...(corners && (corners.neighbors.start || corners.neighbors.end)
      ? {
          cornerNeighbors: corners.neighbors as unknown as Partial<
            Record<'start' | 'end', JsonValue>
          >,
        }
      : {}),
    ...(terrainProfile ? { terrainProfile } : {}),
  }
}

export function createHeadlessFenceContext(
  node: FenceWithFeatures,
  rawNodes: Readonly<Record<string, AnyNode | undefined>>,
): GeometryContext {
  const nodes = rawNodes as Record<AnyNodeId, AnyNode>
  const resolve = <N = AnyNode>(id: AnyNodeId) => rawNodes[id] as N | undefined
  const parent = node.parentId ? (rawNodes[node.parentId] ?? null) : null
  const childIds = node.children ?? []
  const children =
    childIds.length > 0
      ? (childIds.map((id) => rawNodes[id]).filter(Boolean) as AnyNode[])
      : Object.values(rawNodes).filter(
          (candidate): candidate is AnyNode =>
            candidate !== undefined && candidate.parentId === node.id,
        )
  const parentChildIds = (parent as { children?: readonly string[] } | null)?.children
  const siblings =
    Array.isArray(parentChildIds) && parentChildIds.length > 0
      ? (parentChildIds
          .filter((id) => id !== node.id)
          .map((id) => rawNodes[id])
          .filter(
            (candidate): candidate is AnyNode =>
              candidate !== undefined && candidate.type === node.type,
          ) as AnyNode[])
      : Object.values(rawNodes).filter(
          (candidate): candidate is AnyNode =>
            candidate !== undefined &&
            candidate.id !== node.id &&
            candidate.parentId === node.parentId &&
            candidate.type === node.type,
        )
  const levelId = (findLevelAncestorId(node.id as AnyNodeId, nodes) ??
    (node.parentId
      ? findLevelAncestorId(node.parentId as AnyNodeId, nodes)
      : null)) as AnyNodeId | null
  const levelBaseAt = (x: number, z: number) =>
    levelId ? levelBaseElevationAt(nodes, levelId, x, z) : 0

  const surfaceSamplers = new Map<AnyNodeId, ((x: number, z: number) => number | null) | null>()
  const surfaceHeightAt = (hostId: AnyNodeId, x: number, z: number): number | null => {
    if (!levelId) return null
    if (!surfaceSamplers.has(hostId)) {
      const rendered = createNodeTopSurfaceHeightSampler(hostId, levelId)
      if (rendered) {
        surfaceSamplers.set(hostId, rendered)
      } else {
        const candidate = rawNodes[hostId]
        const onLevel =
          candidate &&
          candidate.visible !== false &&
          findLevelAncestorId(candidate.id as AnyNodeId, nodes) === levelId
        if (!onLevel) {
          surfaceSamplers.set(hostId, null)
        } else {
          const topSupport = nodeRegistry.get(candidate.type)?.capabilities.surfaces?.top
            ?.supportHeight
          if (topSupport) {
            surfaceSamplers.set(hostId, (sx, sz) => topSupport(candidate, sx, sz, { nodes }))
          } else if (candidate.type === 'slab') {
            surfaceSamplers.set(hostId, (sx, sz) => slabSupportHeightAt(candidate, sx, sz, nodes))
          } else {
            surfaceSamplers.set(hostId, null)
          }
        }
      }
    }
    return surfaceSamplers.get(hostId)?.(x, z) ?? null
  }

  const supportSamplers = new Map<string, (x: number, z: number) => number>()
  const supportHeightAt = (x: number, z: number, selectedHostId?: AnyNodeId): number => {
    if (!levelId) return levelBaseAt(x, z)
    const key = selectedHostId ?? 'auto'
    let sampler = supportSamplers.get(key)
    if (!sampler) {
      const supports = Object.values(rawNodes)
        .filter((candidate): candidate is AnyNode => {
          if (!candidate || candidate.visible === false) return false
          if (selectedHostId && candidate.id !== selectedHostId) return false
          if (findLevelAncestorId(candidate.id as AnyNodeId, nodes) !== levelId) return false
          return (
            candidate.type === 'slab' ||
            !!nodeRegistry.get(candidate.type)?.capabilities.surfaces?.top
          )
        })
        .map((candidate) => {
          const topSupport = nodeRegistry.get(candidate.type)?.capabilities.surfaces?.top
            ?.supportHeight
          const resolveDataHeight = topSupport
            ? (sx: number, sz: number) => topSupport(candidate, sx, sz, { nodes })
            : candidate.type === 'slab'
              ? (sx: number, sz: number) => slabSupportHeightAt(candidate, sx, sz, nodes)
              : null
          const sampleRenderedHeight = resolveDataHeight
            ? null
            : createNodeTopSurfaceHeightSampler(candidate.id as AnyNodeId, levelId)
          return { resolveDataHeight, sampleRenderedHeight }
        })
      sampler = (sx, sz) => {
        let height = levelBaseElevationAt(nodes, levelId, sx, sz)
        for (const support of supports) {
          const top = support.resolveDataHeight
            ? support.resolveDataHeight(sx, sz)
            : (support.sampleRenderedHeight?.(sx, sz) ?? null)
          if (top !== null) height = Math.max(height, top)
        }
        return height
      }
      supportSamplers.set(key, sampler)
    }
    return sampler(x, z)
  }

  return {
    resolve,
    parent,
    children,
    siblings,
    levelBaseAt,
    surfaceHeightAt,
    supportHeightAt,
    sceneNodes: nodes,
  }
}

export function resolveFenceGeometryDependenciesForNodes(
  node: FenceWithFeatures,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  mode: 'body' | 'features' = 'body',
): FenceGeometryDeps {
  return resolveFenceGeometryDependencies(node, createHeadlessFenceContext(node, nodes), mode)
}

function quantize(value: number): number {
  const rounded = Math.round(value * 1e6)
  return rounded === 0 ? 0 : rounded
}

function appendFencePass(args: {
  fence: FenceWithFeatures
  frame: FenceLocalFrame
  meshParentId: string
  meshParentMatrix: Matrix4
  mode: 'body' | 'features'
  omittedPosts?: ReadonlySet<'start' | 'end'>
  cornerNeighbors?: FenceCornerNeighbors
  heightAt?: (x: number, z: number) => number
  idPrefix: string
  groups: PlainGeometryGroup[]
  parts: PlainMeshPart[]
  shapeEntries: JsonValue[]
}) {
  const {
    fence,
    frame,
    meshParentId,
    meshParentMatrix,
    mode,
    omittedPosts,
    cornerNeighbors,
    heightAt,
    idPrefix,
    groups,
    parts,
    shapeEntries,
  } = args

  const localFence = rebaseFenceNodeToFrame(fence, frame, true)
  const localNeighbors: FenceCornerNeighbors | undefined = cornerNeighbors
    ? {
        ...(cornerNeighbors.start
          ? { start: rebaseFenceNodeToFrame(cornerNeighbors.start, frame) }
          : {}),
        ...(cornerNeighbors.end ? { end: rebaseFenceNodeToFrame(cornerNeighbors.end, frame) } : {}),
      }
    : undefined

  const gateLeaves: FenceGateLeafGeometry[] = []
  const geometries = generateFenceSlotGeometries(
    localFence,
    heightAt,
    mode,
    omittedPosts,
    localNeighbors,
    mode === 'features' ? gateLeaves : undefined,
  )

  const geometriesToDispose: BufferGeometry[] = [
    ...Object.values(geometries),
    ...gateLeaves.map((leaf) => leaf.geometry),
  ]

  try {
    for (const slotId of FENCE_SLOT_ORDER) {
      const geometry = geometries[slotId]
      if (!geometry.getAttribute('position')?.count) continue
      if (!geometry.getAttribute('normal')) geometry.computeVertexNormals()
      const part = copyPlainMeshPart(geometry, `${idPrefix}${slotId}`, slotId, meshParentMatrix)
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: `${idPrefix}${slotId}`,
        parentId: meshParentId,
        metadata: { slotId },
        surfaceRole: 'joinery',
        ifcRole: 'IfcRailing',
        castShadow: true,
        receiveShadow: true,
        occluder: true,
      })
      shapeEntries.push({
        kind: 'slot',
        slotId,
        buffers: part.bufferHash,
      })
    }

    for (const [leafIndex, leaf] of gateLeaves.entries()) {
      if (!leaf.geometry.getAttribute('position')?.count) continue
      if (!leaf.geometry.getAttribute('normal')) leaf.geometry.computeVertexNormals()
      const pivotId = `${idPrefix}gate-pivot-${leafIndex}`
      const pivotLocalMatrix = new Matrix4().compose(
        new Vector3(leaf.hinge.x, 0, leaf.hinge.z),
        new Quaternion().setFromAxisAngle(yAxis, leaf.rotationY),
        new Vector3(1, 1, 1),
      )
      groups.push({
        id: pivotId,
        parentId: meshParentId,
        name: pivotId,
        matrix: [...pivotLocalMatrix.elements],
        rotation: [0, leaf.rotationY, 0],
        metadata: { pascalFenceGateLeaf: { openRotationY: leaf.openRotationY } },
        visible: true,
      })
      const offsetMatrix = new Matrix4().makeTranslation(-leaf.hinge.x, 0, -leaf.hinge.z)
      const leafWorldMatrix = new Matrix4()
        .multiplyMatrices(meshParentMatrix, pivotLocalMatrix)
        .multiply(offsetMatrix)
      const part = copyPlainMeshPart(
        leaf.geometry,
        `${idPrefix}gate-leaf-${leafIndex}`,
        'infill',
        leafWorldMatrix,
      )
      part.bufferHash = geometryBufferHash(part)
      parts.push({
        ...part,
        name: `${idPrefix}gate-leaf-${leafIndex}`,
        parentId: pivotId,
        metadata: { slotId: 'infill' },
        surfaceRole: 'joinery',
        ifcRole: 'IfcRailing',
        castShadow: true,
        receiveShadow: true,
        occluder: true,
      })
      shapeEntries.push({
        kind: 'gate-leaf',
        hinge: [quantize(leaf.hinge.x), quantize(leaf.hinge.z)],
        rotationY: quantize(leaf.rotationY),
        openRotationY: quantize(leaf.openRotationY),
        buffers: part.bufferHash,
      })
    }
  } finally {
    for (const geometry of geometriesToDispose) geometry.dispose()
  }
}

export const buildPlainFenceGeometry: PlainGeometryBuilder<FenceWithFeatures, FenceGeometryDeps> = (
  input: PlainGeometryInput<FenceWithFeatures, FenceGeometryDeps>,
): PlainGeometryResult => {
  const mode = input.deps?.mode ?? 'body'
  const lift = input.deps?.lift ?? 0
  const features = (input.deps?.features ?? input.node.features ?? []) as FenceFeatureData[]
  const previewFeatures = (input.deps?.previewFeatures ?? []) as FenceFeatureData[]
  const fence: FenceWithFeatures = { ...input.node, features }

  const frame = getFenceLocalFrame(fence)
  const meshParentMatrix = fenceMeshParentMatrix(frame, lift)
  const slots = fenceMaterialSlots(fence)

  const rootId = 'fence-root'
  const meshParentId = 'fence-mesh-parent'
  const groups: PlainGeometryGroup[] = [
    {
      id: rootId,
      name: rootId,
      matrix: [...new Matrix4().elements],
      visible: true,
    },
    {
      id: meshParentId,
      parentId: rootId,
      name: meshParentId,
      matrix: [...meshParentMatrix.elements],
      rotation: [0, -frame.angle, 0],
      visible: true,
    },
  ]

  const parts: PlainMeshPart[] = []
  const shapeEntries: JsonValue[] = []
  const localFence = rebaseFenceNodeToFrame(fence, frame, true)
  const heightAt =
    input.deps?.terrainProfile && input.deps.terrainProfile.length > 0
      ? createTerrainHeightLookup(localFence, input.deps.terrainProfile)
      : undefined
  const omittedPosts = input.deps?.omittedPosts?.length
    ? new Set<'start' | 'end'>(input.deps.omittedPosts)
    : undefined
  const cornerNeighbors = input.deps?.cornerNeighbors as FenceCornerNeighbors | undefined

  appendFencePass({
    fence,
    frame,
    meshParentId,
    meshParentMatrix,
    mode,
    omittedPosts,
    cornerNeighbors,
    heightAt,
    idPrefix: '',
    groups,
    parts,
    shapeEntries,
  })

  if (mode === 'body' && previewFeatures.length > 0) {
    const previewRootId = 'fence-preview-root'
    const previewMeshParentId = 'fence-preview-mesh-parent'
    groups.push(
      {
        id: previewRootId,
        parentId: rootId,
        name: previewRootId,
        matrix: [...new Matrix4().elements],
        visible: true,
      },
      {
        id: previewMeshParentId,
        parentId: previewRootId,
        name: previewMeshParentId,
        matrix: [...meshParentMatrix.elements],
        rotation: [0, -frame.angle, 0],
        visible: true,
      },
    )
    appendFencePass({
      fence: { ...fence, features: previewFeatures },
      frame,
      meshParentId: previewMeshParentId,
      meshParentMatrix,
      mode: 'features',
      heightAt,
      idPrefix: 'preview-',
      groups,
      parts,
      shapeEntries,
    })
  }

  return {
    parts,
    groups,
    materialSlots: slots,
    bounds: geometryBounds(parts),
    // Root placement (start, angle, lift) and appearance (slots/material/materialPreset)
    // are intentionally excluded so identical fences share buffers and hashes.
    geometryHash: geometryHash({
      builderId: 'fence',
      builderVersion: 1,
      detail: input.detail,
      geometry: { mode, entries: shapeEntries },
    }),
    detail: input.detail,
    depsVersion: input.depsVersion,
    previewGeneration: input.previewGeneration,
  }
}
