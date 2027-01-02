#!/usr/bin/env node
// Load shims FIRST so any subsequent core import sees the RAF polyfill.
import '../bridge/node-shims'

import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { createSceneRuntime } from '@pascal-app/core/runtime'
import { sdfChecksFromEnv, setSdfChecks } from '@pascal-app/core/usage-field'
import { SceneBridge } from '../bridge/scene-bridge'
import { version } from '../index'
import { createPascalMcpServer } from '../server'
import { createSceneStore, resolveDefaultDatabasePath } from '../storage'
import { localGeometryScripts } from '../tools/local-geometry-scripts'
import { connectHttp } from '../transports/http'
import { connectStdio } from '../transports/stdio'

const HELP = `pascal-mcp — MCP server for the Pascal editor

USAGE:
  pascal-mcp [--stdio | --http --port <n>] [--scene <path>]

OPTIONS:
  --stdio          Use stdio transport (default)
  --http           Use Streamable HTTP transport
  --port <n>       HTTP port (default 3917)
  --host <host>    HTTP bind host (default 127.0.0.1)
  --auth-token <t> Bearer token required for HTTP calls
  --cors-origin <o> Repeatable allowed HTTP CORS origin
  --scene <path>   Initial scene JSON to load
  --version        Print version
  --help           Print this help
`

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      stdio: { type: 'boolean', default: false },
      http: { type: 'boolean', default: false },
      port: { type: 'string', default: '3917' },
      host: { type: 'string', default: '127.0.0.1' },
      'auth-token': { type: 'string' },
      'cors-origin': { type: 'string', multiple: true, default: [] },
      scene: { type: 'string' },
      help: { type: 'boolean', default: false },
      version: { type: 'boolean', default: false },
    },
  })

  if (values.help) {
    console.log(HELP)
    process.exit(0)
  }

  if (values.version) {
    console.log(version)
    process.exit(0)
  }

  setSdfChecks(sdfChecksFromEnv(process.env.PASCAL_SDF_CHECKS))
  const store = await createSceneStore()
  const createServer = () => {
    // A scene for each connection: two agents on one server never edit each other's.
    const bridge = new SceneBridge({ runtime: createSceneRuntime('an MCP session') })
    if (values.scene) bridge.loadJSON(readFileSync(values.scene, 'utf8'))
    else bridge.loadDefault()
    bridge.clearHistory()
    return createPascalMcpServer({
      bridge,
      store,
      geometryScripts: localGeometryScripts(resolveDefaultDatabasePath()),
    })
  }

  if (values.http) {
    const portNum = Number.parseInt(values.port ?? '3917', 10)
    if (!Number.isFinite(portNum) || portNum < 0 || portNum > 65_535) {
      throw new Error(`invalid --port value: ${values.port}`)
    }
    const handle = await connectHttp(createServer, portNum, {
      host: values.host,
      authToken: values['auth-token'],
      allowedOrigins: values['cors-origin'],
      ...(process.env.PASCAL_INSTANCE_ID
        ? {
            health: {
              version: process.env.PASCAL_RUNTIME_VERSION ?? version,
              instanceId: process.env.PASCAL_INSTANCE_ID,
            },
          }
        : {}),
    })
    console.error(`[pascal-mcp] HTTP server listening on ${handle.host}:${handle.port}`)
    const shutdown = async () => {
      try {
        await handle.close()
      } finally {
        process.exit(0)
      }
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  } else {
    // --stdio is the default when no transport flag is passed.
    connectStdio(createServer)
    console.error('[pascal-mcp] stdio server running')
  }
}

main().catch((err) => {
  console.error('[pascal-mcp] fatal:', err instanceof Error ? (err.stack ?? err.message) : err)
  process.exit(1)
})
