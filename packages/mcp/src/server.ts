import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type RegisteredTool,
  type ServerContext,
} from '@modelcontextprotocol/server'
import {
  type HostedServiceExecutor,
  type ProjectFileReader,
  type ProjectFileToolExecutor,
  recordMade,
  type SceneNodes,
} from '@pascal-app/core/agent-operations'
import { untracked } from '@pascal-app/core/runtime'
import type { SceneBridge } from './bridge/scene-bridge'
import { createSceneOperations, type SceneOperations } from './operations'
import { registerPrompts } from './prompts'
import { registerResources } from './resources'
import type { SceneStore } from './storage/types'
import { registerTools } from './tools'
import type { GeometryScriptHost, ObjectMakerHost } from './tools/add-object'
import type { AssetCatalog } from './tools/asset-catalog'
import { registerHostedServiceTools } from './tools/hosted-services'
import { answerInArrivalOrder } from './tools/in-arrival-order'
import { normalizeToolSchemaDialect } from './tools/normalize-schema-dialect'
import { registerProjectFileTools } from './tools/project-files'
import { answerRetiredTools } from './tools/retired-tools'
import type { PlanReadingHosts } from './tools/shared-tools'
import type { SceneViewHost } from './tools/view-scene'
import { registerVisionTools } from './tools/vision'
import { version } from './version'

/**
 * The most array elements and object keys one call's arguments may hold. The SDK checks each one
 * and leaves this unset (GHSA-46jr-4wx8-v453): the 2 million that fit in one HTTP request held the
 * server for over a minute and 2 GB. Scene JSON takes some 12 bytes an element, so a request full
 * of it stays below this.
 */
const MAX_TOOL_INPUT_ELEMENTS = 350_000

export type PascalMcpToolExecutor = <Result>(input: {
  name: string
  /** The call's parsed arguments; undefined for a tool without inputs. */
  arguments: unknown
  signal: AbortSignal
  execute: () => Promise<Result>
}) => Promise<Result>

export type CreatePascalMcpServerOptions = {
  bridge: SceneBridge
  operations?: SceneOperations
  /** Required for persistence tools. Hosted apps and CLIs inject their own store. */
  store?: SceneStore
  name?: string
  version?: string
  /**
   * Wrap every regular tool handler, including callback updates.
   * Tool renames fail closed because the SDK registration lifecycle cannot safely rename twice.
   * Experimental task-based tool registrations are outside this hook.
   */
  executeTool?: PascalMcpToolExecutor
  /**
   * The items search_assets, place_items and furnish_room draw from: a list, or a source each call
   * reads what it needs of (the hosted app's published library); without it, a small built-in list.
   */
  catalog?: AssetCatalog
  /** Runs and stores `add_object` modules; without it the tool answers `scripts_unavailable`. */
  geometryScripts?: GeometryScriptHost
  /** Makes `add_object`'s pieces from words with the host's models; without it they are refused. */
  objectMakers?: ObjectMakerHost
  /** Optional authenticated hosted services; local scene tools remain usable without them. */
  services?: HostedServiceExecutor
  /** Authenticated project file catalog; absent for a local scene without hosted files. */
  files?: ProjectFileToolExecutor
  /** Reads a project file's bytes (author_scene's payloadFile); absent without hosted files. */
  readFile?: ProjectFileReader
  /** Asks an editor open on the project for a picture (`view_scene`); without it, refused. */
  sceneViews?: SceneViewHost
  /** Reads catalog items' pictures and surfaces before view_assets and paint. */
  assetViews?: PlanReadingHosts['assetViews']
  /** A pause between the steps of a long call, for a host with a scene of its own per request. */
  betweenSteps?: PlanReadingHosts['betweenSteps']
  /** Lines the host adds to what a client reads at connect (the person's own settings). */
  instructions?: string
}

