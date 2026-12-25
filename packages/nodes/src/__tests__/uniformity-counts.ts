/**
 * Uniformity counts for the built-in kinds: how many kinds still ship bespoke
 * editing code instead of the shared tool family and the generated inspector.
 *
 *   bun run uniformity           print the counts and per-kind lists
 *   bun run uniformity --write   drop entries that are gone from the baseline
 *
 * `--write` only removes entries. A new entry is never written by the script:
 * the gate in `uniformity-counts.test.ts` exists so the counts only go down.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from '@typescript/typescript6'
import { builtinPlugin } from '../index'

const NODES_SRC = join(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES = join(NODES_SRC, '..', '..')
export const BASELINE_PATH = join(NODES_SRC, '__tests__', 'uniformity-baseline.json')

export type UniformityCounts = {
  /** Kinds whose definition ships a placement tool (3D `tool` or a floor-plan-only tool). */
  placementTool: string[]
  /** Kinds whose `parametrics.customPanel` replaces the generated inspector. */
  customInspector: string[]
  /**
   * Hand-written inspector cards by file, wherever they are opened from. A kind's `customPanel` is
   * one way to replace the generated inspector; the editor showing its own card for some nodes of a
   * kind (a base plate's Floor & foundation) is the other, which `customInspector` cannot see.
   */
  inspectorCards: Record<string, number>
  /** Kinds that append a React section to the generated inspector. */
  trailingSection: string[]
  /** Distinct handle descriptor kinds in `@pascal-app/core/src/registry/handles.ts`. */
  handleKinds: string[]
  /** Kinds whose folder subscribes to raw pointer or keyboard input itself. */
  ownInputHandling: string[]
  /** Raw input sites by package-relative file, including built-in kind folders. */
  inputSitesByFile: Record<string, number>
  /** Distinct slider and number-input mechanisms used by panels and tools. */
  numericInputMechanisms: string[]
  /** Files that use a numeric-input mechanism other than the shared `SliderControl`. */
  bespokeNumericInputFiles: string[]
  /** Custom fields in static and target groups, counted per kind. */
  customRows: Record<string, number>
  /** Direct discriminant tests and single-kind predicate uses, per framework file. */
  kindSwitches: Record<string, number>
}

export type UniformityReport = UniformityCounts & {
  /** Kinds with a 3D `tool` only; the figure the plan first quoted (43). */
  placementTool3d: string[]
  inputHandlingEvidence: Record<string, string[]>
  numericInputUsers: Record<string, string[]>
  kindFolders: Record<string, string>
}

const FLOORPLAN_EXTENSION = 'pascal:editor/floorplan'

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    // Dot dirs hold caches; history.test.ts creates and deletes `.turbo/history-*/probe.ts` mid-walk.
    if (
      entry.startsWith('.') ||
      entry === 'node_modules' ||
      entry === '__tests__' ||
      entry === '__trials__' ||
      entry === '__bench__'
    ) {
      continue
    }
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
    else if (/\.tsx?$/.test(entry) && !/\.(test|test-support|bench)\.tsx?$/.test(entry))
      out.push(path)
  }
  return out
}

function sortRecord(record: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
}

const KIND_OR_TYPE_IDENT = /^(?:kind|type|[A-Za-z0-9_]+(?:Kind|Type))$/

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (true) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression
    } else {
      return current
    }
  }
}

function extractStringLiteral(expr: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  return null
}

function isKindOrTypeExpression(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpression(expr)
  if (ts.isIdentifier(unwrapped)) {
    return KIND_OR_TYPE_IDENT.test(unwrapped.text)
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return KIND_OR_TYPE_IDENT.test(unwrapped.name.text)
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const key = extractStringLiteral(unwrapped.argumentExpression)
    return key !== null && KIND_OR_TYPE_IDENT.test(key)
  }
  return false
}

function isEqualityOperator(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken
  )
}

function sourceTree(fileName: string, text: string) {
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    false,
    fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
}

function guardName(expr: ts.Expression): string | undefined {
  const bare = unwrapExpression(expr)
  if (ts.isIdentifier(bare)) return bare.text
  if (ts.isPropertyAccessExpression(bare)) return bare.name.text
  if (ts.isElementAccessExpression(bare))
    return extractStringLiteral(bare.argumentExpression) ?? undefined
}

/** Build one vocabulary across both trees. A declaration, barrel or namespace need
 * not live in the file that branches. Generic construction and trait queries do
 * not narrow to a single built-in. */
