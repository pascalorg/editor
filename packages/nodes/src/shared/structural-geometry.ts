import type { AnyNode, CeilingNode, ColumnNode, GeometryContext, SlabNode } from '@pascal-app/core'
import {
  cutterContextNodes,
  editRecord,
  hasNativeTrait,
  isNativeColumn,
  isNativeDoor,
  isNativeSlab,
  isNativeWall,
  isNativeWindow,
} from '@pascal-app/core'
import type { JsonValue, PlainGeometryInput } from '@pascal-app/core/geometry'
import { buildPlainCeilingGeometry } from '../ceiling/plain-geometry'
import { buildPlainColumnGeometry } from '../column/plain-geometry'
import { buildPlainDoorGeometry } from '../door/plain-geometry'
import { buildPlainSlabGeometry } from '../slab/plain-geometry'
import { buildPlainWallGeometry } from '../wall/plain-geometry'
import { type ScriptSurface, scriptGeometry } from '../wall/script-geometry'
import { buildPlainWindowGeometry } from '../window/plain-geometry'

/** The worker and the registered definitions use the same predicates and buffer builders. */
export const slabGeometry = {
  eligible: (node: SlabNode) => !node.surfaceScript,
  dependencies: (node: SlabNode, ctx: GeometryContext) => {
    const stored: Readonly<Record<string, AnyNode>> = ctx.sceneNodes ?? {}
    const dependencyIds = ctx.children.map(({ id }) => id)
    // With no live cutters the slab and the stored scene fully determine the cut.
    if (ctx.extensions?.['pascal:held'] === false)
      return { scene: stored, dependencyIds, replayDoorCuts: true } as unknown as JsonValue
    // What cuts it is handed over where it is shown.
    const shown = Object.values(cutterContextNodes(node, ctx)).filter((n) => n !== stored[n.id])
    const scene = shown.length ? editRecord(stored) : (stored as Record<string, AnyNode>)
    for (const one of shown) scene[one.id] = one
    return { scene, dependencyIds } as unknown as JsonValue
  },
  build: (input: PlainGeometryInput<SlabNode>) =>
    buildPlainSlabGeometry({
      ...input,
      deps: { nodes: (input.deps as { scene: JsonValue }).scene },
    }),
}
export const columnGeometry = {
  eligible: (node: ColumnNode) => !node.source,
  pure: true as const,
  dependencies: () => ({}),
  build: buildPlainColumnGeometry,
}
export const ceilingGeometry = {
  build: (input: PlainGeometryInput<CeilingNode>) =>
    buildPlainCeilingGeometry({
      ...input,
      deps: (input.deps as { workerInputs: JsonValue }).workerInputs,
    }),
}

export function buildStructuralGeometry(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode>>,
  dependencies?: JsonValue,
) {
  const input = { detail: 'high', depsVersion: 'live' } as const
  const scripts = (dependencies as unknown as { scripts?: ScriptSurface[] } | undefined)?.scripts
  if (scripts && hasNativeTrait(node, 'wallCut'))
    return scriptGeometry({ ...input, node, deps: dependencies! }, scripts)
  if (isNativeWall(node) && dependencies)
    return buildPlainWallGeometry({
      ...input,
      node,
      deps: dependencies,
      band: (dependencies as { band?: readonly [number, number] }).band,
    })
  if (isNativeDoor(node) && dependencies)
    return buildPlainDoorGeometry({ ...input, node, deps: dependencies })
  if (isNativeWindow(node) && dependencies)
    return buildPlainWindowGeometry({ ...input, node, deps: dependencies })
  if (isNativeColumn(node) && columnGeometry.eligible(node))
    return columnGeometry.build({ ...input, node, deps: {} })
  if (isNativeSlab(node) && slabGeometry.eligible(node))
    return slabGeometry.build({ ...input, node, deps: { scene: nodes } as unknown as JsonValue })
  if (node.type === 'ceiling' && dependencies)
    return ceilingGeometry.build({ ...input, node, deps: { workerInputs: dependencies } })
  throw new Error('Node does not have a compiled structural builder')
}
