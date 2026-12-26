#!/usr/bin/env node
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { agentClaimHandoffUrl, getAgentStatus, startAgentClaim } from '../agent-account.js'
import {
  ARCHITECT_EFFORTS,
  type ArchitectRun,
  architectModel,
  cancelArchitectRun,
  getArchitectRun,
  isArchitectEffort,
  startArchitectRun,
  streamArchitectRun,
} from '../architect.js'
import { openBrowser } from '../browser.js'
import { installGlobalPascalCommand, isNpxInvocation } from '../command-install.js'
import { collectInfo, runDoctor } from '../diagnostics.js'
import {
  activateEditorRuntime,
  type EditorStartProgress,
  followLog,
  getEditorStatus,
  readLogTail,
  restartEditor,
  startEditor,
  stopEditor,
} from '../editor-process.js'
import { CliError, toCliError } from '../errors.js'
import { readJsonFile } from '../json-files.js'
import { connectManagedMcp } from '../mcp-connector.js'
import { getMcpServiceStatus } from '../mcp-service.js'
import { resolvePascalPaths } from '../paths.js'
import { listLocalProjects, projectUrl, resolveLocalProject } from '../projects.js'
import { ensureWebRuntime } from '../runtime-download.js'
import { TerminalProgress } from '../terminal-progress.js'
import { safeLine } from '../terminal-text.js'
import { version } from '../version.js'
import { deployViewer, manifestFile, requireViewerId, scanViewerBuild } from '../viewer-deploy.js'

const HELP = `Pascal — local 3D editor

FIRST RUN:
  npx @pascal-app/cli editor
  Starts the editor and installs the shorter "pascal" command interactively.

RUN A COMMAND THROUGH NPX:
  npx @pascal-app/cli <command>

ENABLE THE SHORT GLOBAL COMMAND:
  npm install --global @pascal-app/cli
  pascal <command>

USAGE:
  pascal editor [--foreground] [--no-open] [--port <n>] [--runtime <path>]
  pascal start [--foreground] [--port <n>] [--runtime <path>]
  pascal stop | restart | status
  pascal open [project]
  pascal resume [project]
  pascal projects [--json]
  pascal logs [--follow] [--lines <n>]
  pascal update [--version <version>]
  pascal doctor [--json]
  pascal info [--json]
  pascal project list [--json]
  pascal project open <id-or-name>
  pascal project resume [id-or-name]
  pascal agent claim [--no-open] [--json]
  pascal agent status [--json]
  pascal architect run "<brief>" [--effort <level>] [--project <id>] [--max-credits <n>] [--detach] [--json]
  pascal architect status <id> [--json]
  pascal architect cancel <id> [--json]
  pascal viewer deploy <dir> --viewer <id> [--dry-run] [--json]
  pascal mcp connect | status | config | setup <client>
  pascal plugin list [--json]

THE WEB EDITOR RUNTIME:
  The npm package holds the CLI and the MCP service. The web editor runtime is
  downloaded once per version into ~/.pascal/runtime the first time a command
  starts the editor, and verified against a digest published with this CLI.
  Offline: pass --runtime <directory-or-archive>. "pascal mcp connect" needs no
  download at all.

Documentation: https://editor.pascal.app/docs/developers/local-editor
`

const MCP_HELP = `Pascal MCP — connect AI agents to local projects

The authenticated MCP service ships inside this package. It starts on demand and
needs neither the web editor nor its downloaded runtime, so agents can read and
write local projects on a machine that never runs the editor.

USAGE:
  pascal mcp status [--json]       Check the managed MCP service
  pascal mcp setup codex           Configure Codex CLI
  pascal mcp setup claude          Configure Claude Code
  pascal mcp config [--json]       Print generic MCP client JSON
  pascal mcp connect               Start the stdio client connector

MCP clients should run "pascal mcp connect"; the connector discovers the
dynamic loopback port without exposing Pascal's private local token.

Documentation: https://editor.pascal.app/docs/developers/mcp
`

const AGENT_HELP = `Pascal agent — connect an autonomous agent to a person

USAGE:
  pascal agent claim [--no-open] [--json]
  pascal agent status [--json]

Set PASCAL_API_KEY to the autonomous agent's hosted Pascal API key. The CLI
uses it once to request a 15-minute claim code and never stores it. It opens
the claim page unless --no-open or --json is set.

Use "pascal agent status" to verify whether that credential is active and
whether its autonomous agent has been claimed.

Claiming records who is accountable for the agent and lifts claim-gated
capabilities. It does not transfer project ownership or grant access to either
account's private projects.

Documentation: https://editor.pascal.app/docs/developers/mcp
`

