import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { chatGptPackageEntries, chatGptSkillNames } from './chatgpt-plugin-package'
import { validateClaudeMcpPolicy } from './claude-mcp-config-policy'
import { validateClawHubIgnorePolicy } from './clawhub-ignore-policy'
import { validateCursorPluginPackage } from './cursor-plugin-policy'
import {
  EXPECTED_OPENAI_TOOL_ANNOTATIONS,
  validateOpenAiToolAnnotationPacket,
} from './openai-tool-annotation-policy'
import { isPathInside } from './path-containment'
import {
  collectSkillDiscoveryEntries,
  validatePublicSkillDiscoverySurface,
} from './public-skill-discovery-policy'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skillNames = ['pascal-3d', 'architect'] as const
const skillVersions = new Map<string, string>()
const portablePluginSchema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const portableMcpSchema = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
const cursorMcpConfigPath = './.cursor-plugin/mcp.json'
const semverPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const openAiListingLimits = {
  displayName: 30,
  shortDescription: 30,
  longDescription: 4000,
  developerName: 80,
} as const
const openAiDefaultPromptLimit = 128
const openAiCapabilityLimit = 20
const openAiCapabilityLengthLimit = 120
const openAiListingUrlLimit = 1024
const openAiImageByteLimit = 5 * 1024 * 1024
const openAiInterfaceFields = new Set([
  'displayName',
  'shortDescription',
  'longDescription',
  'developerName',
  'category',
  'capabilities',
  'websiteURL',
  'supportURL',
  'privacyPolicyURL',
  'termsOfServiceURL',
  'defaultPrompt',
  'brandColor',
  'composerIcon',
  'logo',
  'screenshots',
])
const openAiCategories = new Set([
  'Productivity',
  'Creativity',
  'Developer Tools',
  'Business & Operations',
  'Data & Analytics',
  'Communication',
  'Education & Research',
  'Security',
  'Finance',
  'Healthcare',
  'Travel',
  'Entertainment',
  'Other',
])
const failures: string[] = []

function fail(message: string) {
  failures.push(message)
}

function read(path: string): string {
  if (!existsSync(path)) {
    fail(`Missing file: ${relative(root, path)}`)
    return ''
  }
  return readFileSync(path, 'utf8')
}

function hasSupportedText(value: string, allowNewlines = false): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)!
    if (allowNewlines && (codePoint === 10 || codePoint === 13)) continue
    if (
      codePoint <= 31 ||
      (codePoint >= 127 && codePoint <= 159) ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029 ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x206f) ||
      codePoint === 0xfeff
    ) {
      return false
    }
  }
  return true
}

function validateHttpsUrl(value: unknown, label: string, maxLength: number) {
  if (typeof value !== 'string' || !value || value.length > maxLength || !hasSupportedText(value)) {
    fail(`${label} must be supported single-line text no longer than ${maxLength} characters`)
    return
  }
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      fail(`${label} must be an HTTPS URL with a host and no embedded credentials`)
    }
  } catch {
    fail(`${label} must be a valid HTTPS URL`)
  }
}

function validateOpenAiSvg(path: string, label: string) {
  const size = statSync(path).size
  if (size > openAiImageByteLimit) fail(`${label} must not exceed 5 MiB`)
  if (extname(path).toLowerCase() !== '.svg') {
    fail(`${label} must be an SVG so this validator can verify its XML and dimensions`)
    return
  }
  const content = read(path)
  const xmlResult = XMLValidator.validate(content)
  if (xmlResult !== true) {
    fail(`${label} must contain well-formed UTF-8 XML`)
    return
  }
  const parsed = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' }).parse(
    content,
  ) as { svg?: Record<string, unknown> }
  if (!parsed.svg) {
    fail(`${label} XML root element must be <svg>`)
    return
  }
  const svg = parsed.svg
  let width: number | undefined
  let height: number | undefined
  if (typeof svg['@_viewBox'] === 'string') {
    const values = svg['@_viewBox'].trim().split(/[ ,]+/u).map(Number)
    if (values.length === 4 && values.every(Number.isFinite)) {
      width = values[2]
      height = values[3]
    }
  }
  if (width === undefined || height === undefined) {
    if (typeof svg['@_width'] === 'number' && typeof svg['@_height'] === 'number') {
      width = svg['@_width']
      height = svg['@_height']
    }
  }
  if (
    width === undefined ||
    height === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 48 ||
    height < 48 ||
    width !== height
  ) {
    fail(`${label} must declare square numeric SVG dimensions of at least 48 by 48`)
  }
}