export function createPascalMcpServer(opts: CreatePascalMcpServerOptions): McpServer {
  // A client shows these before the agent's first call.
  const server = new McpServer(
    { name: opts.name ?? 'pascal-mcp-server', version: opts.version ?? version },
    {
      instructions: `Pascal builds and edits 3D buildings; the agent guide is the resource pascal://agent-guide.${opts.instructions ? `\n${opts.instructions}` : ''}`,
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
    },
  )
  answerInvalidInputWithCode(server)
  const operations =
    opts.operations ?? createSceneOperations({ bridge: opts.bridge, store: opts.store })
  const executeTool = recordingWhatToolsMake(operations, opts.executeTool)
  if (executeTool) installToolExecutor(server, executeTool)
  installSceneScope(server, operations)
  registerTools(server, operations, {
    catalog: opts.catalog,
    geometryScripts: opts.geometryScripts,
    objectMakers: opts.objectMakers,
    readFile: opts.readFile,
    sceneViews: opts.sceneViews,
    assetViews: opts.assetViews,
    betweenSteps: opts.betweenSteps,
  })
  registerVisionTools(server, operations)
  if (opts.services) registerHostedServiceTools(server, opts.services)
  if (opts.files) registerProjectFileTools(server, opts.files)
  registerResources(server, operations, opts.catalog)
  registerPrompts(server, operations)
  normalizeToolSchemaDialect(server)
  answerRetiredTools(server)
  answerInArrivalOrder(server)
  return server
}

/**
 * Arguments a tool's schema rejects come back with the code `invalid_input`, as every other refusal
 * names its code and as the chat answers them: the SDK's own answer is a bare message. The SDK
 * checks the arguments in its server's validateToolInput and turns what it throws into the tool's
 * error text, so a JSON message carries the code; `server-invalid-input.test` fails if an SDK upgrade
 * moves that check.
 */
function answerInvalidInputWithCode(server: McpServer): void {
  const sdk = server as unknown as {
    validateToolInput(tool: unknown, args: unknown, name: string): Promise<unknown>
  }
  const validate = sdk.validateToolInput.bind(server)
  sdk.validateToolInput = async (tool, args, name) => {
    try {
      return await validate(tool, args, name)
    } catch (error) {
      if (!(error instanceof ProtocolError && error.code === ProtocolErrorCode.InvalidParams))
        throw error
      throw new Error(
        JSON.stringify({
          error: await withUnionAlternatives(error.message, tool, args).catch(() =>
            shortened(error.message, MAX_ERROR_TEXT),
          ),
          code: 'invalid_input',
        }),
      )
    }
  }
}

/** How much an error says: enough to fix the call, whatever the size of what was sent. */
const MAX_UNIONS_TOLD = 5
const MAX_ERROR_TEXT = 4_000

const shortened = (text: string, most: number) =>
  text.length > most ? `${text.slice(0, most)}… (${text.length - most} more characters)` : text

type InputIssue = { path?: PropertyKey[]; message: string; errors?: InputIssue[][] }
type InputSchema = {
  '~standard'?: { validate(value: unknown): unknown }
}

/** A value that fits no side of a union is called "Invalid input" and no more: says what each takes. */
async function withUnionAlternatives(
  message: string,
  tool: unknown,
  args: unknown,
): Promise<string> {
  const said = shortened(message, MAX_ERROR_TEXT)
  if (!/: Invalid input(,|$)/.test(message)) return said
  const schema = (tool as { inputSchema?: InputSchema }).inputSchema?.['~standard']
  const checked = (await schema?.validate(args ?? {})) as { issues?: InputIssue[] } | undefined
  const unions = (checked?.issues ?? []).filter(
    (issue) => issue.message === 'Invalid input' && issue.errors?.length,
  )
  if (!unions.length) return said
  const forms = unions.slice(0, MAX_UNIONS_TOLD).map(({ path, errors }) => {
    const sides = errors!.map((side) =>
      side
        .map((issue) => [...(issue.path ?? []), issue.message].map(String).join(': '))
        .join(' and '),
    )
    return `${(path ?? []).map(String).join('.')}: ${[...new Set(sides)].join('; or ')}`
  })
  const more =
    unions.length > MAX_UNIONS_TOLD ? ` | and ${unions.length - MAX_UNIONS_TOLD} more` : ''
  return `${said}. Each fits none of its forms: ${shortened(forms.join(' | '), MAX_ERROR_TEXT)}${more}`
}

