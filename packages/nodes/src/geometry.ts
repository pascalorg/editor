import {
  type AnyNode,
  type AnyNodeId,
  type GeometryContext,
  hasSegmentMaterialOverride,
  isIndependentRoofSegment,
  isScriptedNode,
} from '@pascal-app/core'
import {
  createPlainGeometryRegistry,
  geometryBounds,
  type PlainGeometryRegistry,
  type PlainGeometryResult,
} from '@pascal-app/core/geometry'
import { Euler, Matrix4, Quaternion, Vector3 } from 'three'
import { buildPlainBeamGeometry } from './beam/plain-geometry'
import { buildPlainBlockGeometry } from './block/plain-geometry'
import { buildPlainCabinetGeometry } from './cabinet/plain-geometry'
import { buildPlainDuctFittingGeometry } from './duct-fitting/plain-geometry'
import { buildPlainDuctSegmentGeometry } from './duct-segment/plain-geometry'
import { buildPlainDuctTerminalGeometry } from './duct-terminal/plain-geometry'
import { buildPlainHvacEquipmentGeometry } from './hvac-equipment/plain-geometry'
import { buildPlainImportedMeshGeometry } from './imported-mesh/plain-geometry'
import { buildPlainLinesetGeometry } from './lineset/plain-geometry'
import { buildPlainLiquidLineGeometry } from './liquid-line/plain-geometry'
import { buildPlainPipeFittingGeometry } from './pipe-fitting/plain-geometry'
import { buildPlainPipeSegmentGeometry } from './pipe-segment/plain-geometry'
import { buildPlainPipeTrapGeometry } from './pipe-trap/plain-geometry'
import { buildPlainProceduralGeometry } from './procedural-item/plain-geometry'
import {
  buildPlainRoofGeometry,
  buildPlainRoofSegmentGeometry,
  resolveRoofGeometryDependencies,
} from './roof/plain-geometry'
import { resolveRecipeDependencies } from './shared/recipe-dependencies'
import { buildPlainShelfGeometry } from './shelf/plain-geometry'
import { buildPlainStairGeometry, buildPlainStairSegmentGeometry } from './stair/plain-geometry'

export { type BeamGeometryDeps, buildPlainBeamGeometry } from './beam/plain-geometry'
export { buildPlainBlockGeometry } from './block/plain-geometry'
export { buildPlainCabinetGeometry } from './cabinet/plain-geometry'
export { buildPlainDuctFittingGeometry } from './duct-fitting/plain-geometry'
export { buildPlainDuctSegmentGeometry } from './duct-segment/plain-geometry'
export { buildPlainDuctTerminalGeometry } from './duct-terminal/plain-geometry'
export { buildPlainHvacEquipmentGeometry } from './hvac-equipment/plain-geometry'
export { buildPlainImportedMeshGeometry } from './imported-mesh/plain-geometry'
export { buildPlainLinesetGeometry } from './lineset/plain-geometry'
export { buildPlainLiquidLineGeometry } from './liquid-line/plain-geometry'
export { buildPlainPipeFittingGeometry } from './pipe-fitting/plain-geometry'
export type { PipeSegmentGeometryDeps } from './pipe-segment/plain-geometry'
export { buildPlainPipeSegmentGeometry } from './pipe-segment/plain-geometry'
export { buildPlainPipeTrapGeometry } from './pipe-trap/plain-geometry'
export { buildPlainProceduralGeometry } from './procedural-item/plain-geometry'
export {
  buildPlainRoofGeometry,
  buildPlainRoofSegmentGeometry,
  resolveRoofGeometryDependencies,
} from './roof/plain-geometry'
export { buildPlainShelfGeometry } from './shelf/plain-geometry'
export { buildPlainStairGeometry, buildPlainStairSegmentGeometry } from './stair/plain-geometry'