function parseJson(path: string): Record<string, unknown> {
  const content = read(path)
  if (!content) return {}
  try {
    return JSON.parse(content) as Record<string, unknown>
  } catch (error) {
    fail(`Invalid JSON in ${relative(root, path)}: ${String(error)}`)
    return {}
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function frontmatter(content: string, path: string): Record<string, string> {
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) {
    fail(`Missing YAML frontmatter in ${relative(root, path)}`)
    return {}
  }
  const fields: Record<string, string> = {}
  for (const line of match[1]!.split('\n')) {
    const entry = line.match(/^([a-z][a-z-]*):\s*(.*)$/)
    if (entry) fields[entry[1]!] = entry[2]!.replace(/^['"]|['"]$/g, '')
  }
  return fields
}

function headingSlug(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]+/gu, '')
    .replace(/ /g, '-')
}

const headingSlugCache = new Map<string, Set<string>>()

function markdownHeadingSlugs(path: string): Set<string> {
  const cached = headingSlugCache.get(path)
  if (cached) return cached
  const slugs = new Set<string>()
  const occurrences = new Map<string, number>()
  let insideFence = false
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      insideFence = !insideFence
      continue
    }
    if (insideFence) continue
    const heading = line.match(/^#{1,6}\s+(.+?)\s*$/)
    if (!heading) continue
    const slug = headingSlug(heading[1]!)
    const seen = occurrences.get(slug) ?? 0
    occurrences.set(slug, seen + 1)
    slugs.add(seen === 0 ? slug : `${slug}-${seen}`)
  }
  headingSlugCache.set(path, slugs)
  return slugs
}

function validateLinks(content: string, path: string) {
  for (const match of content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
    const target = match[1]!
    if (/^(?:https?:|mailto:)/.test(target)) continue
    const hash = target.indexOf('#')
    const targetPath = hash === -1 ? target : target.slice(0, hash)
    const fragment = hash === -1 ? '' : target.slice(hash + 1)
    const file = targetPath ? resolve(dirname(path), targetPath) : path
    if (!existsSync(file)) {
      fail(`Broken link in ${relative(root, path)}: ${target}`)
      continue
    }
    if (!fragment) continue
    if (!file.endsWith('.md')) {
      fail(`Link in ${relative(root, path)} anchors into a non-markdown file: ${target}`)
      continue
    }
    if (!markdownHeadingSlugs(file).has(fragment)) {
      fail(`Broken link fragment in ${relative(root, path)}: ${target}`)
    }
  }
}

function walk(path: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name)
    if (lstatSync(full).isSymbolicLink()) {
      fail(`Skill bundles must be standalone, found symlink: ${relative(root, full)}`)
    } else if (entry.isDirectory()) {
      files.push(...walk(full))
    } else {
      files.push(full)
    }
  }
  return files
}

for (const discoveryFailure of validatePublicSkillDiscoverySurface(
  collectSkillDiscoveryEntries(root),
)) {
  fail(discoveryFailure)
}

for (const entry of readdirSync(join(root, 'skills'), { withFileTypes: true })) {
  // skills/ is also the Claude plugin root, so its dot-entries carry plugin metadata, not bundles.
  if (entry.name.startsWith('.')) continue
  if (entry.isDirectory() && !skillNames.includes(entry.name as (typeof skillNames)[number])) {
    fail(`OpenAI skills directory contains an unexpected non-skill directory: ${entry.name}`)
  }
}

