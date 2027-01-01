import type { McpServer } from '@modelcontextprotocol/server'
import { isScriptedNode, publishVisualLods, scriptedObjectMeta } from '@pascal-app/core'
import {
  type AddObjectInput,
  achievedChanges,
  addObject,
  authoredObject,
  editedScriptLanguage,
  editedScriptParams,
  furnishingRefusal,
  type PlannedPiece,
  planPiece,
  readableScript,
  readSourceResult,
  requireAddObjectReason,
  type SceneNodes,
  type ScriptReadable,
} from '@pascal-app/core/agent-operations'
import {
  addObjectTool,
  CATALOG_SOURCE,
  getSourceTool,
  isAgentRefusal,
  type ObjectPiece,
  refuse,
  surfaceDescription,
} from '@pascal-app/core/agent-tools'
import { untracked } from '@pascal-app/core/runtime'
import {
  type AnyNode,
  type CompiledGeometryScript,
  GEOMETRY_SCRIPT_MIME_TYPES,
  GeometryArtifactMetadata,
  GeometryReuseFields,
  type GeometryScriptLanguage,
  type GeometryScriptParamValue,
  generateId,
  storedVisualCosts,
} from '@pascal-app/core/schema'
import { z } from 'zod'
import type { SceneOperations } from '../operations'
import { DESTRUCTIVE_TOOL_ANNOTATIONS, READ_ONLY_TOOL_ANNOTATIONS } from './annotations'
import { refusalResult, toolError } from './errors'
import { persistencePayload, publishLiveSceneSnapshot } from './live-sync'
import { inScene } from './scene-scope'
import { briefInForce, toPatches } from './shared-tools'

/**
 * How a host runs `add_object`'s module and keeps the result. Running
 * model-written code is the host's call: it decides the isolation, and where
 * artifacts live for the active scene.
 */
export type GeometryScriptHost = {
  readonly signal?: AbortSignal
  /** Recheck the host's active authorization after a long compile and before scene mutation. */
  assertActive?(): Promise<void>
  compile(input: {
    code: string
    language: GeometryScriptLanguage
    params?: Record<string, GeometryScriptParamValue>
    /** What the host builds it for (a room's floor or a slab's top, y = 0 its surface; a wall's face: `floorScriptInputs`, `slabSurfaceScriptInputs`, `wallFaceScriptInputs`), kept in the host's frame. */
    inputs?: Record<string, unknown>
  }): Promise<CompiledGeometryScript & { glb: Uint8Array; sidecars?: Record<string, Uint8Array> }>
  storeArtifact(input: {
    sceneId: string
    sha256: string
    bytes: Uint8Array
    mimeType: string
    nodeId?: string
    metadata?: GeometryArtifactMetadata
  }): Promise<string>
  /** The size of a stored artifact, where the host compresses what it stores. */
  storedByteLength?(sha256: string): number | undefined
  /** A stored artifact's bytes (an object's script), or null when missing; only for principals who may edit the scene. */
  readArtifact(input: { sceneId: string; sha256: string }): Promise<Uint8Array | null>
  /**
   * Runs a design's adapter (`author_scene`'s), model code, where the host runs modules: the
   * payload it returns. Throws with the adapter's own error.
   */
  runAdapter?(input: { adapter: string; design: string }): Promise<{
    payload: Record<string, unknown>
  }>
  /**
   * Compiles and stores in one step, for a host whose compiler keeps the artifacts itself (the
   * hosted MCP's user editor tab); preferred over `compile` + `storeArtifact` when present.
   */
  build?(input: {
    sceneId: string
    code: string
    language: GeometryScriptLanguage
    params?: Record<string, GeometryScriptParamValue>
    inputs?: Record<string, unknown>
    /** What the script builds, for the host to name it to the user. */
    kind: ScriptedKind
    nodeId: string
    metadata?: GeometryArtifactMetadata
  }): Promise<CompiledGeometryScript>
}

/** A piece as the host that makes it knows it. */
export type PieceState =
  | { status: 'made'; code: string }
  | { status: 'making' }
  | { status: 'failed'; error: string }

