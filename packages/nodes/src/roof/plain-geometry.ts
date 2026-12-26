import {
  type AnyNode,
  type AnyNodeId,
  type GeometryContext,
  isNativeRoof,
  type RoofNode,
  type RoofSegmentNode,
} from '@pascal-app/core'
import type { JsonValue, PlainGeometryBuilder } from '@pascal-app/core/geometry'
import {
  generateMergedRoofGeometry,
  generateRoofSegmentGeometry,
  groupedGeometryToPlain,
  levelWallCladdingRef,
  levelWallFaceRef,
  type RoofCuts,
  resolveRoofCuts,
  roofMaterialSlots,
} from '@pascal-app/viewer/geometry'
import { roofAccessoryCuts } from '../shared/roof-accessory-cuts'

export type RoofGeometryDeps = {
  nodes: Record<string, JsonValue>
  cuts: RoofCuts
  framing?: boolean
  wallCladding?: string | null
  wallFace?: string | null
}

/** Resolve live nodes and plugin cuts before entering the worker-safe recipe. */
export function resolveRoofGeometryDependencies(
  node: RoofNode | RoofSegmentNode,
  ctx?: Partial<GeometryContext>,
): RoofGeometryDeps {
  const scene = ctx?.sceneNodes ?? {}
  const resolveNode = (id: string | null | undefined) =>
    id ? (scene[id as AnyNodeId] ?? ctx?.resolve?.<AnyNode>(id as AnyNodeId)) : undefined
  const roofCandidate = isNativeRoof(node) ? node : (ctx?.parent ?? resolveNode(node.parentId))
  const roof = isNativeRoof(roofCandidate) ? roofCandidate : undefined
  const nodes: Record<string, AnyNode> = { [node.id]: node }
  if (roof) nodes[roof.id] = roof
  const parentLevel = resolveNode(roof?.parentId)
  if (parentLevel) nodes[parentLevel.id] = parentLevel
  const addTree = (value: AnyNode) => {
    nodes[value.id] = value
    for (const id of 'children' in value ? value.children : []) {
      const child = resolveNode(id)
      if (child) nodes[child.id] = child
    }
  }
  if (parentLevel && 'children' in parentLevel && Array.isArray(parentLevel.children)) {
    for (const id of parentLevel.children) {
      const sibling = resolveNode(id)
      if (isNativeRoof(sibling)) addTree(sibling)
    }
  }
  for (const value of Object.values(scene))
    if (isNativeRoof(value) && value.parentId === roof?.parentId) addTree(value)
  if (roof) addTree(roof)
  for (const child of ctx?.children ?? []) addTree(child)
  for (const value of Object.values(nodes)) if (value.type === 'roof-segment') addTree(value)
  // The walls that fill a segment's own are the storey's, not the roof's.
  const cuts = resolveRoofCuts({ ...scene, ...nodes }, roof ?? node, roofAccessoryCuts)
  return {
    nodes: nodes as unknown as Record<string, JsonValue>,
    cuts,
    wallCladding: roof ? levelWallCladdingRef(scene, roof) : null,
    wallFace: roof ? levelWallFaceRef(scene, roof) : null,
  }
}

export const buildPlainRoofGeometry: PlainGeometryBuilder<RoofNode, RoofGeometryDeps> = (input) => {
  const nodes = input.deps.nodes as unknown as Record<string, AnyNode>
  const geometry = generateMergedRoofGeometry(
    input.node,
    nodes,
    input.deps.framing ?? false,
    input.deps.cuts,
  )
  try {
    return groupedGeometryToPlain(
      geometry,
      input,
      roofMaterialSlots(input.node, undefined, input.deps.wallCladding, input.deps.wallFace),
      () => ({ ifcRole: 'roof', surfaceRole: 'roof' }),
    )
  } finally {
    geometry.dispose()
  }
}

export const buildPlainRoofSegmentGeometry: PlainGeometryBuilder<
  RoofSegmentNode,
  RoofGeometryDeps
> = (input) => {
  const nodes = input.deps.nodes as unknown as Record<string, AnyNode>
  const parent = input.node.parentId ? nodes[input.node.parentId] : undefined
  const geometry = generateRoofSegmentGeometry(input.node, nodes, {
    framing: input.deps.framing,
    cuts: input.deps.cuts,
  })
  try {
    return groupedGeometryToPlain(
      geometry,
      input,
      roofMaterialSlots(
        input.node,
        isNativeRoof(parent) ? parent : undefined,
        input.deps.wallCladding,
        input.deps.wallFace,
      ),
      () => ({ ifcRole: 'roof', surfaceRole: 'roof' }),
    )
  } finally {
    geometry.dispose()
  }
}
