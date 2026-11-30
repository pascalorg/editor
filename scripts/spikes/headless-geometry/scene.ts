// The document the meshes are built from: the scene as the editor holds it after loading (core's
// load path, then `reconcileDocument`), on stores of the spike's own, never the editor's.
import { readFileSync } from 'node:fs'
import { type AnyNode, type AnyNodeId, nodeRegistry, registerNode } from '@pascal-app/core'
import {
  captureRegistryVersions,
  createSceneEnvironment,
  createSceneStore,
  effectIds,
  openDetachedScene,
  sceneDocumentOf,
} from '@pascal-app/core/runtime'
import { stairRenderDefinition } from '../../../packages/nodes/src/stair/definition.render'
import { stairSegmentRenderDefinition } from '../../../packages/nodes/src/stair-segment/definition.render'

export type Nodes = Readonly<Record<string, AnyNode>>

/**
 * The stair's and its segments' render definitions import only core. Registered, `worldPose`
 * lifts a stair onto the slab under it (`floorPlaced`) as the viewer does; without them it cannot.
 * They are the only definitions the spike registers.
 */
export function registerStairDefinitions(): void {
  for (const definition of [stairRenderDefinition, stairSegmentRenderDefinition]) {
    if (!nodeRegistry.get(definition.kind)) registerNode(definition as never)
  }
}

/** Object keys sorted at every depth; arrays keep their order. */
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortKeysDeep(record[key])]),
  )
}

/**
 * Migrated by `setScene` on a store of its own, then settled by `reconcileDocument` on a detached
 * scene whose ids come from a fixed seed. The file's keys are sorted first, so the order they were
 * saved in cannot reach a builder that iterates the node record.
 */
export async function loadDocument(file: string): Promise<{
  nodes: Nodes
  materials: Readonly<Record<string, unknown>>
}> {
  const raw = sortKeysDeep(JSON.parse(readFileSync(file, 'utf8'))) as Record<string, unknown>
  const rawNodes = (raw.nodes ?? raw) as Record<AnyNodeId, AnyNode>
  const roots = Object.values(rawNodes)
    .filter((node) => !node.parentId)
    .map((node) => node.id as AnyNodeId)
  const store = createSceneStore(createSceneEnvironment('s5 headless geometry'))
  store.getState().setScene(rawNodes, roots, {
    materials: raw.materials as never,
    collections: raw.collections as never,
  })
  // `setScene` finishes its deferred normalisation on microtasks.
  for (let i = 0; i < 6; i++) await Promise.resolve()
  const detached = openDetachedScene(sceneDocumentOf(store), {
    base: { kind: 'draft', id: 's5-headless-geometry', updatedAt: '1970-01-01T00:00:00.000Z' },
    context: {
      activeLevelId: null,
      selection: [],
      units: 'metric',
      catalogVersion: 'headless',
      registryVersions: captureRegistryVersions(),
    },
    ids: effectIds('s5-headless-geometry'),
  })
  detached.host().reconcile()
  const state = detached.store.getState()
  return { nodes: state.nodes as Nodes, materials: (state.materials ?? {}) as never }
}

/** The level a node stands on: its first level ancestor. */
export function levelOf(nodes: Nodes, id: string): string {
  let node = nodes[id]
  while (node && node.type !== 'level') node = node.parentId ? nodes[node.parentId] : undefined
  return node?.id ?? ''
}