/**
 * Makes objects from words (`add_object`'s `piece`) with the host's own models, in the background:
 * the host bills them, writes each module under add_object's conventions, and when one lands places
 * it where the call asked, and writes again the conversion whose items wait for it.
 */
export type ObjectMakerHost = {
  /** Records the piece and starts its maker; answers long before the module lands. */
  start(input: {
    sceneId: string
    piece: PlannedPiece
    metadata: GeometryArtifactMetadata
  }): Promise<void>
  /** The pieces by id; an id never started is absent. */
  pieces(input: { sceneId: string; ids: readonly string[] }): Promise<Record<string, PieceState>>
}

export type ScriptedKind = 'object' | 'window' | 'door' | 'column' | 'floor' | 'wall-face'

/** The kind an artifact records; a room's floor finish and a wall face's are none of the node kinds. */
const ARTIFACT_KIND: Record<ScriptedKind, GeometryArtifactMetadata['kind']> = {
  object: 'item',
  window: 'window',
  door: 'door',
  column: 'column',
  floor: undefined,
  'wall-face': undefined,
}

/** Compiles a module on the host and stores its GLB and text for the scene: the step every scripted tool shares. */
export async function compileAndStore(
  host: GeometryScriptHost,
  sceneId: string,
  {
    code,
    language,
    params,
    inputs,
  }: {
    code: string
    language: GeometryScriptLanguage
    params: Record<string, GeometryScriptParamValue> | undefined
    inputs?: Record<string, unknown>
  },
  kind: ScriptedKind,
  context: { nodeId?: string; metadata?: GeometryArtifactMetadata } = {},
): Promise<CompiledGeometryScript> {
  const nodeId = context.nodeId ?? generateId(ARTIFACT_KIND[kind] ?? 'item')
  const metadata = GeometryArtifactMetadata.parse({
    ...context.metadata,
    kind: ARTIFACT_KIND[kind],
  })
  if (host.build)
    return {
      ...(await host.build({ sceneId, code, language, params, inputs, kind, nodeId, metadata })),
      nodeId,
    }
  const { glb, sidecars, ...compiled } = await host.compile({ code, language, params, inputs })
  metadata.mount = compiled.mount
  const [sha256, manifest] = await Promise.all([
    host
      .storeArtifact({
        sceneId,
        nodeId,
        metadata,
        sha256: compiled.sha256,
        bytes: glb,
        mimeType: 'model/gltf-binary',
      })
      .catch((error: unknown) => {
        // 413, Payload Too Large: the host's store refuses a build this size.
        if ((error as { status?: number }).status !== 413) throw error
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}: the build is ${(glb.byteLength / 1048576).toFixed(1)} MB for ${compiled.manifest.triangles.toLocaleString('en')} triangles. Build it with fewer triangles: fewer segments on curves, spheres and tubes, fewer repeated tufts, slats or links, a flat back where it stands against a wall.`,
        )
      }),
    publishVisualLods(compiled.manifest, sidecars, (hash, bytes) =>
      host.storeArtifact({
        sceneId,
        nodeId,
        metadata,
        sha256: hash,
        bytes,
        mimeType: 'model/gltf-binary',
      }),
    ),
    host.storeArtifact({
      sceneId,
      nodeId,
      metadata,
      sha256: compiled.script,
      bytes: new TextEncoder().encode(code),
      mimeType: GEOMETRY_SCRIPT_MIME_TYPES[language],
    }),
  ])
  return {
    ...compiled,
    manifest: storedVisualCosts(manifest, sha256, (hash) => host.storedByteLength?.(hash)),
    sha256,
    nodeId,
  }
}

async function scriptText(
  host: GeometryScriptHost,
  sceneId: string,
  node: ScriptReadable,
): Promise<string> {
  const bytes = await host.readArtifact({ sceneId, sha256: node.source.script })
  if (!bytes) throw new Error(`The script of ${node.id} could not be read`)
  return new TextDecoder().decode(bytes)
}

export function readScript(
  host: GeometryScriptHost,
  sceneId: string,
  bridge: SceneOperations,
  nodeId: string,
): Promise<string> {
  return scriptText(
    host,
    sceneId,
    authoredObject(bridge.getNodes() as Record<string, AnyNode>, nodeId),
  )
}

/**
 * One object's module compiled and stored by the host: a new one from its code, an edit from its
 * code or its stored script, with the params it keeps. The step a lone add_object and each
 * add_object of a run_batch share. What it reads from the scene it reads before its first await;
 * `nodeId` is a new object's id, minted by the caller in the scene's scope.
 */
export async function compileObject(
  host: GeometryScriptHost,
  sceneId: string,
  bridge: SceneOperations,
  args: Omit<AddObjectInput, 'compiled'>,
  nodeId = args.nodeId,
): Promise<CompiledGeometryScript> {
  const nodes = bridge.getNodes() as Record<string, AnyNode>
  const previous = args.nodeId ? nodes[args.nodeId] : undefined
  const language = editedScriptLanguage(previous, args)
  const params = editedScriptParams(previous, args.params)
  const metadata = {
    ...(isScriptedNode(previous) ? scriptedObjectMeta(previous) : {}),
    ...GeometryReuseFields.parse(args),
  }
  const code =
    args.code ??
    (args.nodeId ? await readScript(host, sceneId, bridge, args.nodeId) : refuseMissingCode())
  return compileAndStore(host, sceneId, { code, language, params }, 'object', { nodeId, metadata })
}

/** What a batch's add_object builds with: the host's compile, on the scene open now. */
export async function compileObjectOnHost(
  host: GeometryScriptHost | undefined,
  bridge: SceneOperations,
  args: Omit<AddObjectInput, 'compiled'>,
): Promise<CompiledGeometryScript> {
  if (!host) refuse('scripts_unavailable', 'This Pascal server cannot run geometry scripts.')
  const scene = bridge.getActiveScene()
  if (!scene)
    refuse(
      'no_active_scene',
      'Open or save a scene first: authored objects are stored with a scene.',
    )
  const nodeId = args.nodeId ?? inScene(bridge, () => generateId('item'))
  return compileObject(host, scene.id, bridge, args, nodeId)
}

/** `add_object` on the MCP: the shared contract and operation, with the host's compile in front. */
export function registerAddObject(
  server: McpServer,
  bridge: SceneOperations,
  host: GeometryScriptHost | undefined,
  makers?: ObjectMakerHost,
): void {
  server.registerTool(
    addObjectTool.name,
    {
      title: addObjectTool.title,
      description: surfaceDescription(addObjectTool, 'mcp'),
      inputSchema: z.object(addObjectTool.input),
      annotations: DESTRUCTIVE_TOOL_ANNOTATIONS,
    },
    async (input: Record<string, unknown>) => {
      const brief = briefInForce(bridge)
      const allowedTransversals = bridge.allowedTransversals?.()
      if (brief !== undefined || allowedTransversals !== undefined) {
        const refusal = furnishingRefusal(addObjectTool.name, input, brief ?? null, {
          allowedTransversals,
        })
        if (refusal) return refusalResult(refusal)
      }
      if (!host) {
        return toolError('This Pascal server cannot run geometry scripts.', {
          code: 'scripts_unavailable',
        })
      }
      const scene = bridge.getActiveScene()
      if (!scene) {
        return toolError('Open or save a scene first: authored objects are stored with a scene.', {
          code: 'no_active_scene',
        })
      }
      const args = input as Omit<AddObjectInput, 'compiled'> & { piece?: ObjectPiece }
      if (args.piece)
        return startPiece(bridge, scene.id, makers, args as typeof args & { piece: ObjectPiece })
      // A new object's id is the scene's, minted before anything is awaited.
      const nodeId = args.nodeId ?? inScene(bridge, () => generateId('item'))
      let compiled: CompiledGeometryScript
      try {
        requireAddObjectReason(args)
        compiled = await compileObject(host, scene.id, bridge, args, nodeId)
      } catch (error) {
        if (isAgentRefusal(error)) return refusalResult(error)
        return toolError(
          `${error instanceof Error ? error.message : String(error)} ${CATALOG_SOURCE}`,
          { code: 'script_failed' },
        )
      }
      // A copy: the hosted bridge writes its map in place, and a "before" that grows with the call
      // reads every creation as unchanged.
      // Copying is not a read: on a detached scene the operation records what it selects.
      const nodes = bridge.getNodes() as Record<string, AnyNode>
      const before = { ...untracked(nodes) }
      let outcome: ReturnType<typeof addObject>
      try {
        outcome = inScene(bridge, () =>
          addObject(
            nodes,
            { ...args, compiled },
            {
              activeLevelId: bridge.activeLevelId?.() ?? null,
              ...(brief !== undefined ? { designBrief: brief } : {}),
              ...(allowedTransversals !== undefined ? { allowedTransversals } : {}),
              ...(bridge.supportsMaterialUpserts && bridge.getMaterials
                ? { materials: bridge.getMaterials() }
                : {}),
            },
          ),
        )
      } catch (error) {
        return refusalResult(error)
      }
      const patches = outcome.changes ? toPatches(outcome.changes) : []
      if (patches.length) bridge.applyPatch(patches)
      const payload = {
        ...outcome.result,
        // What the scene holds now, as every write answers.
        achieved: achievedChanges(before as SceneNodes, outcome.changes ?? {}),
        ...persistencePayload(await publishLiveSceneSnapshot(bridge, addObjectTool.name)),
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
      }
    },
  )
}

/** add_object from words: the piece planned, its maker started on the host, answered at once. */
async function startPiece(
  bridge: SceneOperations,
  sceneId: string,
  makers: ObjectMakerHost | undefined,
  args: Omit<AddObjectInput, 'compiled'> & { piece: ObjectPiece },
) {
  if (!makers)
    return toolError(
      'This Pascal server cannot make objects from words: pass the module as code.',
      {
        code: 'pieces_unavailable',
      },
    )
  let piece: PlannedPiece
  try {
    piece = planPiece(args)
    if (piece.place?.parentId && !(piece.place.parentId in bridge.getNodes()))
      refuse('parent_not_found', `No node ${piece.place.parentId} to place the object on.`)
    await makers.start({ sceneId, piece, metadata: GeometryReuseFields.parse(args) })
  } catch (error) {
    if (isAgentRefusal(error)) return refusalResult(error)
    return toolError(error instanceof Error ? error.message : String(error), {
      code: 'piece_not_started',
    })
  }
  const payload = {
    piece: piece.id,
    status: 'pending',
    size: piece.size,
    mount: piece.mount,
    placed: piece.place
      ? 'Where you asked, once its module lands.'
      : `Not placed: author_scene items place it by its id (piece: "${piece.id}").`,
  }
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

function refuseMissingCode(): never {
  refuse(
    'code_required',
    'Pass code to build a new object; params alone rebuild an existing one (nodeId).',
  )
}

/** `get_source` on the MCP: the object's module text, read back through the host's store. */
export function registerGetSource(
  server: McpServer,
  bridge: SceneOperations,
  host: GeometryScriptHost | undefined,
): void {
  server.registerTool(
    getSourceTool.name,
    {
      title: getSourceTool.title,
      description: surfaceDescription(getSourceTool, 'mcp'),
      inputSchema: z.object(getSourceTool.input),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
    },
    async ({
      nodeId,
      face,
      surface,
    }: {
      nodeId: string
      face?: 'a' | 'b'
      surface?: 'floor' | 'ceiling'
    }) => {
      if (!host) {
        return toolError('This Pascal server cannot read geometry scripts.', {
          code: 'scripts_unavailable',
        })
      }
      const scene = bridge.getActiveScene()
      if (!scene) return toolError('Open a scene first.', { code: 'no_active_scene' })
      try {
        const node = readableScript(
          bridge.getNodes() as Record<string, AnyNode>,
          nodeId,
          face,
          surface,
        )
        const payload = readSourceResult(node, await scriptText(host, scene.id, node))
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
      } catch (error) {
        if (isAgentRefusal(error)) return refusalResult(error)
        return toolError(error instanceof Error ? error.message : String(error), {
          code: 'script_unreadable',
        })
      }
    },
  )
}