/** The host owns this registry; registering a node pack does not mutate a global singleton. */
export function registerPlainGeometryBuilders(registry: PlainGeometryRegistry): () => void {
  const removers: (() => void)[] = []
  try {
    removers.push(registry.register('roof', buildPlainRoofGeometry))
    removers.push(registry.register('roof-segment', buildPlainRoofSegmentGeometry))
    removers.push(registry.register('stair', buildPlainStairGeometry))
    removers.push(registry.register('stair-segment', buildPlainStairSegmentGeometry))
    removers.push(registry.register('procedural-item', buildPlainProceduralGeometry))
    removers.push(registry.register('beam', buildPlainBeamGeometry))
    removers.push(registry.register('pipe-segment', buildPlainPipeSegmentGeometry))
    removers.push(registry.register('pipe-fitting', buildPlainPipeFittingGeometry))
    removers.push(registry.register('pipe-trap', buildPlainPipeTrapGeometry))
    removers.push(registry.register('duct-segment', buildPlainDuctSegmentGeometry))
    removers.push(registry.register('duct-fitting', buildPlainDuctFittingGeometry))
    removers.push(registry.register('duct-terminal', buildPlainDuctTerminalGeometry))
    removers.push(registry.register('hvac-equipment', buildPlainHvacEquipmentGeometry))
    removers.push(registry.register('lineset', buildPlainLinesetGeometry))
    removers.push(registry.register('liquid-line', buildPlainLiquidLineGeometry))
    removers.push(registry.register('cabinet', buildPlainCabinetGeometry))
    removers.push(registry.register('shelf', buildPlainShelfGeometry))
    removers.push(registry.register('block', buildPlainBlockGeometry))
    removers.push(registry.register('imported-mesh', buildPlainImportedMeshGeometry))
    removers.push(registry.register('cabinet-module', buildPlainCabinetGeometry))
  } catch (error) {
    for (const remove of removers.reverse()) remove()
    throw error
  }
  return () => {
    for (const remove of removers.reverse()) remove()
  }
}

/** A headless export provider, with the same dependency slice as the live viewer. */
export function createBuiltinGeometryBuilder(
  nodes: Readonly<Record<string, AnyNode>>,
  scriptGeometry: ReadonlyMap<string, PlainGeometryResult> = new Map(),
) {
  const registry = createPlainGeometryRegistry()
  registerPlainGeometryBuilders(registry)
  const childrenByParent = new Map<string, AnyNode[]>()
  for (const node of Object.values(nodes)) {
    if (!node.parentId) continue
    const children = childrenByParent.get(node.parentId) ?? []
    children.push(node)
    childrenByParent.set(node.parentId, children)
  }
  return (node: AnyNode) => {
    if (isScriptedNode(node)) {
      const result = scriptGeometry.get(node.source.artifact)
      if (!result) return undefined
      if (node.type !== 'item') return result
      const asset = new Matrix4().compose(
        new Vector3(...(node.asset.offset ?? [0, 0, 0])),
        new Quaternion().setFromEuler(new Euler(...(node.asset.rotation ?? [0, 0, 0]))),
        new Vector3(...(node.asset.scale ?? [1, 1, 1])),
      )
      const parts = result.parts.map((part) => ({
        ...part,
        localMatrix: new Float64Array(
          asset
            .clone()
            .multiply(new Matrix4().fromArray(part.localMatrix ?? new Matrix4().elements)).elements,
        ),
      }))
      return { ...result, parts, bounds: geometryBounds(parts) }
    }
    // The parent shell already contains these segments; independent/painted ones draw separately.
    if (
      node.type === 'roof-segment' &&
      node.parentId &&
      nodes[node.parentId]?.type === 'roof' &&
      !hasSegmentMaterialOverride(node) &&
      !isIndependentRoofSegment(node)
    )
      return undefined
    const builder = registry.get(node.type)
    if (!builder || node.type === 'beam') return undefined
    const ctx: GeometryContext = {
      resolve: <N = AnyNode>(id: AnyNodeId) => nodes[id] as N | undefined,
      parent: node.parentId ? (nodes[node.parentId] ?? null) : null,
      children: childrenByParent.get(node.id) ?? [],
      siblings: (node.parentId ? (childrenByParent.get(node.parentId) ?? []) : []).filter(
        (sibling) => sibling.id !== node.id && sibling.type === node.type,
      ),
      sceneNodes: nodes as Record<AnyNodeId, AnyNode>,
    }
    const deps =
      node.type === 'stair' || node.type === 'stair-segment'
        ? { nodes: nodes as never }
        : node.type === 'roof' || node.type === 'roof-segment'
          ? resolveRoofGeometryDependencies(node, ctx)
          : resolveRecipeDependencies(node, ctx)
    return builder({ node, deps, detail: 'high', depsVersion: 'export' })
  }
}
