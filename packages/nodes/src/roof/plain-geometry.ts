import {
  type AnyNode,
  type AnyNodeId,
  type GeometryContext,
  isNativeDoor,
  isNativeRoof,
  isNativeWindow,
  nodeRegistry,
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
  roofMaterialSlots,
} from '@pascal-app/viewer/geometry'
import { buildDormerRoofCut } from '../dormer/csg-geometry'
import { buildRoofWallOpeningCut } from '../shared/roof-wall-opening-cut'
import { buildSkylightRoofCut } from '../skylight/roof-cut'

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
  const cuts: RoofCuts = {}
  for (const segment of Object.values(nodes)) {
    if (segment.type !== 'roof-segment') continue
    for (const id of segment.children ?? []) {
      const child = nodes[id]
      if (!child || child.metadata?.isTransient) continue
      const registered = nodeRegistry.forNode(child)?.capabilities.roofAccessory
      const geometry = registered?.buildCut
        ? registered.buildCut(child, segment)
        : child.type === 'skylight'
          ? buildSkylightRoofCut(child, segment)
          : child.type === 'dormer'
            ? buildDormerRoofCut(child)
            : isNativeWindow(child) || isNativeDoor(child)
              ? buildRoofWallOpeningCut(child, segment)
              : null
      if (!geometry) continue
      const position = geometry.getAttribute('position')
      cuts[segment.id] ??= []
      cuts[segment.id]!.push({
        positions: Array.from({ length: position.count * 3 }, (_, i) =>
          position.getComponent(Math.floor(i / 3), i % 3),
        ),
        indices: geometry.index ? Array.from(geometry.index.array) : undefined,
        scope:
          registered?.cutScope ?? (isNativeWindow(child) || isNativeDoor(child) ? 'wall' : 'all'),
      })
      geometry.dispose()
    }
  }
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