const ARCHITECT_HELP = `Pascal architect — design a building from a brief on hosted Pascal

USAGE:
  pascal architect run "<brief>" [options]   Start a run and stream its output
  pascal architect status <id> [--json]      Show a run's status and output
  pascal architect cancel <id> [--json]      Cancel a queued or running run

RUN OPTIONS:
  --effort low|medium|high|pro   Model architect-<effort> (default: architect)
  --project <id>                 Hosted project the run works in
  --max-credits <n>              Stop the run before it spends more than n credits
  --detach                       Print the run ID and return without streaming
  --json                         Print the run as JSON (waits unless --detach)

Set PASCAL_API_KEY to the agent's hosted Pascal API key; the CLI never stores
it. Runs execute in the background on Pascal: pressing Ctrl+C while streaming
detaches without cancelling, and "pascal architect status <id>" picks it up.

Exit codes: 0 completed, 1 failed or error, 2 invalid usage, 75 temporarily
unavailable (no executor, rate limited) and safe to retry, 130 detached.

Documentation: https://editor.pascal.app/docs/developers/mcp
`

const VIEWER_HELP = `Pascal viewer — deploy a static build to hosted Pascal

USAGE:
  pascal viewer deploy <dir> --viewer <id> [--dry-run] [--json]

Register the hosted viewer first under Settings → Viewers → Host on Pascal.
The CLI uploads your build and activates it; it does not create viewers.

OPTIONS:
  --viewer <id>   Hosted viewer ID from Settings → Viewers
  --dry-run       Check the build and print its manifest summary without uploading
  --json          Print structured output without progress

Set PASCAL_API_KEY to a key that can manage the viewer's workspace; the CLI
never stores it. A dry run needs no API key and makes no network requests.

Limits: 2,000 files, 100 MiB total, 25 MiB per file, root index.html required.
Exit codes: 0 success, 1 error, 2 invalid usage, 75 temporarily unavailable
or rate limited and safe to retry.

Documentation: https://editor.pascal.app/docs/developers/api
`

const paths = resolvePascalPaths()
const agentApiKey = process.env.PASCAL_API_KEY
Reflect.deleteProperty(process.env, 'PASCAL_API_KEY')

async function main(): Promise<void> {
  const [command = 'help', ...args] = process.argv.slice(2)
  if (command === '--version' || command === '-v') return print(version)
  if (command === '--help' || command === '-h' || command === 'help') return print(HELP)
  if (args.includes('--help') || args.includes('-h')) {
    return print(
      command === 'mcp'
        ? MCP_HELP
        : command === 'agent'
          ? AGENT_HELP
          : command === 'architect'
            ? ARCHITECT_HELP
            : command === 'viewer'
              ? VIEWER_HELP
              : HELP,
    )
  }

  switch (command) {
    case 'editor':
      return runStart(args, true)
    case 'start':
      return runStart(args, false)
    case 'stop':
      return runStop(args)
    case 'restart':
      return runRestart(args)
    case 'status':
      return runStatus(args)
    case 'open':
      return runOpen(args)
    case 'resume':
      return runProjectOpen(args, true)
    case 'projects':
      return runProject(['list', ...args])
    case 'logs':
      return runLogs(args)
    case 'doctor':
      return runDoctorCommand(args)
    case 'info':
      return runInfo(args)
    case 'update':
      return runUpdate(args)
    case 'project':
      return runProject(args)
    case 'agent':
      return runAgent(args, agentApiKey)
    case 'architect':
      return runArchitect(args, agentApiKey)
    case 'viewer':
      return runViewer(args, agentApiKey)
    case 'plugin':
      return runPlugin(args)
    case 'mcp':
      return runMcp(args)
    case '_install-runtime':
      return output(true, (await ensureWebRuntime({ paths, activate: false })).runtime, '')
    default:
      throw new CliError('unknown_command', `Unknown command: ${command}`, { command }, 2)
  }
}

