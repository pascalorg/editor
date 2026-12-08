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
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { builtinPlugin } from '../index'

const NODES_SRC = join(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES = join(NODES_SRC, '..', '..')
export const BASELINE_PATH = join(NODES_SRC, '__tests__', 'uniformity-baseline.json')

export type UniformityCounts = {
  /** Kinds whose definition ships a placement tool (3D `tool` or a floor-plan-only tool). */
  placementTool: string[]
  /** Kinds whose `parametrics.customPanel` replaces the generated inspector. */
  customInspector: string[]
  /** Distinct handle descriptor kinds in `@pascal-app/core/src/registry/handles.ts`. */
  handleKinds: string[]
  /** Kinds whose folder subscribes to raw pointer or keyboard input itself. */
  ownInputHandling: string[]
  /** Distinct slider and number-input mechanisms used by panels and tools. */
  numericInputMechanisms: string[]
  /** Files that use a numeric-input mechanism other than the shared `SliderControl`. */
  bespokeNumericInputFiles: string[]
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
    if (entry === 'node_modules' || entry === '__tests__' || entry === '__bench__') continue
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
    else if (/\.tsx?$/.test(entry) && !/\.(test|bench)\.tsx?$/.test(entry)) out.push(path)
  }
  return out
}

/** Maps each built-in kind to the folder whose `definition.render` exports it. */
async function kindFolders(): Promise<Record<string, string>> {
  const byDefinition = new Map<unknown, string>()
  const { builtinRenderDefinitions } = await import('../builtin-definitions')
  for (const def of builtinRenderDefinitions) byDefinition.set(def, def.kind)
  const folders: Record<string, string> = {}
  for (const folder of readdirSync(NODES_SRC)) {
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

// Raw input a kind subscribes to itself. Tool-lifecycle events such as
// `tool:cancel` are framework-emitted and not counted.
const INPUT_PATTERNS: [label: string, pattern: RegExp][] = [
  [
    'DOM listener',
    /addEventListener\(\s*['"](pointer\w*|lostpointercapture|mouse\w*|key\w*|click|dblclick|contextmenu|wheel)['"]/,
  ],
  [
    'event-bus pointer event',
    /\.on\(\s*['"][\w-]+:(click|double-click|move|enter|leave|pointer\w*|context-menu)['"]/,
  ],
  ['JSX pointer or key prop', /\bon(Pointer\w+|Key(Down|Up)|DoubleClick|ContextMenu|Wheel)=\{/],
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
  'editor/src/components/ui/controls/metric-control.tsx',
  'editor/src/components/ui/primitives/number-input.tsx',
  'editor/src/components/ui/primitives/slider.tsx',
  'editor/src/components/ui/slider.tsx',
])

const HANDLES_FILE = join(PACKAGES, 'core/src/registry/handles.ts')

function collectHandleKinds(): string[] {
  const text = readFileSync(HANDLES_FILE, 'utf8')
  const unionMatch = text.match(
    /export type HandleDescriptor<[^>]*>\s*=([\s\S]*?)(?:\n\n|\n\/\*\*)/,
  )
  if (!unionMatch) throw new Error('Could not locate HandleDescriptor union in core handles.ts')
  const memberNames = [...unionMatch[1]!.matchAll(/\|\s*([A-Za-z0-9_]+)/g)].map((m) => m[1]!)
  const kinds: string[] = []
  for (const name of memberNames) {
    const defMatch = text.match(
      new RegExp(`export type ${name}\\b[\\s\\S]*?\\bkind:\\s*'([a-z0-9-]+)'`),
    )
    if (!defMatch) throw new Error(`Could not locate kind literal for handle type "${name}"`)
    kinds.push(defMatch[1]!)
  }
  return [...new Set(kinds)].sort()
}

export async function computeUniformity(): Promise<UniformityReport> {
  const defs = builtinPlugin.nodes as any[]
  const sorted = (kinds: string[]) => [...kinds].sort()

  const placementTool3d = sorted(defs.filter((d) => d.tool).map((d) => d.kind))
  const placementTool = sorted(
    defs.filter((d) => d.tool || d.extensions?.[FLOORPLAN_EXTENSION]?.tool).map((d) => d.kind),
  )
  const customInspector = sorted(defs.filter((d) => d.parametrics?.customPanel).map((d) => d.kind))

  const folders = await kindFolders()
  const inputHandlingEvidence: Record<string, string[]> = {}
  for (const def of defs) {
    const folder = folders[def.kind]
    if (!folder) throw new Error(`No source folder found for built-in kind "${def.kind}"`)
    const hits = new Set<string>()
    for (const file of sourceFiles(join(NODES_SRC, folder))) {
      const text = readFileSync(file, 'utf8')
      for (const [label, pattern] of INPUT_PATTERNS) {
        if (pattern.test(text)) hits.add(`${relative(NODES_SRC, file)} (${label})`)
      }
    }
    if (hits.size > 0) inputHandlingEvidence[def.kind] = [...hits].sort()
  }

  const numericInputUsers: Record<string, string[]> = {}
  for (const root of ['nodes/src', 'editor/src']) {
    for (const file of sourceFiles(join(PACKAGES, root))) {
      const rel = relative(PACKAGES, file)
      if (MECHANISM_DEFINITIONS.has(rel)) continue
      const text = readFileSync(file, 'utf8')
      for (const [mechanism, pattern] of NUMERIC_PATTERNS) {
        if (!pattern.test(text)) continue
        numericInputUsers[mechanism] ??= []
        numericInputUsers[mechanism].push(rel)
      }
    }
  }
  for (const users of Object.values(numericInputUsers)) users.sort()

  return {
    placementTool,
    placementTool3d,
    customInspector,
    handleKinds: collectHandleKinds(),
    ownInputHandling: sorted(Object.keys(inputHandlingEvidence)),
    inputHandlingEvidence,
    numericInputMechanisms: sorted(Object.keys(numericInputUsers)),
    numericInputUsers,
    bespokeNumericInputFiles: sorted([
      ...new Set(
        Object.entries(numericInputUsers)
          .filter(([mechanism]) => mechanism !== CANONICAL_NUMERIC)
          .flatMap(([, users]) => users),
      ),
    ]),
    kindFolders: folders,
  }
}

export const GATED_LISTS = [
  'placementTool',
  'customInspector',
  'handleKinds',
  'ownInputHandling',
  'numericInputMechanisms',
  'bespokeNumericInputFiles',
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
  console.log('\nnumeric input users by mechanism:')
  for (const [mechanism, users] of Object.entries(report.numericInputUsers)) {
    console.log(`  ${mechanism}: ${users.length}`)
  }
}