/**
 * Inside the host's executor, so that what a call made is in the session by the time the host
 * saves it: every tool that writes, however it writes, leaves what it created with the agent's
 * session, and the first call of any kind begins it.
 */
function recordingWhatToolsMake(
  operations: SceneOperations,
  outer: PascalMcpToolExecutor | undefined,
): PascalMcpToolExecutor | undefined {
  const session = operations.agentSession
  if (!session) return outer
  const recording: PascalMcpToolExecutor = (input) =>
    recordMade(
      {
        // What the tool made is bookkeeping, not what it read: the scene as stored.
        getNodes: () => untracked(operations.getNodes()) as SceneNodes,
        readSession: () => session.read(),
        keep: (keep) => session.keep(keep),
      },
      input.execute,
    )
  return outer ? (input) => outer({ ...input, execute: () => recording(input) }) : recording
}

/**
 * Every handler starts in the scene's scope (`SceneOperations.runInScene`): ids it mints and
 * schema defaults it fills before its first await come from the scene's allocator, so a detached
 * scene recomputed from the same snapshot and effect mints the same ones. Work after an await
 * re-enters the scope itself (add_object, add_column).
 */
function installSceneScope(server: McpServer, operations: SceneOperations): void {
  const runInScene = operations.runInScene?.bind(operations)
  if (!runInScene) return
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: RuntimeToolCallback,
  ) => RegisteredTool
  server.registerTool = ((name: string, config: unknown, callback: RuntimeToolCallback) =>
    registerTool(name, config, (...args: unknown[]) =>
      runInScene(() => Reflect.apply(callback, undefined, args)),
    )) as McpServer['registerTool']
}

function installToolExecutor(server: McpServer, executeTool: PascalMcpToolExecutor): void {
  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    callback: RuntimeToolCallback,
  ) => RegisteredTool
  server.registerTool = ((name: string, config: unknown, callback: RuntimeToolCallback) => {
    const registration = registerTool(name, config, wrapToolCallback(name, callback, executeTool))
    return wrapRegisteredTool(registration, name, callback, executeTool)
  }) as McpServer['registerTool']
}

type RuntimeToolCallback = (...args: unknown[]) => unknown

function wrapToolCallback(
  name: string,
  callback: RuntimeToolCallback,
  executeTool: PascalMcpToolExecutor,
): RuntimeToolCallback {
  return (...args) =>
    executeTool({
      name,
      arguments: args.length > 1 ? args[0] : undefined,
      signal: toolRequestSignal(args),
      execute: () => Promise.resolve(Reflect.apply(callback, undefined, args)),
    })
}

function wrapRegisteredTool(
  registration: RegisteredTool,
  initialName: string,
  initialCallback: RuntimeToolCallback,
  executeTool: PascalMcpToolExecutor,
): RegisteredTool {
  let currentCallback = initialCallback
  const update = registration.update.bind(registration) as (
    updates: Record<string, unknown>,
  ) => void
  registration.update = ((updates: Record<string, unknown>) => {
    if (typeof updates.name === 'string') {
      throw new Error('MCP tool renaming is unsupported when executeTool is configured')
    }
    const callbackUpdate = updates.callback
    if (typeof callbackUpdate === 'function') {
      currentCallback = callbackUpdate as RuntimeToolCallback
    }
    update({
      ...updates,
      ...(typeof callbackUpdate === 'function'
        ? { callback: wrapToolCallback(initialName, currentCallback, executeTool) }
        : {}),
    })
  }) as RegisteredTool['update']
  return registration
}

function toolRequestSignal(args: readonly unknown[]): AbortSignal {
  return (args.at(-1) as ServerContext).mcpReq.signal
}