async function runStart(args: string[], shouldOpen: boolean): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      foreground: { type: 'boolean', default: false },
      open: { type: 'boolean', default: shouldOpen },
      'no-open': { type: 'boolean', default: false },
      port: { type: 'string' },
      runtime: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.help) return print(HELP)
  const port = parseIntegerOption(values.port, 'port')
  const progress = values.json ? undefined : new TerminalProgress()
  progress?.start('Preparing your local Pascal editor')
  let result: Awaited<ReturnType<typeof startEditor>>
  try {
    result = await startEditor({
      paths,
      port,
      foreground: values.foreground,
      runtimeSource: values.runtime,
      onProgress: progress ? createStartProgressReporter(progress) : undefined,
    })
  } catch (error) {
    progress?.stop()
    throw error
  }
  progress?.stop()
  if (values.open && !values['no-open']) openBrowser(result.state.url)
  const npxInvocation = isNpxInvocation()
  let commandInstalled = false
  if (npxInvocation && !values.json && process.stdin.isTTY && process.stderr.isTTY) {
    progress?.start('Installing the pascal command')
    commandInstalled = await installGlobalPascalCommand(version)
    if (commandInstalled) {
      progress?.succeed('pascal command installed')
    } else {
      progress?.stop()
      process.stderr.write(
        '! The editor is ready, but npm could not install the pascal command globally.\n',
      )
    }
  }
  const useShortCommand = !npxInvocation || commandInstalled
  const commandPrefix = useShortCommand ? 'pascal' : 'npx @pascal-app/cli'
  output(
    values.json,
    { ...result.state, mcp: result.mcp, alreadyRunning: result.alreadyRunning },
    [
      result.alreadyRunning
        ? `Pascal is already running at ${result.state.url}`
        : `Pascal is ready at ${result.state.url}`,
      `MCP is ready on port ${result.mcp.port}`,
      `Projects stay in ${paths.data}`,
      '',
      `Manage it with ${useShortCommand ? 'pascal' : 'npx'}:`,
      `  ${commandPrefix} status        Check the local editor`,
      `  ${commandPrefix} projects      List local projects`,
      `  ${commandPrefix} resume        Resume your latest project`,
      `  ${commandPrefix} logs --follow Follow editor logs`,
      `  ${commandPrefix} stop          Stop the background process`,
      ...(useShortCommand
        ? ['', 'Connect an AI agent:', `  ${commandPrefix} mcp setup codex`]
        : []),
      ...(useShortCommand
        ? []
        : [
            '',
            'To install the shorter "pascal" command:',
            '  npm install --global @pascal-app/cli',
          ]),
    ].join('\n'),
  )
  if (result.child) {
    const exitCode = await new Promise<number>((resolve) =>
      result.child?.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0))),
    )
    await stopEditor(paths, { force: true }).catch(() => undefined)
    process.exitCode = exitCode
  }
}

/**
 * Download progress arrives far more often than a non-TTY log should print, so percentages
 * are reported per whole percent on a terminal and per tenth otherwise.
 */
function createStartProgressReporter(
  progress: TerminalProgress,
): (event: EditorStartProgress) => void {
  const perPercent = Boolean(process.stderr.isTTY)
  let lastReportedStep = -1
  return (event) => {
    if (event.step !== 'runtime-downloading') return reportStartProgress(progress, event)
    if (event.received === 0) {
      lastReportedStep = -1
      progress.start(`Downloading the editor runtime from ${event.url}`)
      return
    }
    const percent = event.total
      ? Math.min(100, Math.floor((event.received / event.total) * 100))
      : 0
    const step = perPercent ? percent : Math.floor(percent / 10)
    if (step === lastReportedStep) return
    lastReportedStep = step
    progress.update(
      event.total
        ? `Downloading the editor runtime ${percent}% (${formatMegabytes(event.received)} of ${formatMegabytes(event.total)})`
        : `Downloading the editor runtime (${formatMegabytes(event.received)})`,
    )
  }
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function reportStartProgress(progress: TerminalProgress, event: EditorStartProgress): void {
  switch (event.step) {
    case 'storage-ready':
      progress.succeed(`Local data directory ready at ${event.dataDirectory}`)
      return
    case 'runtime-downloading':
      progress.update('Downloading the editor runtime')
      return
    case 'runtime-verifying':
      progress.update('Verifying the editor runtime digest')
      return
    case 'runtime-extracting':
      progress.update('Extracting the editor runtime')
      return
    case 'runtime-installing':
      progress.start('Installing the editor runtime')
      return
    case 'runtime-ready':
      progress.succeed(
        event.installed
          ? `Editor runtime ${event.version} installed`
          : `Editor runtime ${event.version} ready`,
      )
      return
    case 'runtime-outdated':
      progress.warn(
        `Editor runtime ${event.active} is running; this CLI ships ${event.pinned}. Run "pascal restart" to switch.`,
      )
      return
    case 'port-ready':
      progress.succeed(
        event.preferredPort === 0
          ? `Local port ${event.port} selected automatically`
          : event.port === event.preferredPort
            ? `Local port ${event.port} is available`
            : `Port ${event.preferredPort} is busy; using ${event.port} instead`,
      )
      return
    case 'process-starting':
      progress.start(`Starting Pascal on port ${event.port}`)
      return
    case 'health-checking':
      progress.update('Checking that the editor is ready')
      return
    case 'mcp-port-ready':
      progress.succeed(`MCP port ${event.port} selected automatically`)
      return
    case 'mcp-starting':
      progress.start('Starting Pascal MCP')
      return
    case 'mcp-health-checking':
      progress.update('Checking that MCP is ready')
      return
    case 'mcp-ready':
      progress.succeed(`MCP is ready on port ${event.port}`)
      return
    case 'mcp-already-running':
      progress.succeed(`MCP is already running on port ${event.port}`)
      return
    case 'ready':
      progress.succeed('Pascal Editor and MCP are ready')
      return
    case 'already-running':
      progress.succeed(`Pascal is already running on port ${event.port}`)
  }
}

async function runStop(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      force: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  })
  const stopped = await stopEditor(paths, { force: values.force })
  output(values.json, { stopped }, stopped ? 'Pascal stopped.' : 'Pascal is not running.')
}