function kindGuards(kinds: ReadonlySet<string>, sources: readonly ts.SourceFile[]) {
  const names = new Set<string>()
  const types = new Set<string>()
  for (const kind of kinds) {
    const name = kind.replace(/(?:^|-)([a-z0-9])/g, (_, c) => c.toUpperCase())
    types.add(`${name}Node`)
    if (kind === 'element') continue
    for (const prefix of ['is', 'isNative']) {
      names.add(prefix + name)
      names.add(`${prefix}${name}Node`)
    }
  }
  function declare(name: string, fn: ts.FunctionLikeDeclaration) {
    if (!fn.body || name === 'isElementNode' || name === 'isNativeConstruction') return
    if (fn.type && ts.isTypePredicateNode(fn.type) && fn.type.type) {
      const target = fn.type.type
      if (
        ts.isTypeReferenceNode(target) &&
        ts.isIdentifier(target.typeName) &&
        types.has(target.typeName.text) &&
        target.typeName.text !== 'ElementNode'
      )
        names.add(name)
    }
    const result = ts.isBlock(fn.body)
      ? fn.body.statements.length === 1 && ts.isReturnStatement(fn.body.statements[0]!)
        ? fn.body.statements[0]!.expression
        : undefined
      : fn.body
    if (!result) return
    const test = unwrapExpression(result)
    if (
      ts.isBinaryExpression(test) &&
      isEqualityOperator(test.operatorToken.kind) &&
      ((isKindOrTypeExpression(test.left) && kinds.has(extractStringLiteral(test.right) ?? '')) ||
        (isKindOrTypeExpression(test.right) && kinds.has(extractStringLiteral(test.left) ?? '')))
    )
      names.add(name)
  }
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name) declare(node.name.text, node)
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) declare(node.name.text, node)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const fn = unwrapExpression(node.initializer)
      if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) declare(node.name.text, fn)
      else if (
        ts.isCallExpression(fn) &&
        guardName(fn.expression) === 'nativeGuard' &&
        kinds.has((fn.arguments[0] && extractStringLiteral(fn.arguments[0])) || '')
      )
        names.add(node.name.text)
    }
    ts.forEachChild(node, visit)
  }
  for (const sf of sources) visit(sf)
  return names
}

export function countKindSwitches(
  sourceText: string,
  fileName: string,
  builtInKinds: ReadonlySet<string>,
  declarations: readonly string[] = [],
): number {
  const sf = sourceTree(fileName, sourceText)
  return countBranches(
    sf,
    builtInKinds,
    kindGuards(builtInKinds, [sf, ...declarations.map((s) => sourceTree('guards.ts', s))]),
  )
}

function countBranches(
  sf: ts.SourceFile,
  builtInKinds: ReadonlySet<string>,
  guards: ReadonlySet<string>,
) {
  const aliases = new Set<string>()
  const isGuard = (expr: ts.Expression) => {
    const name = guardName(expr)
    return !!name && (guards.has(name) || aliases.has(name))
  }
  let count = 0

  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && node.propertyName && guards.has(node.propertyName.text))
      aliases.add(node.name.text)
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isGuard(node.initializer)
    )
      aliases.add(node.name.text)
    if (ts.isCallExpression(node)) {
      if (isGuard(node.expression)) count++
      for (const arg of node.arguments) if (isGuard(arg)) count++
    }
    if (ts.isBinaryExpression(node) && isEqualityOperator(node.operatorToken.kind)) {
      const rightLit = extractStringLiteral(node.right)
      const leftLit = extractStringLiteral(node.left)
      if (
        (rightLit !== null && builtInKinds.has(rightLit) && isKindOrTypeExpression(node.left)) ||
        (leftLit !== null && builtInKinds.has(leftLit) && isKindOrTypeExpression(node.right))
      ) {
        count++
      }
    } else if (ts.isSwitchStatement(node) && isKindOrTypeExpression(node.expression)) {
      for (const clause of node.caseBlock.clauses) {
        if (!ts.isCaseClause(clause)) continue
        const lit = extractStringLiteral(clause.expression)
        if (lit !== null && builtInKinds.has(lit)) count++
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return count
}

/** The generated inspectors draw one card each, which every other card is an exception to. */
const GENERATED_INSPECTORS = new Set([
  'editor/src/components/ui/panels/multi-parametric-inspector.tsx',
  'editor/src/components/ui/panels/parametric-inspector.tsx',
])

/**
 * Inspector cards a source draws: every one of them is a `PanelWrapper`, as a tag or an argument
 * (`createElement`), under any local name or namespace.
 */
export function countInspectorCards(sourceText: string): number {
  if (!sourceText.includes('PanelWrapper')) return 0
  const sf = ts.createSourceFile(
    'card.tsx',
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TSX,
  )
  const names = new Set(['PanelWrapper'])
  const isCard = (node: ts.Node): boolean =>
    ts.isIdentifier(node)
      ? names.has(node.text)
      : ts.isPropertyAccessExpression(node) && node.name.text === 'PanelWrapper'
  let count = 0
  const visit = (node: ts.Node) => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'PanelWrapper')
      names.add(node.name.text)
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isCard(unwrapExpression(node.initializer))
    )
      names.add(node.name.text)
    if (
      ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        isCard(node.tagName)) ||
      (ts.isCallExpression(node) && node.arguments.some(isCard))
    )
      count++
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return count
}