for (const skillName of skillNames) {
  const skillRoot = join(root, 'skills', skillName)
  const skillFile = join(skillRoot, 'SKILL.md')
  const clawHubIgnoreFile = join(skillRoot, '.clawhubignore')
  const clawHubIgnoreContent = read(clawHubIgnoreFile)
  for (const policyFailure of validateClawHubIgnorePolicy(
    clawHubIgnoreContent,
    existsSync(join(skillRoot, '.clawdhubignore')),
  )) {
    fail(`${skillName}: ${policyFailure}`)
  }
  const content = read(skillFile)
  const fields = frontmatter(content, skillFile)
  if (fields.name !== skillName) fail(`${skillName}: frontmatter name does not match directory`)
  if (!fields.description) fail(`${skillName}: description is required`)
  const skillVersion = content.match(/^ {2}version: "([^"]+)"$/m)?.[1]
  if (skillVersion && semverPattern.test(skillVersion)) skillVersions.set(skillName, skillVersion)
  else fail(`${skillName}: metadata version must be a quoted semantic version`)
  if (!/^ {2}source-reviewed: "\d{4}-\d{2}-\d{2}"$/m.test(content)) {
    fail(`${skillName}: an ISO source review date is required`)
  }
  if (!/^ {2}native-host-validation: "[a-z0-9-]+"$/m.test(content)) {
    fail(`${skillName}: native host validation state must be explicit`)
  }
  if (/^license:/m.test(content)) {
    fail(`${skillName}: per-skill license metadata conflicts with ClawHub's MIT-0 release contract`)
  }
  for (const requiredOpenClawMetadata of [
    '  openclaw:',
    '    homepage: https://editor.pascal.app/docs/developers/mcp',
    '    primaryEnv: PASCAL_API_KEY',
    '      - name: PASCAL_API_KEY',
    '        required: false',
  ]) {
    if (!content.includes(requiredOpenClawMetadata)) {
      fail(`${skillName}: missing OpenClaw metadata: ${requiredOpenClawMetadata.trim()}`)
    }
  }
  if (content.includes('last-verified:'))
    fail(`${skillName}: last-verified overstates the current validation state`)
  if (content.split('\n').length > 500) fail(`${skillName}: SKILL.md exceeds 500 lines`)

  const evalFile = join(skillRoot, 'evals', 'evals.json')
  const evals = parseJson(evalFile) as {
    skill_name?: string
    evals?: Array<Record<string, unknown>>
  }
  if (evals.skill_name !== skillName) fail(`${skillName}: eval skill_name mismatch`)
  if (!Array.isArray(evals.evals) || evals.evals.length < 3)
    fail(`${skillName}: needs at least 3 evals`)
  const ids = new Set<number>()
  for (const item of evals.evals ?? []) {
    if (typeof item.id !== 'number' || ids.has(item.id))
      fail(`${skillName}: eval ids must be unique numbers`)
    if (typeof item.id === 'number') ids.add(item.id)
    if (typeof item.prompt !== 'string' || !item.prompt)
      fail(`${skillName}: every eval needs a prompt`)
    if (!Array.isArray(item.expectations) || item.expectations.length === 0) {
      fail(`${skillName}: every eval needs expectations`)
    }
  }

  const triggerFile = join(skillRoot, 'evals', 'trigger-evals.json')
  const triggerEvals = parseJson(triggerFile) as {
    skill_name?: string
    evals?: Array<{ query?: unknown; should_trigger?: unknown }>
  }
  if (triggerEvals.skill_name !== skillName) fail(`${skillName}: trigger eval skill_name mismatch`)
  const triggers = triggerEvals.evals ?? []
  if (!Array.isArray(triggerEvals.evals) || triggers.length < 8) {
    fail(`${skillName}: needs at least 8 trigger evals`)
  }
  let positiveTriggers = 0
  let negativeTriggers = 0
  for (const item of triggers) {
    if (typeof item.query !== 'string' || !item.query)
      fail(`${skillName}: every trigger eval needs a query`)
    if (item.should_trigger === true) positiveTriggers++
    else if (item.should_trigger === false) negativeTriggers++
    else fail(`${skillName}: every trigger eval needs a boolean should_trigger`)
  }
  if (positiveTriggers < 5) fail(`${skillName}: needs at least 5 positive trigger evals`)
  if (negativeTriggers < 3) fail(`${skillName}: needs at least 3 negative trigger evals`)

  for (const path of walk(skillRoot)) {
    const data = read(path)
    if (path.endsWith('.md')) validateLinks(data, path)
    if (path.endsWith('.md')) {
      for (const match of data.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const target = match[1]!
        if (/^(?:https?:|mailto:|#)/.test(target)) continue
        const resolvedTarget = resolve(dirname(path), target.split('#')[0]!)
        if (!isPathInside(skillRoot, resolvedTarget)) {
          fail(`${relative(root, path)} links outside its standalone skill bundle: ${target}`)
        }
      }
    }
    for (const forbidden of ['/Users/', 'worktrees/', '../plans/']) {
      if (data.includes(forbidden))
        fail(`${relative(root, path)} leaks private path text: ${forbidden}`)
    }
    if (/sk_(?:live|test)_[A-Za-z0-9]{8,}/.test(data)) {
      fail(`${relative(root, path)} contains a credential-shaped value`)
    }
  }
}

for (const publicDoc of ['README.md', 'VALIDATION.md']) {
  const docPath = join(root, 'skills', publicDoc)
  validateLinks(read(docPath), docPath)
}

const publishingFile = join(root, 'plugin-evals', 'publishing-cases.json')
const annotationPacketFile = join(root, 'plugin-evals', 'tool-annotation-justifications.json')
const annotationPacket = parseJson(annotationPacketFile)
for (const annotationFailure of validateOpenAiToolAnnotationPacket(annotationPacket)) {
  fail(annotationFailure)
}
const publishing = parseJson(publishingFile) as {
  submission_route?: unknown
  status?: unknown
  ready?: unknown
  blockers?: unknown
  tool_annotation_validation?: {
    status?: unknown
    registered_tools?: unknown
    required_hints?: unknown
    justification_packet?: unknown
  }
  cases?: Array<{
    id?: unknown
    skill?: unknown
    kind?: unknown
    prompt?: unknown
    tools_triggered?: unknown
    expected?: unknown
    expected_result_shape?: unknown
    required_fixture?: unknown
    why_not?: unknown
    reproducibility_status?: unknown
    reproducibility_blocker?: unknown
  }>
}
if (publishing.submission_route !== 'with_mcp') {
  fail('Publishing suite must use the OpenAI With MCP submission route')
}
if (publishing.status !== 'blocked') {
  fail('Publishing suite must remain blocked until hosted MCP review prerequisites pass')
}
if (
  !Array.isArray(publishing.blockers) ||
  publishing.blockers.length === 0 ||
  publishing.blockers.some((value) => typeof value !== 'string' || !value)
) {
  fail('Publishing suite must name its current hosted MCP review blockers')
}
if (
  !Array.isArray(publishing.ready) ||
  publishing.ready.length === 0 ||
  publishing.ready.some((value) => typeof value !== 'string' || !value)
) {
  fail('Publishing suite must list what is ready for submission')
}
const annotationValidation = publishing.tool_annotation_validation
const expectedToolCount = Object.keys(EXPECTED_OPENAI_TOOL_ANNOTATIONS).length
if (
  annotationValidation?.status !== 'local_pass' ||
  annotationValidation.registered_tools !== expectedToolCount ||
  JSON.stringify(annotationValidation.required_hints) !==
    JSON.stringify(['readOnlyHint', 'destructiveHint', 'openWorldHint']) ||
  annotationValidation.justification_packet !== 'plugin-evals/tool-annotation-justifications.json'
) {
  fail(
    `Publishing suite must reference the locally validated exact ${expectedToolCount}-tool justification packet`,
  )
}
const publishingCases = publishing.cases ?? []
let positivePublishingCases = 0
let negativePublishingCases = 0
const publishingIds = new Set<string>()
for (const item of publishingCases) {
  if (typeof item.id !== 'string' || !item.id || publishingIds.has(item.id)) {
    fail('Publishing case ids must be unique non-empty strings')
  } else {
    publishingIds.add(item.id)
  }
  if (!skillNames.includes(item.skill as (typeof skillNames)[number])) {
    fail(`Publishing case ${String(item.id)} has an unknown skill`)
  }
  if (item.kind === 'positive') {
    positivePublishingCases++
    if (typeof item.expected_result_shape !== 'string' || !item.expected_result_shape) {
      fail(`Positive publishing case ${String(item.id)} needs an expected result shape`)
    }
    if (typeof item.required_fixture !== 'string' || !item.required_fixture) {
      fail(`Positive publishing case ${String(item.id)} needs a reproducible fixture`)
    }
    if (typeof item.tools_triggered !== 'string' || !item.tools_triggered) {
      fail(`Positive publishing case ${String(item.id)} needs the tools it is expected to trigger`)
    }
    if (
      item.reproducibility_status !== 'blocked' ||
      typeof item.reproducibility_blocker !== 'string' ||
      !item.reproducibility_blocker
    ) {
      fail(
        `Positive publishing case ${String(item.id)} must remain explicitly blocked until its hosted reviewer fixture exists`,
      )
    }
  } else if (item.kind === 'negative') {
    negativePublishingCases++
    if (typeof item.why_not !== 'string' || !item.why_not) {
      fail(`Negative publishing case ${String(item.id)} needs a reason not to complete the action`)
    }
  } else fail(`Publishing case ${String(item.id)} needs kind positive or negative`)
  if (item.reproducibility_status !== 'blocked') {
    fail(`Publishing case ${String(item.id)} must declare reproducibility_status blocked`)
  }
  if (typeof item.prompt !== 'string' || !item.prompt)
    fail(`Publishing case ${String(item.id)} needs a prompt`)
  if (typeof item.expected !== 'string' || !item.expected) {
    fail(`Publishing case ${String(item.id)} needs an expected result`)
  }
}
// OpenAI's initial MCP review takes exactly five positive and three negative cases.
if (positivePublishingCases !== 5) fail('Publishing suite needs exactly 5 positive cases')
if (negativePublishingCases !== 3) fail('Publishing suite needs exactly 3 negative cases')

const claudePluginRoot = join(root, 'skills')
const claudePlugin = parseJson(join(claudePluginRoot, '.claude-plugin', 'plugin.json'))
const claudeMarketplace = parseJson(join(root, '.claude-plugin', 'marketplace.json'))
const claudeMcpConfig = parseJson(join(claudePluginRoot, '.mcp.json'))
const portableMcpConfig = parseJson(join(root, 'mcp.json'))
const portablePlugin = parseJson(join(root, 'plugin.json'))
const codexPlugin = parseJson(join(root, '.codex-plugin', 'plugin.json'))
const codexMarketplace = parseJson(join(root, '.agents', 'plugins', 'marketplace.json'))
const geminiExtension = parseJson(join(root, 'gemini-extension.json'))
const cursorPlugin = parseJson(join(root, '.cursor-plugin', 'plugin.json'))

function firstMarketplaceEntry(marketplace: Record<string, unknown>): Record<string, unknown> {
  const entry = Array.isArray(marketplace.plugins) ? marketplace.plugins[0] : undefined
  return typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {}
}

function cursorAuthorSubset(value: unknown): string {
  if (typeof value !== 'object' || value === null) return 'missing'
  const { name, email } = value as Record<string, unknown>
  return normalizedAuthor({ name, email })
}

function normalizedAuthor(value: unknown): string {
  if (typeof value !== 'object' || value === null) return 'missing'
  return JSON.stringify(Object.entries(value as Record<string, unknown>).sort())
}

const pluginVersion = typeof portablePlugin.version === 'string' ? portablePlugin.version : ''
if (!semverPattern.test(pluginVersion)) {
  fail('Root plugin.json version is the single source of truth and must use semantic versioning')
}

const claudeMarketplaceEntry = firstMarketplaceEntry(claudeMarketplace)
const codexMarketplaceEntry = firstMarketplaceEntry(codexMarketplace)
const pluginDescriptors = [
  ['Root plugin manifest', portablePlugin],
  ['Claude plugin manifest', claudePlugin],
  ['Claude marketplace entry', claudeMarketplaceEntry],
  ['Codex plugin manifest', codexPlugin],
  ['Codex marketplace entry', codexMarketplaceEntry],
  ['Cursor plugin manifest', cursorPlugin],
] as const

for (const [label, descriptor] of pluginDescriptors) {
  if (descriptor.name !== 'pascal-agent-skills') fail(`${label}: unexpected plugin name`)
  if (descriptor.version !== pluginVersion) {
    fail(`${label}: version must match the root plugin.json version ${pluginVersion}`)
  }
  if (descriptor.description !== portablePlugin.description) {
    fail(`${label}: description must match the root plugin.json description`)
  }
  // Cursor's plugin schema allows only `name` and `email` under `author`
  // (additionalProperties: false), so its manifest is compared on those two.
  const expectedAuthor =
    label === 'Cursor plugin manifest'
      ? cursorAuthorSubset(portablePlugin.author)
      : normalizedAuthor(portablePlugin.author)
  if (normalizedAuthor(descriptor.author) !== expectedAuthor) {
    fail(`${label}: author must match the root plugin.json author`)
  }
}

if (cursorPlugin.displayName !== claudePlugin.displayName) {
  fail('Cursor plugin displayName must match the Claude plugin displayName')
}
if (
  typeof cursorPlugin.category !== 'string' ||
  !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(cursorPlugin.category)
) {
  fail('Cursor plugin category must be a kebab-case marketplace category such as developer-tools')
}
for (const field of ['logo', 'skills', 'mcpServers']) {
  const value = cursorPlugin[field]
  if (typeof value !== 'string' || value.startsWith('/') || value.includes('..')) {
    fail(`Cursor plugin ${field} must be a plugin-relative path`)
    continue
  }
  const target = join(root, value)
  if (!existsSync(target)) fail(`Cursor plugin ${field} must reference an existing path: ${value}`)
  if (field === 'skills' && !lstatSync(target).isDirectory()) {
    fail('Cursor plugin skills must point at the public skills directory')
  }
  if (field !== 'skills' && existsSync(target) && !lstatSync(target).isFile()) {
    fail(`Cursor plugin ${field} must reference a file: ${value}`)
  }
}
if (typeof cursorPlugin.logo === 'string' && existsSync(join(root, cursorPlugin.logo))) {
  validateOpenAiSvg(join(root, cursorPlugin.logo), 'Cursor plugin logo')
}

if (portablePlugin.$schema !== portablePluginSchema) {
  fail(`Portable plugin must declare ${portablePluginSchema}`)
}
if (portableMcpConfig.$schema !== portableMcpSchema) {
  fail(`Portable mcp.json must declare ${portableMcpSchema}`)
}
if (Object.keys(portableMcpConfig).sort().join(',') !== '$schema,mcpServers') {
  fail('Portable mcp.json must contain only $schema and mcpServers')
}
const claudeMcpServers = (claudeMcpConfig.mcpServers ?? {}) as Record<string, unknown>
const portableMcpServers = (portableMcpConfig.mcpServers ?? {}) as Record<string, unknown>
if (Object.keys(portableMcpServers).sort().join(',') !== 'pascal') {
  fail('Portable mcp.json must declare only the local pascal server')
}
// Codex Git-marketplace installs read this file, and Pascal's OAuth server does not accept the
// Codex client, so the repository default stays the local server Claude also bundles.
if (canonicalJson(portableMcpServers.pascal) !== canonicalJson(claudeMcpServers.pascal)) {
  fail('Portable mcp.json and skills/.mcp.json must declare an identical local pascal server')
}
// The ChatGPT directory package replaces it: OpenAI's With MCP route connects exactly one remote
// server and reads its OAuth settings from mcp.json, and the hosted server pins ChatGPT's CIMD client.
const chatGptMcpConfig = parseJson(join(root, 'packaging', 'chatgpt', 'mcp.json'))
const hostedRemote = (
  parseJson(join(root, 'server.json')).remotes as Array<Record<string, unknown>> | undefined
)?.find((remote) => remote.type === 'streamable-http')
const expectedChatGptMcpConfig = {
  $schema: portableMcpSchema,
  mcpServers: {
    pascal: {
      type: 'streamable-http',
      url: hostedRemote?.url,
      extensions: { 'com.openai': { auth: { type: 'oauth', client: { mode: 'cimd' } } } },
    },
  },
}
if (canonicalJson(chatGptMcpConfig) !== canonicalJson(expectedChatGptMcpConfig)) {
  fail(
    `packaging/chatgpt/mcp.json must be exactly the server.json streamable-http remote with OpenAI OAuth (CIMD) and no headers: ${canonicalJson(expectedChatGptMcpConfig)}`,
  )
}
if (Object.keys(claudeMcpServers).sort().join(',') !== 'pascal,pascal-hosted') {
  fail('skills/.mcp.json must add only the Claude-specific pascal-hosted server')
}

if (cursorPlugin.mcpServers !== cursorMcpConfigPath) {
  fail(`Cursor plugin mcpServers must point at ${cursorMcpConfigPath}`)
}
const cursorMcpConfig = parseJson(join(root, '.cursor-plugin', 'mcp.json'))
if (Object.keys(cursorMcpConfig).sort().join(',') !== 'mcpServers') {
  fail('Cursor mcp.json must contain only the mcpServers object')
}
const cursorMcpServers = (cursorMcpConfig.mcpServers ?? {}) as Record<string, unknown>
if (Object.keys(cursorMcpServers).sort().join(',') !== 'pascal,pascal-hosted') {
  fail('Cursor mcp.json must declare exactly the pascal and pascal-hosted servers')
}
for (const failure of validateCursorPluginPackage(root)) fail(failure)

const localPascalServer = claudeMcpServers.pascal as Record<string, unknown> | undefined
if (geminiExtension.name !== 'pascal') fail('Gemini CLI extension name must be pascal')
if (geminiExtension.version !== pluginVersion) {
  fail(`Gemini CLI extension version must match the root plugin.json version ${pluginVersion}`)
}
if (geminiExtension.description !== portablePlugin.description) {
  fail('Gemini CLI extension description must match the root plugin.json description')
}
const geminiContextFile = geminiExtension.contextFileName
if (
  typeof geminiContextFile !== 'string' ||
  !geminiContextFile ||
  geminiContextFile.startsWith('/') ||
  geminiContextFile.includes('..')
) {
  fail('Gemini CLI extension contextFileName must be an extension-relative path')
} else if (!existsSync(join(root, geminiContextFile))) {
  fail(`Gemini CLI extension contextFileName must point at an existing file: ${geminiContextFile}`)
}
const geminiServers = geminiExtension.mcpServers as Record<string, unknown> | undefined
const geminiPascalServer = geminiServers?.pascal as Record<string, unknown> | undefined
if (!geminiServers || Object.keys(geminiServers).join(',') !== 'pascal') {
  fail('Gemini CLI extension must declare exactly one server named pascal')
} else if (
  // Gemini CLI's MCP server type field accepts only sse or http; stdio is inferred from command.
  'type' in (geminiPascalServer ?? {}) ||
  geminiPascalServer?.command !== localPascalServer?.command ||
  canonicalJson(geminiPascalServer?.args) !== canonicalJson(localPascalServer?.args)
) {
  fail(
    'Gemini CLI extension pascal server must run the skills/.mcp.json local command and args without a transport type',
  )
}
if (
  typeof portablePlugin.name !== 'string' ||
  portablePlugin.name.length > 64 ||
  !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(portablePlugin.name)
) {
  fail('Portable plugin name must meet OpenAI final-directory name requirements')
}
if (
  typeof portablePlugin.description !== 'string' ||
  !portablePlugin.description ||
  portablePlugin.description.length > 1024 ||
  !hasSupportedText(portablePlugin.description, true)
) {
  fail('Portable plugin description must use supported text and be at most 1024 characters')
}
const portableAuthor = portablePlugin.author as Record<string, unknown> | undefined
if (
  typeof portableAuthor?.name !== 'string' ||
  !portableAuthor.name ||
  portableAuthor.name.length > 120 ||
  !hasSupportedText(portableAuthor.name)
) {
  fail('Portable plugin author name must use supported single-line text of at most 120 characters')
}
validateHttpsUrl(portableAuthor?.url, 'Portable plugin author URL', 2048)
validateHttpsUrl(portablePlugin.homepage, 'Portable plugin homepage', 2048)
const extensions = portablePlugin.extensions as Record<string, unknown> | undefined
const openAiExtension = extensions?.['com.openai'] as Record<string, unknown> | undefined
const portableInterface = openAiExtension?.interface as Record<string, unknown> | undefined
const codexInterface = codexPlugin.interface as Record<string, unknown> | undefined
if (!portableInterface) fail('Portable plugin must declare extensions.com.openai.interface')
if (JSON.stringify(portableInterface) !== JSON.stringify(codexInterface)) {
  fail('Portable and Codex OpenAI interfaces must match')
}

for (const [field, limit] of Object.entries(openAiListingLimits)) {
  const value = portableInterface?.[field]
  const mustBeSingleLine = field !== 'longDescription'
  if (
    typeof value !== 'string' ||
    !value ||
    (mustBeSingleLine && value.includes('\n')) ||
    value.length > limit ||
    !hasSupportedText(value, !mustBeSingleLine)
  ) {
    fail(
      `OpenAI ${field} must be non-empty${mustBeSingleLine ? ', single-line,' : ''} and at most ${limit} characters`,
    )
  }
}
const defaultPrompts = portableInterface?.defaultPrompt
if (!Array.isArray(defaultPrompts) || defaultPrompts.length === 0 || defaultPrompts.length > 3) {
  fail('OpenAI defaultPrompt must contain between 1 and 3 prompts')
} else {
  const normalizedPrompts = new Set<string>()
  for (const prompt of defaultPrompts) {
    if (
      typeof prompt !== 'string' ||
      !prompt ||
      !hasSupportedText(prompt) ||
      prompt.length > openAiDefaultPromptLimit ||
      prompt.includes('@')
    ) {
      fail(
        `OpenAI default prompts must be non-empty single lines of at most ${openAiDefaultPromptLimit} characters without @mentions`,
      )
    }
    if (typeof prompt === 'string') {
      const normalized = prompt.normalize('NFKC').trim().replace(/\s+/gu, ' ')
      if (normalizedPrompts.has(normalized)) {
        fail('OpenAI default prompts must be unique after Unicode and whitespace normalization')
      }
      normalizedPrompts.add(normalized)
    }
  }
}
const capabilities = portableInterface?.capabilities
if (!Array.isArray(capabilities) || capabilities.length > openAiCapabilityLimit) {
  fail(`OpenAI capabilities must be a list with at most ${openAiCapabilityLimit} entries`)
} else {
  for (const capability of capabilities) {
    if (
      typeof capability !== 'string' ||
      !capability ||
      capability.length > openAiCapabilityLengthLimit ||
      !hasSupportedText(capability)
    ) {
      fail(
        `OpenAI capabilities must be non-empty supported single-line text of at most ${openAiCapabilityLengthLimit} characters`,
      )
    }
  }
}
if (
  typeof portableInterface?.category !== 'string' ||
  !openAiCategories.has(portableInterface.category)
) {
  fail('OpenAI category must use a supported final-directory value')
}
for (const field of ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL']) {
  validateHttpsUrl(portableInterface?.[field], `OpenAI ${field}`, openAiListingUrlLimit)
}
for (const field of Object.keys(portableInterface ?? {})) {
  if (!openAiInterfaceFields.has(field)) {
    fail(`OpenAI interface declares a field OpenAI does not document: ${field}`)
  }
}
for (const field of ['composerIcon', 'logo']) {
  const value = portableInterface?.[field]
  if (typeof value !== 'string' || !value.startsWith('./')) {
    fail(`OpenAI ${field} must be a plugin-relative path starting with ./`)
    continue
  }
  const asset = resolve(root, value)
  if (!isPathInside(root, asset) || !existsSync(asset) || !lstatSync(asset).isFile()) {
    fail(`OpenAI ${field} must reference an existing file inside the plugin`)
    continue
  }
  validateOpenAiSvg(asset, `OpenAI ${field}`)
}
if ('screenshots' in (portableInterface ?? {})) {
  fail('OpenAI package must not declare screenshots without a reviewed MCP custom UI')
}

// Anthropic's directory reads these from the Claude plugin manifest and takes the icon only once,
// when the plugin is first saved or submitted in its developer portal.
for (const [claudeField, openAiField] of [
  ['documentationUrl', 'websiteURL'],
  ['supportUrl', 'supportURL'],
  ['privacyPolicyUrl', 'privacyPolicyURL'],
  ['termsOfServiceUrl', 'termsOfServiceURL'],
] as const) {
  if (claudePlugin[claudeField] !== portableInterface?.[openAiField]) {
    fail(`Claude plugin ${claudeField} must match the OpenAI ${openAiField}`)
  }
}
const claudeIcon = claudePlugin.icon
const claudeIconPath =
  typeof claudeIcon === 'string' ? resolve(claudePluginRoot, claudeIcon) : undefined
if (
  !claudeIconPath ||
  !isPathInside(claudePluginRoot, claudeIconPath) ||
  extname(claudeIconPath) !== '.png' ||
  !existsSync(claudeIconPath) ||
  !lstatSync(claudeIconPath).isFile()
) {
  fail('Claude plugin icon must be a PNG inside the skills/ plugin root')
}

// The ChatGPT ZIP carries what OpenAI reads (plugin.json, mcp.json, skills, the listing icons) and
// LICENSE, and leaves out the Claude, Cursor and ClawHub files and skills ChatGPT cannot use.
const chatGptEntries = chatGptPackageEntries(root)
const chatGptPaths = new Set(chatGptEntries.map(({ path }) => path))
for (const { path, source } of chatGptEntries) {
  if (!existsSync(source)) fail(`ChatGPT package entry ${path} has no source file`)
}
if (
  chatGptEntries.find(({ path }) => path === 'mcp.json')?.source !==
  join(root, 'packaging', 'chatgpt', 'mcp.json')
) {
  fail('ChatGPT package mcp.json must come from packaging/chatgpt/mcp.json')
}
const chatGptRequiredPaths = [
  'plugin.json',
  'mcp.json',
  'LICENSE',
  ...['composerIcon', 'logo'].map((field) =>
    String(portableInterface?.[field]).replace(/^\.\//u, ''),
  ),
  ...chatGptSkillNames.map((name) => `skills/${name}/SKILL.md`),
]
for (const path of chatGptRequiredPaths) {
  if (!chatGptPaths.has(path)) fail(`ChatGPT package must include ${path}`)
}
if ((chatGptSkillNames as readonly string[]).join(',') !== 'pascal-3d') {
  fail(
    'ChatGPT package must ship only the pascal-3d skill: architect needs a scope ChatGPT is not granted',
  )
}
for (const path of chatGptPaths) {
  const skill = path.startsWith('skills/') ? path.split('/')[1] : undefined
  if (
    path.split('/').some((part) => part.startsWith('.')) ||
    (skill !== undefined && !(chatGptSkillNames as readonly string[]).includes(skill)) ||
    (path.startsWith('skills/') && path.split('/').length < 3)
  ) {
    fail(`ChatGPT package must not include ${path}`)
  }
}

if (codexPlugin.skills !== './skills/') fail('Codex plugin must point to canonical ./skills/')
if (codexMarketplace.name !== 'pascal') fail('Codex marketplace name must be pascal')
const codexEntries = codexMarketplace.plugins
if (!Array.isArray(codexEntries) || codexEntries.length !== 1) {
  fail('Codex marketplace must contain exactly one plugin')
} else {
  const entry = codexEntries[0] as Record<string, unknown>
  const source = entry.source as Record<string, unknown> | undefined
  const policy = entry.policy as Record<string, unknown> | undefined
  if (source?.source !== 'local' || source.path !== './') {
    fail('Codex marketplace must resolve the plugin from the repository root')
  }
  if (policy?.installation !== 'AVAILABLE' || policy.authentication !== 'ON_INSTALL') {
    fail('Codex marketplace must declare its install and authentication policy')
  }
  if (entry.category !== 'Productivity') fail('Codex marketplace category must be declared')
}
if (claudeMarketplace.name !== 'pascal') fail('Claude marketplace name must be pascal')
if (claudeMarketplace.version !== pluginVersion) {
  fail(`Claude marketplace version must be ${pluginVersion}`)
}
const marketplacePlugins = claudeMarketplace.plugins
if (!Array.isArray(marketplacePlugins) || marketplacePlugins.length !== 1) {
  fail('Claude marketplace must contain exactly one plugin')
} else {
  const plugin = marketplacePlugins[0] as Record<string, unknown>
  for (const configFailure of validateClaudeMcpPolicy(claudeMcpConfig, claudePlugin, plugin)) {
    fail(configFailure)
  }
  // The plugin root must stay skills/: a repository-root source makes Claude Code cache the whole
  // monorepo and run bun install against the root lockfile on every install.
  if (plugin.source !== './skills') {
    fail('Claude marketplace plugin must use the skills directory as its plugin root')
  }
  // A listed skills array is the complete set Claude Code loads for the entry, so it must equal
  // every packaged bundle; a new skills/<name>/SKILL.md is otherwise installed but never loaded.
  const bundledSkillPaths = readdirSync(claudePluginRoot, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(claudePluginRoot, entry.name, 'SKILL.md')),
    )
    .map((entry) => `./${entry.name}`)
    .sort()
  for (const [label, descriptor] of [
    ['Claude marketplace', plugin],
    ['Claude plugin manifest', claudePlugin],
  ] as const) {
    const declared = descriptor.skills
    const declaredPaths = Array.isArray(declared) ? [...declared].map(String).sort() : []
    if (declaredPaths.join(',') !== bundledSkillPaths.join(',')) {
      fail(
        `${label} skills must list exactly the packaged bundles ${bundledSkillPaths.join(', ')}; found ${declaredPaths.join(', ') || 'none'}`,
      )
    }
  }
}

const releaseNotes = read(join(root, 'plugin-evals', 'release-notes.md'))
if (!releaseNotes.includes(`Pascal agent skills ${pluginVersion} **With MCP** submission`)) {
  fail(`OpenAI release notes must describe the ${pluginVersion} submission candidate`)
}

const readme = read(join(root, 'README.md'))
for (const expected of [
  '[![Install with skills](https://skills.sh/b/pascalorg/editor)](https://skills.sh/pascalorg/editor)',
  'npx skills add pascalorg/editor',
  '/plugin marketplace add pascalorg/editor',
  'codex plugin marketplace add pascalorg/editor',
  'codex plugin add pascal-agent-skills@pascal',
  'OpenClaw installation becomes available after the skills are published',
]) {
  if (!readme.includes(expected)) fail(`README is missing install instruction: ${expected}`)
}

if (failures.length > 0) {
  console.error(`Skill validation failed (${failures.length}):`)
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}

console.log(
  `Validated ${skillNames.length} skills (${skillNames.map((name) => `${name}@${skillVersions.get(name)}`).join(', ')}) and portable, Codex, Claude, Cursor, and Gemini CLI plugin manifests at ${pluginVersion}.`,
)