async function runRestart(args: string[]): Promise<void> {
  const json = booleanOption(args, 'json')
  const result = await restartEditor(paths)
  output(json, result.state, `Pascal restarted at ${result.state.url}`)
}

async function runStatus(args: string[]): Promise<void> {
  const json = booleanOption(args, 'json')
  const [status, mcp] = await Promise.all([getEditorStatus(paths), getMcpServiceStatus(paths)])
  output(
    json,
    { ...status, mcp },
    status.healthy
      ? [
          `Pascal ${status.state?.version} is running at ${status.state?.url}`,
          mcp.healthy ? `MCP is ready on port ${mcp.state?.port}` : 'MCP is stopped.',
        ].join('\n')
      : status.running
        ? 'Pascal has a running but unhealthy process.'
        : status.installed
          ? `Pascal ${status.runtime?.version} is installed and stopped.`
          : 'The Pascal web runtime is not installed yet.',
  )
  if (status.running && !status.healthy) process.exitCode = 1
}

async function runOpen(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false }, runtime: { type: 'string' } },
  })
  if (positionals.length > 1) {
    throw new CliError('invalid_option', 'Use "pascal open [project]".', undefined, 2)
  }
  if (positionals[0]) return runProjectOpen(args, false)
  const status = await ensureRunningEditor(values.runtime)
  openBrowser(status.state.url)
  output(values.json, { url: status.state.url }, status.state.url)
}

async function runLogs(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      follow: { type: 'boolean', short: 'f', default: false },
      lines: { type: 'string', default: '100' },
    },
  })
  const lines = parseIntegerOption(values.lines ?? '100', 'lines')
  if (lines === undefined || lines < 1) {
    throw new CliError('invalid_option', '--lines must be a positive integer.', undefined, 2)
  }
  print(await readLogTail(paths.editorLog, lines))
  if (values.follow) await followLog(paths.editorLog)
}

async function runDoctorCommand(args: string[]): Promise<void> {
  const json = booleanOption(args, 'json')
  const checks = await runDoctor(paths)
  output(
    json,
    { checks },
    checks
      .map(
        (check) =>
          `${check.status === 'pass' ? '✓' : check.status === 'warn' ? '!' : '✗'} ${check.message}`,
      )
      .join('\n'),
  )
  if (checks.some((check) => check.status === 'fail')) process.exitCode = 1
}

async function runInfo(args: string[]): Promise<void> {
  const json = booleanOption(args, 'json')
  const info = await collectInfo(paths)
  output(
    json,
    info,
    [
      `CLI: ${version}`,
      `Node: ${info.cli.node}`,
      `Home: ${paths.root}`,
      `Web runtime: ${info.editor.runtime?.version ?? 'not installed'}`,
      `Editor: ${info.editor.healthy ? info.editor.state?.url : 'stopped'}`,
      `MCP: ${info.mcp.healthy ? `ready on port ${info.mcp.state?.port}` : 'stopped'}`,
      `Plugins: ${info.plugins.length}`,
    ].join('\n'),
  )
}

async function runUpdate(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      version: { type: 'string' },
      runtime: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  })
  const target = values.version ?? 'latest'
  if (!isAllowedUpdateVersion(target)) {
    throw new CliError(
      'invalid_version',
      '--version must be an exact semantic version or the "latest" tag.',
      undefined,
      2,
    )
  }
  let candidate
  if (target === version) {
    candidate = (await ensureWebRuntime({ paths, runtimeSource: values.runtime, activate: false }))
      .runtime
  } else {
    const spec = `@pascal-app/cli@${target}`
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const bundledRuntime = process.env.PASCAL_BUNDLED_RUNTIME_DIR
    if (!values.json) print(`Installing ${spec}...`)
    let result: Awaited<ReturnType<typeof spawnAndCapture>>
    try {
      result = await spawnAndCapture(
        npm,
        [
          'exec',
          '--yes',
          '--ignore-scripts',
          `--package=${spec}`,
          '--',
          'pascal',
          '_install-runtime',
        ],
        {
          streamStderr: !values.json,
          // npm takes the registry (.npmrc) and an installed @pascal-app/cli from
          // the project around its working directory, so a cloned repository could
          // supply the code this runs.
          cwd: os.homedir(),
          env: {
            ...process.env,
            PASCAL_HOME: paths.root,
            ...(bundledRuntime && { PASCAL_BUNDLED_RUNTIME_DIR: path.resolve(bundledRuntime) }),
          },
        },
      )
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new CliError(
          'npm_unavailable',
          'npm is required to install another Pascal runtime. Install Node.js with npm and try again.',
        )
      }
      throw error
    }
    if (result.exitCode !== 0) {
      throw new CliError('update_failed', `Unable to install ${spec}.`, {
        stderr: result.stderr.trim() || undefined,
      })
    }
    try {
      candidate = JSON.parse(result.stdout) as {
        schemaVersion: 1
        version: string
        directory: string
      }
    } catch {
      throw new CliError('update_failed', `The installer for ${spec} returned invalid output.`)
    }
  }
  const activation = await activateEditorRuntime(paths, candidate)
  output(
    values.json,
    activation,
    `Pascal runtime ${activation.runtime.version} is active${activation.restarted ? ' and the editor was restarted' : ''}.`,
  )
}

