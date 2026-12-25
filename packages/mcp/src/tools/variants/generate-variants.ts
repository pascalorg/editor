import type { McpServer } from '@modelcontextprotocol/server'
import { registerBuiltinEditRules } from '@pascal-app/core'
import { forkSceneGraph, type SceneGraph } from '@pascal-app/core/clone-scene-graph'
import { normalizeScene } from '@pascal-app/core/scene-migrations'
import { z } from 'zod'
import { parseRegisteredNode } from '../../bridge/parse-registered-node'
import type { SceneOperations } from '../../operations'
import { ADDITIVE_TOOL_ANNOTATIONS } from '../annotations'
import { ProtocolErrorCode, throwMcpError } from '../errors'
import { applyMutation, describeVariant, type MutationKind, mulberry32 } from './mutations'

const MUTATION_KINDS = [
  'wall-thickness',
  'wall-height',
  'zone-labels',
  'room-proportions',
  'open-plan',
  'door-positions',
  'fence-style',
] as const

export const generateVariantsInput = {
  baseSceneId: z
    .string()
    .optional()
    .describe('If set, fork from this saved scene; else fork from current bridge state.'),
  count: z.number().int().min(1).max(10).default(3),
  vary: z.array(z.enum(MUTATION_KINDS)).min(1).default(['wall-thickness', 'wall-height']),
  seed: z.number().int().optional().describe('Deterministic RNG seed.'),
  save: z
    .boolean()
    .default(false)
    .describe('If true, also save each variant via SceneStore and return ids.'),
}

export const generateVariantsOutput = {
  variants: z.array(
    z.object({
      index: z.number(),
      description: z.string(),
      nodeCount: z.number(),
      sceneId: z.string().optional(),
      url: z.string().optional(),
      graph: z.any().optional(),
    }),
  ),
}

/**
 * Count how many nodes in a graph fail registered schema validation. Used to keep the
 * tool from returning silently corrupt variants.
 */
function countInvalidNodes(graph: SceneGraph): number {
  let invalid = 0
  for (const node of Object.values(graph.nodes)) {
    if (!parseRegisteredNode(node, (id) => graph.nodes[id]).success) invalid++
  }
  return invalid
}

export function registerGenerateVariants(server: McpServer, bridge: SceneOperations): void {
  // Its variants are settled by these rules, whatever operations it is given.
  registerBuiltinEditRules()
  server.registerTool(
    'generate_variants',
    {
      title: 'Generate variants',
      description:
        'Generate N variations of a base scene by forking and applying seeded mutations. Example: "give me 5 variations of this kitchen". If `save=true`, each variant is persisted via scene operations and returned with an id + URL; otherwise the graph is returned inline.',
      inputSchema: z.object(generateVariantsInput),
      outputSchema: z.object(generateVariantsOutput),
      annotations: ADDITIVE_TOOL_ANNOTATIONS,
    },
    async ({ baseSceneId, count, vary, seed, save }) => {
      // 1. Obtain the base SceneGraph.
      let base: SceneGraph
      let baseName = 'scene'
      if (baseSceneId) {
        const loaded = await bridge.loadStoredScene(baseSceneId)
        if (!loaded) {
          throwMcpError(ProtocolErrorCode.InvalidParams, 'scene_not_found', { id: baseSceneId })
        }
        base = normalizeScene(loaded.graph, { storedGraph: 'repair', strict: true }).scene
        baseName = loaded.name
      } else {
        base = bridge.exportSceneGraph()
      }

      // 2. Seed the RNG. Default seed is a time-ish number so runs vary, but
      //    tests always pass a fixed seed for determinism.
      const initialSeed = seed ?? Math.floor(Math.random() * 0xff_ff_ff_ff)

      const mutations = vary as MutationKind[]
      const variants: Array<{
        index: number
        description: string
        nodeCount: number
        sceneId?: string
        url?: string
        graph?: SceneGraph
      }> = []

      for (let i = 0; i < count; i++) {
        // Each variant gets its own RNG stream derived from (seed + i) so
        // results are deterministic per-index.
        const rng = mulberry32(initialSeed + i)

        let forked: SceneGraph = forkSceneGraph(base)
        for (const kind of mutations) {
          forked = applyMutation(forked, rng, kind)
        }

        const invalidCount = countInvalidNodes(forked)
        if (invalidCount > 0) {
          throwMcpError(
            ProtocolErrorCode.InternalError,
            `variant_invalid: variant ${i} produced ${invalidCount} invalid node(s)`,
            { index: i },
          )
        }

        const nodeCount = Object.keys(forked.nodes).length
        const description = describeVariant(forked, mutations)

        if (save) {
          try {
            const meta = await bridge.saveScene({
              name: `${baseName}-variant-${i + 1}`,
              graph: forked,
            })
            variants.push({
              index: i,
              description,
              nodeCount,
              sceneId: meta.id,
              url: `/scene/${meta.id}`,
            })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            throwMcpError(ProtocolErrorCode.InternalError, `save_failed: ${msg}`, { index: i })
          }
        } else {
          variants.push({ index: i, description, nodeCount, graph: forked })
        }
      }

      const payload = { variants }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
      }
    },
  )
}
