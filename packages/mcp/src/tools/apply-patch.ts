import type { McpServer } from '@modelcontextprotocol/server'
import { openingClearWidth } from '@pascal-app/core/agent-operations'
import {
  acknowledgeInput,
  doorClearWidthOutput,
  EDIT_GUARDS,
  isAgentRefusal,
} from '@pascal-app/core/agent-tools'
import { type AnyNode, type AnyNodeId, isNativeDoor } from '@pascal-app/core/schema'
import { z } from 'zod'
import type { Patch as BridgePatch } from '../bridge/scene-bridge'
import type { SceneOperations } from '../operations'
import { DESTRUCTIVE_TOOL_ANNOTATIONS } from './annotations'
import { ProtocolError, ProtocolErrorCode, refusalResult, throwMcpError } from './errors'
import './door-wall-top-guard'
import './honest-patch-guard'
import './level-height-guard'
import './planned-fields-guard'
import './roof-level-guard'
import './terrain-version-guard'
import { liveSyncOutput, persistencePayload, publishLiveSceneSnapshot } from './live-sync'
import { assertPatchKeepsIdentity, PatchRefusedError, runPatchGuards } from './patch-guards'
import { guardPatchHosts } from './patch-host-guard'
import { guardPatchSceneLoss } from './scene-loss-guard'
import { PatchSchema } from './schemas'
import { briefInForce } from './shared-tools'

export const applyPatchInput = {
  patches: z.array(PatchSchema),
  acknowledge: acknowledgeInput(EDIT_GUARDS),
}

export const applyPatchOutput = {
  appliedOps: z.number(),
  deletedIds: z.array(z.string()),
  createdIds: z.array(z.string()),
  /** What the server changed in the patch before writing it, one line each. */
  notes: z.array(z.string()).optional(),
  lawnFacts: z.array(z.looseObject({ lawnId: z.string() })).optional(),
  /** Each automatic sliding door the patch created or updated, with its clear width fully open. */
  doorFacts: z.array(z.object({ doorId: z.string(), ...doorClearWidthOutput })).optional(),
  ...liveSyncOutput,
}

/** The clear width of every automatic sliding door the patch wrote, as add_door reports it. */
function writtenDoorFacts(patches: BridgePatch[], nodes: Record<string, AnyNode>) {
  const ids = new Set(
    patches.flatMap((p) =>
      p.op === 'create' ? [p.node.id as string] : p.op === 'update' ? [p.id as string] : [],
    ),
  )
  return [...ids].flatMap((id) => {
    const node = nodes[id]
    if (!isNativeDoor(node)) return []
    const facts = openingClearWidth(node)
    return 'clearWidth' in facts ? [{ doorId: id, ...facts }] : []
  })
}