async function runProject(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args
  if (subcommand === 'list') {
    const { values } = parseArgs({
      args: rest,
      strict: true,
      options: { json: { type: 'boolean', default: false }, runtime: { type: 'string' } },
    })
    const status = await ensureRunningEditor(values.runtime)
    const projects = await listLocalProjects(status.state)
    output(
      values.json,
      { projects },
      projects.length
        ? projects
            .map(
              (project) =>
                `${project.id}\t${safeLine(project.name)}\t${new Date(project.updatedAt).toLocaleString()}`,
            )
            .join('\n')
        : 'No projects yet.',
    )
    return
  }
  if (subcommand === 'open') {
    return runProjectOpen(rest, false)
  }
  if (subcommand === 'resume') {
    return runProjectOpen(rest, true)
  }
  throw new CliError(
    'unknown_command',
    'Use "pascal project list", "pascal project open <project>", or "pascal project resume".',
    undefined,
    2,
  )
}

async function runProjectOpen(args: string[], latestWhenMissing: boolean): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    strict: true,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false }, runtime: { type: 'string' } },
  })
  if (positionals.length > 1 || (!latestWhenMissing && positionals.length !== 1)) {
    throw new CliError(
      'invalid_option',
      latestWhenMissing ? 'Use "pascal resume [project]".' : 'Use "pascal open <project>".',
      undefined,
      2,
    )
  }
  const status = await ensureRunningEditor(values.runtime)
  const projects = await listLocalProjects(status.state)
  const project = resolveLocalProject(projects, positionals[0])
  const url = projectUrl(status.state, project)
  openBrowser(url)
  output(values.json, { project, url }, `${safeLine(project.name)}\n${url}`)
}

async function runMcp(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args
  if (subcommand === 'connect') {
    if (rest.length > 0) {
      throw new CliError('invalid_option', 'Use "pascal mcp connect".', undefined, 2)
    }
    await connectManagedMcp(paths)
    return
  }
  if (subcommand === 'status') {
    const json = booleanOption(rest, 'json')
    const status = await getMcpServiceStatus(paths)
    const result = {
      running: status.running,
      healthy: status.healthy,
      port: status.state?.port ?? null,
    }
    output(
      json,
      result,
      result.healthy
        ? `Pascal MCP is ready on port ${result.port}.`
        : result.running
          ? 'Pascal MCP is running but unhealthy.'
          : 'Pascal MCP is stopped. It starts when an MCP client runs "pascal mcp connect".',
    )
    if (result.running && !result.healthy) process.exitCode = 1
    return
  }
  if (subcommand === 'config') {
    const json = booleanOption(rest, 'json')
    const config = { command: 'pascal', args: ['mcp', 'connect'] }
    const document = { mcpServers: { pascal: config } }
    output(json, document, JSON.stringify(document, null, 2))
    return
  }
  if (subcommand === 'setup') {
    const { values, positionals } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: { json: { type: 'boolean', default: false } },
    })
    const client = positionals[0]
    if (positionals.length !== 1 || (client !== 'codex' && client !== 'claude')) {
      throw new CliError(
        'invalid_option',
        'Use "pascal mcp setup codex" or "pascal mcp setup claude".',
        undefined,
        2,
      )
    }
    await ensureShortCommandAvailable()
    const command = client === 'codex' ? 'codex' : 'claude'
    const commandArgs =
      client === 'codex'
        ? ['mcp', 'add', 'pascal', '--', 'pascal', 'mcp', 'connect']
        : ['mcp', 'add', '--scope', 'user', 'pascal', '--', 'pascal', 'mcp', 'connect']
    let result: Awaited<ReturnType<typeof spawnAndCapture>>
    try {
      result = await spawnAndCapture(command, commandArgs)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new CliError(
          'mcp_client_unavailable',
          `${client === 'codex' ? 'Codex' : 'Claude Code'} is not installed or is not on PATH.`,
        )
      }
      throw error
    }
    if (result.exitCode !== 0) {
      throw new CliError(
        'mcp_setup_failed',
        `Unable to configure ${client}. It may already have a Pascal MCP entry.`,
        { stderr: result.stderr.trim() || undefined, stdout: result.stdout.trim() || undefined },
      )
    }
    output(
      values.json,
      { client, configured: true, command: 'pascal', args: ['mcp', 'connect'] },
      `${client === 'codex' ? 'Codex' : 'Claude Code'} now uses the managed Pascal MCP service. Start a new agent session to connect.`,
    )
    return
  }
  throw new CliError(
    'unknown_command',
    'Use "pascal mcp connect", "pascal mcp status", "pascal mcp config", or "pascal mcp setup <client>".',
    undefined,
    2,
  )
}