/** Maps each built-in kind to the folder whose `definition.render` exports it. */
async function kindFolders(): Promise<Record<string, string>> {
  const byDefinition = new Map<unknown, string>()
  const { builtinRenderDefinitions } = await import('../builtin-definitions')
  for (const def of builtinRenderDefinitions) byDefinition.set(def, def.kind)
  const folders: Record<string, string> = {}
  for (const folder of readdirSync(NODES_SRC)) {
    if (folder === '__trials__') continue
    const base = join(NODES_SRC, folder, 'definition.render')
    const file = ['.ts', '.tsx'].map((ext) => base + ext).find((path) => statExists(path))
    if (!file) continue
    const module = (await import(file)) as Record<string, unknown>
    for (const value of Object.values(module)) {
      const kind = byDefinition.get(value)
      if (kind) folders[kind] = folder
    }
  }
  return folders
}

function statExists(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// Raw input in built-in, editor and viewer sources. Tool-lifecycle events such as
// `tool:cancel` are framework-emitted and not counted.
const INPUT_PATTERNS: [label: string, pattern: RegExp][] = [
  [
    'DOM listener',
    /addEventListener\(\s*['"](pointer\w*|lostpointercapture|mouse\w*|key\w*|click|dblclick|contextmenu|wheel)['"]/g,
  ],
  [
    'event-bus pointer event',
    /\.on\(\s*['"][\w-]+:(click|double-click|move|enter|leave|pointer\w*|context-menu)['"]/g,
  ],
  ['JSX pointer or key prop', /\bon(Pointer\w+|Key(Down|Up)|DoubleClick|ContextMenu|Wheel)=\{/g],
]

const CANONICAL_NUMERIC = 'SliderControl'
const NUMERIC_PATTERNS: [mechanism: string, pattern: RegExp][] = [
  ['SliderControl', /<SliderControl\b/],
  ['MetricControl', /<MetricControl\b/],
  ['NumberInput', /<NumberInput\b/],
  ['radix Slider', /<Slider\b|<SliderPrimitive\.Root\b/],
  ['raw number input', /type=(\{\s*)?['"]number['"]/],
  ['raw range input', /type=(\{\s*)?['"]range['"]/],
]

/** Files that define a mechanism rather than use it. */
const MECHANISM_DEFINITIONS = new Set([
  'editor/src/components/ui/controls/slider-control.tsx',
  'editor/src/components/ui/controls/slider-control-wrappers.tsx',
])

const HANDLES_FILE = join(PACKAGES, 'core/src/registry/handles.ts')

/** The `kind` of every member of the `HandleDescriptor` union, however the source is laid out. */
export function collectHandleKinds(text = readFileSync(HANDLES_FILE, 'utf8')): string[] {
  const file = ts.createSourceFile('handles.ts', text, ts.ScriptTarget.Latest, true)
  const types = new Map(
    file.statements.filter(ts.isTypeAliasDeclaration).map((alias) => [alias.name.text, alias.type]),
  )
  const kinds = new Set<string>()
  const read = (type: ts.TypeNode | undefined, name: string) => {
    if (!type) throw new Error(`Could not locate handle type "${name}" in core handles.ts`)
    if (ts.isParenthesizedTypeNode(type)) return read(type.type, name)
    if (ts.isUnionTypeNode(type))
      return void type.types.forEach((member) => void read(member, name))
    if (ts.isTypeReferenceNode(type)) {
      const target = type.typeName.getText(file)
      return read(types.get(target), target)
    }
    const parts = ts.isIntersectionTypeNode(type) ? type.types : [type]
    const kind = parts
      .filter(ts.isTypeLiteralNode)
      .flatMap((part) => [...part.members])
      .find(
        (member): member is ts.PropertySignature =>
          ts.isPropertySignature(member) && member.name.getText(file) === 'kind',
      )?.type
    if (!kind || !ts.isLiteralTypeNode(kind) || !ts.isStringLiteral(kind.literal))
      throw new Error(`Could not locate kind literal for handle type "${name}"`)
    kinds.add(kind.literal.text)
  }
  read(types.get('HandleDescriptor'), 'HandleDescriptor')
  return [...kinds].sort()
}

/**
 * Count custom rows in static groups and in dynamic target group declarations. Rows that keep a view
 * of their own in the inspector (`setView`: which panel of a glazed grid they show) are one more.
 */
export function countCustomRows(parametrics: any): number {
  const staticCount = (groups: any[] = []) =>
    groups.reduce(
      (n, group) => n + (group.fields ?? []).filter((field: any) => field.kind === 'custom').length,
      0,
    )
  let count = staticCount(parametrics?.groups)
  if (/\bsetView\b/.test(String(parametrics?.target?.commit ?? ''))) count++
  const groups = parametrics?.target?.groups
  if (Array.isArray(groups)) return count + staticCount(groups)
  if (typeof groups !== 'function') return count
  const source = ts.createSourceFile(
    'groups.tsx',
    groups.toString(),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  )
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(source).replace(/['"]/g, '') === 'kind' &&
      extractStringLiteral(node.initializer) === 'custom'
    )
      count++
    ts.forEachChild(node, visit)
  }
  visit(source)
  return count
}

export async function computeUniformity(): Promise<UniformityReport> {
  const defs = builtinPlugin.nodes as any[]
  const sorted = (kinds: string[]) => [...kinds].sort()

  const placementTool3d = sorted(defs.filter((d) => d.tool).map((d) => d.kind))
  const placementTool = sorted(
    defs.filter((d) => d.tool || d.extensions?.[FLOORPLAN_EXTENSION]?.tool).map((d) => d.kind),
  )
  const customInspector = sorted(defs.filter((d) => d.parametrics?.customPanel).map((d) => d.kind))

  const trailingSection = sorted(
    defs.filter((d) => d.parametrics?.trailingSection).map((d) => d.kind),
  )

  const folders = await kindFolders()
  const evidenceByFolder: Record<string, string[]> = {}
  const inputSitesByFile: Record<string, number> = {}
  const inspectorCards: Record<string, number> = {}
  const numericInputUsers: Record<string, string[]> = {}
  for (const root of ['nodes/src', 'editor/src', 'viewer/src']) {
    for (const file of sourceFiles(join(PACKAGES, root))) {
      const rel = relative(PACKAGES, file).split(sep).join('/')
      const text = readFileSync(file, 'utf8')
      const cards = countInspectorCards(text) - (GENERATED_INSPECTORS.has(rel) ? 1 : 0)
      if (cards) inspectorCards[rel] = cards
      for (const [label, pattern] of INPUT_PATTERNS) {
        const count = text.match(pattern)?.length
        if (!count) continue
        inputSitesByFile[rel] = (inputSitesByFile[rel] ?? 0) + count
        if (root === 'nodes/src') {
          const path = rel.slice(root.length + 1)
          const folder = path.split('/')[0]!
          evidenceByFolder[folder] ??= []
          evidenceByFolder[folder].push(`${path} (${label})`)
        }
      }
      if (root === 'viewer/src' || MECHANISM_DEFINITIONS.has(rel)) continue
      for (const [mechanism, pattern] of NUMERIC_PATTERNS) {
        if (!pattern.test(text)) continue
        numericInputUsers[mechanism] ??= []
        numericInputUsers[mechanism].push(rel)
      }
    }
  }
  for (const users of Object.values(numericInputUsers)) users.sort()

  const inputHandlingEvidence: Record<string, string[]> = {}
  const customRows: Record<string, number> = {}
  const builtInKinds = new Set<string>()
  for (const def of defs) {
    const folder = folders[def.kind]
    if (!folder) throw new Error(`No source folder found for built-in kind "${def.kind}"`)
    const hits = evidenceByFolder[folder]
    if (hits) inputHandlingEvidence[def.kind] = hits.sort()
    builtInKinds.add(def.kind)
    const count = countCustomRows(def.parametrics)
    if (count > 0) customRows[def.kind] = count
  }

  const kindSwitches: Record<string, number> = {}
  const sources: ts.SourceFile[] = []
  for (const file of ['editor/src', 'core/src'].flatMap((dir) =>
    sourceFiles(join(PACKAGES, dir)),
  )) {
    const rel = relative(PACKAGES, file)
    if (rel.startsWith('editor/src/i18n/locales/') || rel.startsWith('editor/src/test-utils/')) {
      continue
    }
    sources.push(sourceTree(rel, readFileSync(file, 'utf8')))
  }
  const guards = kindGuards(builtInKinds, sources)
  for (const sf of sources) {
    const rel = sf.fileName
    const count = countBranches(sf, builtInKinds, guards)
    if (count > 0) kindSwitches[rel] = count
  }

  return {
    placementTool,
    placementTool3d,
    customInspector,
    inspectorCards: sortRecord(inspectorCards),
    trailingSection,
    handleKinds: collectHandleKinds(),
    ownInputHandling: sorted(Object.keys(inputHandlingEvidence)),
    inputHandlingEvidence,
    inputSitesByFile: sortRecord(inputSitesByFile),
    numericInputMechanisms: sorted(Object.keys(numericInputUsers)),
    numericInputUsers,
    bespokeNumericInputFiles: sorted([
      ...new Set(
        Object.entries(numericInputUsers)
          .filter(([mechanism]) => mechanism !== CANONICAL_NUMERIC)
          .flatMap(([, users]) => users),
      ),
    ]),
    customRows: sortRecord(customRows),
    kindSwitches: sortRecord(kindSwitches),
    kindFolders: folders,
  }
}

export const GATED_LISTS = [
  'placementTool',
  'customInspector',
  'trailingSection',
  'handleKinds',
  'ownInputHandling',
  'numericInputMechanisms',
  'bespokeNumericInputFiles',
] as const satisfies readonly (keyof UniformityCounts)[]

export const GATED_MAPS = [
  'customRows',
  'inspectorCards',
  'inputSitesByFile',
  'kindSwitches',
] as const satisfies readonly (keyof UniformityCounts)[]

export function readBaseline(): UniformityCounts {
  return JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as UniformityCounts
}

if (import.meta.main) {
  const report = await computeUniformity()
  if (process.argv.includes('--write')) {
    const baseline = readBaseline()
    const next = { ...baseline }
    for (const key of GATED_LISTS) {
      const current = new Set(report[key])
      next[key] = baseline[key].filter((entry) => current.has(entry))
    }
    for (const key of GATED_MAPS) {
      const prev = baseline[key] ?? {}
      const curr = report[key]
      const lowered: Record<string, number> = {}
      for (const [entry, allowed] of Object.entries(prev)) {
        const now = curr[entry] ?? 0
        const kept = Math.min(allowed, now)
        if (kept > 0) lowered[entry] = kept
      }
      next[key] = sortRecord(lowered)
    }
    writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`)
    Bun.spawnSync(['bunx', 'biome', 'format', '--write', BASELINE_PATH], { stdout: 'ignore' })
    console.log(`Baseline lowered where entries are gone: ${relative(PACKAGES, BASELINE_PATH)}`)
  }
  const total = (builtinPlugin.nodes as unknown[]).length
  console.log(`Built-in kinds: ${total}`)
  console.log(`Placement tool (3D tool only): ${report.placementTool3d.length}`)
  for (const key of GATED_LISTS) {
    console.log(`\n${key}: ${report[key].length}`)
    for (const entry of report[key]) {
      const evidence = key === 'ownInputHandling' ? report.inputHandlingEvidence[entry] : undefined
      console.log(`  ${entry}${evidence ? `\n      ${evidence.join('\n      ')}` : ''}`)
    }
  }
  for (const key of GATED_MAPS) {
    const totalCount = Object.values(report[key]).reduce((sum, n) => sum + n, 0)
    console.log(`\n${key}: ${totalCount} across ${Object.keys(report[key]).length} entries`)
    for (const [entry, count] of Object.entries(report[key])) {
      console.log(`  ${entry}: ${count}`)
    }
  }
  console.log('\nnumeric input users by mechanism:')
  for (const [mechanism, users] of Object.entries(report.numericInputUsers)) {
    console.log(`  ${mechanism}: ${users.length}`)
  }
}