export function registerApplyPatch(server: McpServer, bridge: SceneOperations): void {
  server.registerTool(
    'apply_patch',
    {
      title: 'Apply patch',
      description:
        "Apply a batch of create/update/delete operations atomically. All patches are validated before any are applied; the entire batch forms a single undo step. Batch-first is the default: prefer one apply_patch call containing all create/update/delete ops for a build step, in stable order so later ops can reference ids created by earlier ops. A single call is atomic (all or nothing) and pays the snapshot and save cost once; do not loop one-op calls. A create whose id already exists fails the whole patch with node_exists; to replace a node, delete it earlier in the same patch. An update cannot change id or type (identity_change) or object or children (immutable_field); restating the current value is fine. A ramp is graded into the Site's ground as add_ramp grades it, created or edited (terrainMode none leaves the ground alone), and its terrainEffect is written with that, never by a patch (immutable_field). A parentId change must name an existing node that holds children and cannot point to the node or one of its descendants (invalid_parent). An update cannot add schema issues to a node (invalid_update). After a delete or a roof update that regenerates a roof's default gutters, those gutters and their downspouts are addressable only in a later call (regenerated_default). A roof created or moved onto the storey whose walls carry it goes to the level above them (the roof level over a top storey), said in notes; storey content (walls, zones, slabs, ceilings, items, stairs) on a roof level (roof_level), a walled level declared the roof level (roof_level_holds_storey) and floor indexes putting a roof level under a storey (roof_level_on_top) are refused. A door whose leaves carry parts over its cutout (an operator box, or on the wall face the leaves lapping the head and their rail) is refused where the patch leaves it above its wall's top, a wall or level update included, unless it already stood there (wall_too_low). A hard finish written on a cloth or padded slot is refused (material_class_mismatch), and so is a patch that takes more than 30% of the scene's lights or switches lights off, until acknowledged. Nothing is created on or moved onto a level linked to a prototype until detach_level_instance (level_is_linked), and an object created on or moved onto a building or site, or given another `transversal`, meets add_object's rules for one (transversal_required and the refusals that follow it). Refusals come back as a tool error whose text is JSON {code, patchIndex, id, message}.",
      inputSchema: z.object(applyPatchInput),
      outputSchema: z.object(applyPatchOutput),
      annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    },
    async ({ patches, acknowledge }) => {
      const bridgePatches: BridgePatch[] = patches.map((p) => {
        if (p.op === 'create') {
          return {
            op: 'create',
            node: p.node as unknown as AnyNode,
            ...(p.parentId !== undefined ? { parentId: p.parentId as AnyNodeId } : {}),
          }
        }
        if (p.op === 'update') {
          return {
            op: 'update',
            id: p.id as AnyNodeId,
            data: p.data as Partial<AnyNode>,
          }
        }
        return {
          op: 'delete',
          id: p.id as AnyNodeId,
          ...(p.cascade !== undefined ? { cascade: p.cascade } : {}),
        }
      })

      try {
        const notes = runPatchGuards(bridgePatches, bridge.getNodes() as Record<string, AnyNode>, {
          materials: bridge.getMaterials?.(),
          acknowledge,
        })
        const planDeletion = (bridge as { planDeletion?: SceneOperations['planDeletion'] })
          .planDeletion
        const lawnFacts = assertPatchKeepsIdentity(
          bridgePatches,
          bridge.getNodes(),
          bridge.getRootNodeIds(),
          typeof planDeletion === 'function' ? planDeletion.bind(bridge) : undefined,
        )
        guardPatchHosts(
          bridgePatches,
          bridge.getNodes() as Record<string, AnyNode>,
          {
            designBrief: briefInForce(bridge),
            allowedTransversals: bridge.allowedTransversals?.(),
          },
          patches.length,
        )
        guardPatchSceneLoss(
          bridgePatches,
          bridge.getNodes() as Record<string, AnyNode>,
          acknowledge,
        )
        const result = bridge.applyPatch(bridgePatches)
        const doorFacts = writtenDoorFacts(
          bridgePatches,
          bridge.getNodes() as Record<string, AnyNode>,
        )
        const persistence = await publishLiveSceneSnapshot(bridge, 'apply_patch')
        const payload = {
          appliedOps: result.appliedOps,
          deletedIds: result.deletedIds as unknown as string[],
          createdIds: result.createdIds as unknown as string[],
          ...(notes.length ? { notes } : {}),
          ...(lawnFacts.length ? { lawnFacts } : {}),
          ...(doorFacts.length ? { doorFacts } : {}),
          ...persistencePayload(persistence),
        }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
      } catch (err) {
        if (err instanceof PatchRefusedError) {
          // A tool error, not an ProtocolError: the SDK keeps only an ProtocolError's
          // message, and clients need the code, index and id to act on it.
          const refusal = {
            code: err.code,
            patchIndex: err.patchIndex,
            id: err.nodeId,
            message: err.message,
          }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(refusal) }],
            isError: true,
          }
        }
        // The bridge's own refusal of one patch, in the shape of a guard's.
        if (isAgentRefusal(err) && typeof err.details.patchIndex === 'number') {
          const { patchIndex, id } = err.details
          const refusal = { code: err.code, patchIndex, id, message: err.message }
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(refusal) }],
            isError: true,
          }
        }
        // A refusal the store made (an accidental wipe) answers with its code, as the shared tools'.
        if (isAgentRefusal(err)) return refusalResult(err)
        if (err instanceof ProtocolError) throw err
        const msg = err instanceof Error ? err.message : String(err)
        throwMcpError(ProtocolErrorCode.InvalidParams, msg)
      }
    },
  )
}