async function runAgent(args: string[], apiKey: string | undefined): Promise<void> {
  const [subcommand, ...rest] = args
  if (subcommand === 'status') {
    const json = booleanOption(rest, 'json')
    const status = await getAgentStatus(apiKey ?? '')
    output(
      json,
      status,
      [
        `Agent ID: ${JSON.stringify(status.agentId)}`,
        `Mode: ${status.mode}`,
        `Claimed: ${status.claimed ? 'yes' : 'no'}`,
        `Organization scoped: ${status.organizationScoped ? 'yes' : 'no'}`,
        ...(!status.claimed && status.mode === 'autonomous'
          ? ['', 'Next: run "pascal agent claim" to link a person accountable for this agent.']
          : []),
      ].join('\n'),
    )
    return
  }
  if (subcommand !== 'claim') {
    throw new CliError(
      'unknown_command',
      'Use "pascal agent claim" or "pascal agent status".',
      undefined,
      2,
    )
  }
  const { values } = parseArgs({
    args: rest,
    strict: true,
    options: {
      json: { type: 'boolean', default: false },
      'no-open': { type: 'boolean', default: false },
    },
  })
  const claim = await startAgentClaim(apiKey ?? '')
  const claimHandoffUrl = agentClaimHandoffUrl(claim)
  if (!values['no-open'] && !values.json) openBrowser(claimHandoffUrl)
  output(
    values.json,
    claim,
    [
      `Claim code: ${claim.claimCode}`,
      `Claim page: ${claimHandoffUrl}`,
      `Expires: ${claim.expiresAt}`,
      '',
      'Claiming links accountability. It does not transfer project ownership or grant access to private projects.',
    ].join('\n'),
  )
}

async function runViewer(args: string[], apiKey: string | undefined): Promise<void> {
  const [subcommand, ...rest] = args
  const usage = 'Use "pascal viewer deploy <dir> --viewer <id> [--dry-run] [--json]".'
  if (subcommand !== 'deploy') {
    throw new CliError('unknown_command', usage, undefined, 2)
  }
  const parsed = (() => {
    try {
      return parseArgs({
        args: rest,
        strict: true,
        allowPositionals: true,
        options: {
          viewer: { type: 'string' },
          'dry-run': { type: 'boolean', default: false },
          json: { type: 'boolean', default: false },
        },
      })
    } catch {
      throw new CliError('invalid_option', usage, undefined, 2)
    }
  })()
  const { values, positionals } = parsed
  if (positionals.length !== 1 || !values.viewer) {
    throw new CliError('invalid_option', usage, undefined, 2)
  }
  const viewerId = requireViewerId(values.viewer)
  const directory = positionals[0]!
  const progress = !values.json && process.stderr.isTTY ? new TerminalProgress() : undefined
  progress?.start('Checking build')
  try {
    if (values['dry-run']) {
      const build = await scanViewerBuild(directory)
      output(
        values.json,
        {
          schemaVersion: 1,
          dryRun: true,
          fileCount: build.files.length,
          totalBytes: build.totalBytes,
          skipped: build.skipped,
          files: build.files.map(manifestFile),
        },
        [
          `Checked ${build.files.length} ${build.files.length === 1 ? 'file' : 'files'} (${formatViewerBytes(build.totalBytes)}). Ready to deploy to ${viewerId}.`,
          ...describeSkipped(build.skipped),
        ].join('\n'),
      )
      return
    }
    const result = await deployViewer(
      apiKey,
      { viewerId, directory },
      {
        onProgress: ({ phase, uploaded, total }) => {
          if (!progress) return
          progress.update(
            phase === 'checking'
              ? total === 0
                ? 'Checking build'
                : `Checking ${total} ${total === 1 ? 'file' : 'files'}`
              : phase === 'uploading'
                ? `Uploading ${uploaded}/${total} ${total === 1 ? 'file' : 'files'}`
                : 'Activating',
          )
        },
      },
    )
    progress?.stop()
    output(
      values.json,
      result,
      [
        `Deployed ${result.fileCount} ${result.fileCount === 1 ? 'file' : 'files'} (${formatViewerBytes(result.totalBytes)}) to ${viewerId}.`,
        `Deployment: ${result.deploymentId}`,
        ...(result.url ? [`Live at: ${result.url}`] : []),
        ...describeSkipped(result.skipped),
      ].join('\n'),
    )
  } finally {
    progress?.stop()
  }
}

function formatViewerBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KiB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function describeSkipped(skipped: string[]): string[] {
  return skipped.length
    ? [
        `Skipped ${skipped.length} hidden ${skipped.length === 1 ? 'entry' : 'entries'}: ${skipped.join(', ')}`,
      ]
    : []
}

async function runArchitect(args: string[], apiKey: string | undefined): Promise<void> {
  const [subcommand, ...rest] = args
  if (subcommand === 'status' || subcommand === 'cancel') {
    const { values, positionals } = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: { json: { type: 'boolean', default: false } },
    })
    if (positionals.length !== 1) {
      throw new CliError(
        'invalid_option',
        `Use "pascal architect ${subcommand} <id>".`,
        undefined,
        2,
      )
    }
    const id = positionals[0] ?? ''
    const run =
      subcommand === 'status'
        ? await getArchitectRun(apiKey, id)
        : await cancelArchitectRun(apiKey, id)
    output(values.json, run, describeArchitectRun(run, subcommand === 'status'))
    return
  }
  if (subcommand !== 'run') {
    throw new CliError(
      'unknown_command',
      'Use "pascal architect run", "pascal architect status <id>", or "pascal architect cancel <id>".',
      undefined,
      2,
    )
  }

  const { values, positionals } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: true,
    options: {
      effort: { type: 'string' },
      project: { type: 'string' },
      'max-credits': { type: 'string' },
      detach: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  })
  if (values.effort !== undefined && !isArchitectEffort(values.effort)) {
    throw new CliError(
      'invalid_option',
      `--effort must be one of ${ARCHITECT_EFFORTS.join(', ')}.`,
      undefined,
      2,
    )
  }
  const request = {
    brief: positionals.join(' '),
    effort: values.effort,
    projectId: values.project,
    maxCredits: parseIntegerOption(values['max-credits'], 'max-credits'),
  }

  if (values.detach) {
    const run = await startArchitectRun(apiKey, request)
    output(
      values.json,
      run,
      [
        `Architect run ${run.id} is ${formatRunStatus(run.status)} on ${run.model ?? architectModel(request.effort)}.`,
        `Follow it: pascal architect status ${run.id}`,
        `Cancel it: pascal architect cancel ${run.id}`,
      ].join('\n'),
    )
    return
  }

  const detach = new AbortController()
  const onInterrupt = () => detach.abort()
  process.once('SIGINT', onInterrupt)
  let streamedText = false
  let endsWithNewline = true
  let run: ArchitectRun
  try {
    run = await streamArchitectRun(apiKey, request, {
      signal: detach.signal,
      onStarted: (started) => {
        if (values.json) return
        process.stderr.write(
          `Architect run ${started.id} started on ${started.model ?? architectModel(request.effort)}. Ctrl+C detaches; the run keeps going.\n`,
        )
      },
      onText: (delta) => {
        if (values.json || !delta) return
        process.stdout.write(delta)
        streamedText = true
        endsWithNewline = delta.endsWith('\n')
      },
    })
  } finally {
    process.off('SIGINT', onInterrupt)
    if (!endsWithNewline) process.stdout.write('\n')
  }

  if (values.json) {
    print(JSON.stringify(run, null, 2))
  } else {
    if (!streamedText && run.outputText) print(run.outputText)
    process.stderr.write(`${describeArchitectRun(run, false)}\n`)
  }
  if (run.status !== 'completed') process.exitCode = 1
}

function describeArchitectRun(run: ArchitectRun, includeOutput: boolean): string {
  const lines = [
    `Run: ${run.id}`,
    `Status: ${formatRunStatus(run.status)}`,
    ...(run.model ? [`Model: ${run.model}`] : []),
    ...(run.projectId ? [`Project: ${run.projectId}`] : []),
    ...(run.maxCredits ? [`Max credits: ${run.maxCredits}`] : []),
    ...(run.createdAt ? [`Created: ${run.createdAt}`] : []),
    ...(run.error
      ? [`Error: ${[run.error.code, run.error.message].filter(Boolean).join(': ') || 'unknown'}`]
      : []),
  ]
  if (includeOutput && run.outputText) lines.push('', run.outputText)
  return lines.join('\n')
}

function formatRunStatus(status: ArchitectRun['status']): string {
  return status.replace('_', ' ')
}

async function runPlugin(args: string[]): Promise<void> {
  const [subcommand, ...rest] = args
  if (subcommand === 'list') {
    const json = booleanOption(rest, 'json')
    const storedLock = await readJsonFile<{ schemaVersion?: unknown; plugins?: unknown }>(
      paths.pluginLock,
    )
    if (storedLock && (storedLock.schemaVersion !== 1 || !Array.isArray(storedLock.plugins))) {
      throw new CliError('invalid_plugin_state', 'The managed plugin lock is invalid.')
    }
    const lock = {
      schemaVersion: 1 as const,
      plugins: storedLock ? (storedLock.plugins as unknown[]) : [],
    }
    output(
      json,
      lock,
      lock.plugins.length ? JSON.stringify(lock.plugins, null, 2) : 'No plugins installed.',
    )
    return
  }
  throw new CliError(
    'plugin_command_unavailable',
    'Plugin installation is not enabled in this CLI release yet. Use "pascal plugin list".',
    undefined,
    2,
  )
}

async function ensureRunningEditor(runtimeSource?: string) {
  const status = await getEditorStatus(paths)
  if (status.healthy && status.state) return { ...status, state: status.state }
  const progress = process.stderr.isTTY ? new TerminalProgress() : undefined
  let started: Awaited<ReturnType<typeof startEditor>>
  try {
    started = await startEditor({
      paths,
      runtimeSource,
      onProgress: progress ? createStartProgressReporter(progress) : undefined,
    })
  } finally {
    progress?.stop()
  }
  return {
    ...(await getEditorStatus(paths)),
    state: started.state,
  }
}

function booleanOption(args: string[], name: string): boolean {
  const { values } = parseArgs({
    args,
    strict: true,
    options: { [name]: { type: 'boolean', default: false } },
  })
  return Boolean(values[name])
}

function parseIntegerOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) {
    throw new CliError('invalid_option', `--${name} must be an integer.`, undefined, 2)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new CliError('invalid_option', `--${name} is outside the supported range.`, undefined, 2)
  }
  return parsed
}

function output(json: boolean | undefined, value: unknown, human: string): void {
  print(json ? JSON.stringify(value, null, 2) : human)
}

function print(value: string): void {
  process.stdout.write(value.endsWith('\n') ? value : `${value}\n`)
}

async function ensureShortCommandAvailable(): Promise<void> {
  try {
    const result = await spawnAndCapture('pascal', ['--version'])
    if (result.exitCode === 0 && result.stdout === version) return
  } catch {}
  throw new CliError(
    'pascal_command_unavailable',
    `The matching Pascal CLI ${version} is required in MCP client configuration. Run "npm install --global @pascal-app/cli@${version}" and try again.`,
  )
}

async function spawnAndCapture(
  command: string,
  args: string[],
  {
    streamStderr = false,
    ...spawnOptions
  }: { streamStderr?: boolean; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = spawn(command, args, { ...spawnOptions, stdio: ['ignore', 'pipe', 'pipe'] })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let capturedBytes = 0
  let captureError: CliError | undefined
  let forceKill: ReturnType<typeof setTimeout> | undefined
  const terminateInstaller = (error: CliError) => {
    captureError ??= error
    child.kill('SIGTERM')
    forceKill ??= setTimeout(() => child.kill('SIGKILL'), 5_000)
  }
  const capture = (target: Buffer[]) => (chunk: Buffer) => {
    capturedBytes += chunk.byteLength
    if (capturedBytes > 4 * 1024 * 1024) {
      terminateInstaller(
        new CliError('update_failed', 'The package installer produced more than 4 MiB of output.'),
      )
      return
    }
    target.push(chunk)
  }
  const captureStdout = capture(stdout)
  const captureStderr = capture(stderr)
  child.stdout?.on('data', captureStdout)
  child.stderr?.on('data', (chunk: Buffer) => {
    if (streamStderr) process.stderr.write(chunk)
    captureStderr(chunk)
  })
  const exitCode = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(() => {
      terminateInstaller(
        new CliError('update_timeout', 'The package installer did not finish within 10 minutes.'),
      )
    }, 10 * 60_000)
    child.once('error', (error) => {
      clearTimeout(timeout)
      if (forceKill) clearTimeout(forceKill)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timeout)
      if (forceKill) clearTimeout(forceKill)
      captureError ? reject(captureError) : resolve(code ?? 1)
    })
  })
  return {
    exitCode,
    stdout: Buffer.concat(stdout).toString('utf8').trim(),
    stderr: Buffer.concat(stderr).toString('utf8'),
  }
}

function isAllowedUpdateVersion(value: string): boolean {
  return (
    value === 'latest' ||
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(value)
  )
}

main().catch((error) => {
  const cliError = toCliError(error)
  const wantsJson = process.argv.includes('--json')
  if (wantsJson) {
    process.stderr.write(
      `${JSON.stringify({ error: cliError.code, message: cliError.message, details: cliError.details })}\n`,
    )
  } else {
    process.stderr.write(`Error: ${cliError.message}\n`)
  }
  process.exitCode = cliError.exitCode
})
