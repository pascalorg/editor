import { expect, test } from 'bun:test'
import { builtinPlugin } from '../index'
import {
  collectHandleKinds,
  computeUniformity,
  countCustomRows,
  countInspectorCards,
  countKindSwitches,
  countSwitchesBySource,
  GATED_LISTS,
  GATED_MAPS,
  readBaseline,
  type UniformityCounts,
} from './uniformity-counts'

const GUIDANCE: Record<keyof UniformityCounts, string> = {
  placementTool:
    'Place new kinds through the shared tool family instead of shipping a kind-owned `tool`.',
  customInspector:
    'Declare parameters for the generated inspector; a special need is one custom row, not a `customPanel`.',
  inspectorCards:
    'Give the generated inspector the fields it lacks; another card, in the kind or in the editor, is a counted exception.',
  trailingSection: 'Use generated fields and actions for inspector sections.',
  inputSitesByFile: 'Use the shared tool family and handles for raw input.',
  handleKinds: 'Use point, extent, angle or action.',
  ownInputHandling:
    'Route pointer and keyboard input through the shared tool family and handles instead of subscribing to raw events in the kind folder.',
  numericInputMechanisms: 'Use the shared `SliderControl` for sliders and number inputs.',
  bespokeNumericInputFiles: 'Use the shared `SliderControl` for sliders and number inputs.',
  customRows:
    'Declare standard generated inspector fields instead of adding `kind: "custom"` rows.',
  kindSwitches:
    'Use registry capabilities/definitions instead of adding `kind ===` / `type ===` node-kind branches in `editor/src` or `core/src`.',
}

const LOWER_BASELINE =
  'run `bun run uniformity --write` in packages/nodes to drop the gone entries from uniformity-baseline.json, and commit it'

test('built-ins leave inspector contributions on their counted node definitions', () => {
  expect(builtinPlugin.inspectorExtensions ?? []).toEqual([])
})

test('handle kinds are read from the union, however it is laid out', () => {
  const members = `type A = { kind: 'a' }
    type B<N> = { value: N } & { kind: 'b' }`
  for (const union of ['A | B<N>', '\n  | A\n  | B<N>', '\n  A | B<N>'])
    expect(
      collectHandleKinds(`${members}\nexport type HandleDescriptor<N = any> = ${union}`),
    ).toEqual(['a', 'b'])
})

test('uniformity counts only go down', async () => {
  const current = await computeUniformity()
  const baseline = readBaseline()
  const problems: string[] = []

  expect(current.handleKinds).toEqual(['action', 'angle', 'extent', 'point'])
  expect(current.numericInputMechanisms).toEqual(['SliderControl'])
  expect(current.bespokeNumericInputFiles).toEqual([])
  for (const key of GATED_LISTS) {
    const allowed = new Set(baseline[key])
    const now = new Set(current[key])
    const added = current[key].filter((entry) => !allowed.has(entry))
    const gone = baseline[key].filter((entry) => !now.has(entry))
    if (added.length > 0) {
      problems.push(
        `${key} rose from ${allowed.size} to ${now.size}; new: ${added.join(', ')}. ${GUIDANCE[key]}`,
      )
    }
    if (gone.length > 0) {
      problems.push(
        `${key} dropped (${gone.join(', ')}). Good: ${LOWER_BASELINE} so it cannot rise again.`,
      )
    }
  }
  for (const key of GATED_MAPS) {
    const allowedMap = baseline[key] ?? {}
    const currentMap = current[key]
    const entries = new Set([...Object.keys(allowedMap), ...Object.keys(currentMap)])
    for (const entry of [...entries].sort()) {
      const allowed = allowedMap[entry] ?? 0
      const now = currentMap[entry] ?? 0
      if (now > allowed) {
        problems.push(`${key}[${entry}] rose from ${allowed} to ${now}. ${GUIDANCE[key]}`)
      } else if (now < allowed) {
        problems.push(
          `${key}[${entry}] dropped from ${allowed} to ${now}. Good: ${LOWER_BASELINE} so it cannot rise again.`,
        )
      }
    }
  }

  expect(problems, problems.join('\n')).toEqual([])
}, 120_000)

test('countKindSwitches follows imported guards and callbacks across framework files', () => {
  const kinds = new Set(['slab', 'wall', 'element', 'door'])
  const declarations = [
    "export const loadBearing = nativeGuard<WallNode>('wall')",
    "export function panel(n: AnyNode): n is DoorNode { return n.type === 'door' }",
    "export const floor = (n:AnyNode) => n?.type === 'slab'",
    "export const byKind = { swinging(n: AnyNode) {return n.type === 'door'} }",
    "export function isElementNode(n: AnyNode) {return n.type === 'element'}",
  ]
  const count = (text: string) => countKindSwitches(text, 'consumer.tsx', kinds, declarations)
  expect(count("byKind['swinging'](n)")).toBe(1)
  expect(count("import {panel as accepts} from './guards'; accepts(n); nodes.some(accepts)")).toBe(
    2,
  )
  expect(
    count('impl.loadBearing(n); nodes.filter(floor); const guard=isNativeWall; guard(n)'),
  ).toBe(3)
  expect(
    count(
      "isElementNode(n); isNativeConstruction(n); hasNativeTrait(n,'wallCut'); provides(n, 'custom')",
    ),
  ).toBe(0)
})

test('countKindSwitches normalizes operand order and bracket access and ignores comments and strings', () => {
  const kinds = new Set(['wall', 'slab', 'roof', 'shelf'])
  const count = (src: string, file = 'sample.tsx') => countKindSwitches(src, file, kinds)

  expect(count("if (node.type === 'wall') {}")).toBe(1)
  expect(count("if ('wall' === node.type) {}")).toBe(1)
  expect(count("if (node['type'] === 'wall') {}")).toBe(1)
  expect(count("if ('wall' === node['type']) {}")).toBe(1)
  expect(count("if (node?.['kind'] !== 'slab') {}")).toBe(1)
  expect(count("if ('roof' !== nodeType) {}")).toBe(1)
  expect(count("if (selectedKind === 'shelf') {}")).toBe(1)
  expect(count('if (node[`type`] === `wall`) {}')).toBe(1)
  expect(count("switch (node.type) { case 'wall': break; case 'slab': break }")).toBe(2)

  // Comments and string literals must not count as branches.
  expect(
    count(`
      // node.type === 'wall'
      /* 'slab' === node['type'] */
      /** node.kind === 'roof' */
      const note = "node.type === 'wall'"
      const other = node.type === 'not-a-kind'
    `),
  ).toBe(0)
})

test('custom rows in dynamic target groups cannot escape the count', () => {
  const base = [{ fields: [{ kind: 'custom' }] }]
  expect(
    countCustomRows({ groups: base, target: { groups: () => [{ fields: [{ kind: 'custom' }] }] } }),
  ).toBe(2)
  expect(countCustomRows({ groups: base, target: { groups: base } })).toBe(2)
  const commit = (_node: unknown, _patch: unknown, context: { setView?: (view: object) => void }) =>
    context.setView?.({})
  expect(countCustomRows({ groups: [], target: { groups: [], commit } })).toBe(1)
})

test('an inspector card is counted wherever it is drawn and whatever it is called', async () => {
  const card = (tag: string, specifier: string) =>
    `import { ${specifier} } from './panel-wrapper'\nexport const P = () => <${tag} title="x" />`
  expect(countInspectorCards(card('PanelWrapper', 'PanelWrapper'))).toBe(1)
  expect(countInspectorCards(card('Card', 'PanelWrapper as Card'))).toBe(1)
  expect(countInspectorCards('// <PanelWrapper> draws every card')).toBe(0)
  for (const drawn of [
    "import * as panels from './panel-wrapper'\nexport const P = () => <panels.PanelWrapper />",
    "import { PanelWrapper } from './panel-wrapper'\nconst Card = PanelWrapper\nexport const P = () => <Card />",
    "import { PanelWrapper as W } from './panel-wrapper'\nexport const P = () => createElement(W, {})",
  ])
    expect(countInspectorCards(drawn), drawn).toBe(1)

  // The base plate's card replaces the slab's generated inspector without a `customPanel`.
  const current = await computeUniformity()
  expect(current.customInspector).not.toContain('slab')
  expect(current.inspectorCards).toHaveProperty(
    ['editor/src/components/ui/panels/floor-foundation-panel.tsx'],
    1,
  )
}, 120_000)

test('switch diagnostics partition production and historical uses without losing aliases or editor totals', () => {
  const report = countSwitchesBySource(
    [
      [
        'core/src/guards.ts',
        "export function storey(n: AnyNode): n is LevelNode { return n.type === 'level' }",
      ],
      [
        'editor/src/view.ts',
        "import {storey as owner} from './guards'; nodes.filter(owner); isNativeWall(n)",
      ],
      ['core/src/utils/old-migration.ts', "n.type === 'wall'"],
      ['editor/src/lib/example.test-fixture.ts', "n.type === 'level'"],
      ['core/src/lib/__fixtures__/scene.ts', 'isNativeWall(n)'],
    ],
    new Set(['level', 'wall']),
  )
  expect(report).toMatchObject({
    elementKindSwitches: 1,
    spatialContainerSwitches: 2,
    legacyAndFixtureSwitches: 3,
    editorSwitches: 3,
  })
  expect(Object.values(report.kindSwitches).reduce((sum, n) => sum + n, 0)).toBe(6)
})

test('a single-kind question counts even through a trait, shape, helper or lookup', () => {
  const kinds = new Set(builtinPlugin.nodes!.map((def) => def.kind))
  for (const [snippet, total] of [
    ["hasNativeTrait(n,'joins'); def.traits.includes('roofSurface')", 2],
    ["def.surfaceRole === 'ceiling'; 'level-polygon' === def.frame", 2],
    ["spatialOwner(n, 'space'); matches(n, 'wall'); matches('slab', n)", 3],
    ["'topology' in n; 'asset' in n; 'recipe' in n; Object.hasOwn(n,'topology')", 4],
    ["new Set(['wall','zone']); new Map([['slab', fn]])", 3],
    ["const table = {wall: f, 'roof-segment': g, [`item`]: h}; table[n.type]", 3],
    ["({wall: 1, default: 0})[kind]; ['wall','level'].includes(n.type)", 3],
    ['const fns={wall: f, unknown: g}; fns[n.type](n)', 1],
    ['({wall:f,unknown:g})[n.kind](n)', 1],
    ["const trait=hasNativeTrait; trait(n,'joins')", 1],
    ['roomById(nodes,id); levelById(nodes,id); roomsOf(nodes,id)', 3],
    ["hasNativeTrait(n,'path'); 'position' in n; def.surfaceRole === 'joinery'", 0],
    ["nodeAt(nodes, id, 'wall'); ancestorAt(nodes, n, 'level'); childrenAt(nodes, p, 'zone')", 3],
    [
      "queryNodes(nodes, {type:'wall', parentId: id}); queryNodes(nodes, {type:['wall','slab']})",
      3,
    ],
    ["queryNodes(nodes, {parentId: 'wall'})", 0],
    ["const node = {type:'wall', name:'item'}; log('wall')", 0],
  ] as const)
    expect(countKindSwitches(snippet, 'example.ts', kinds), snippet).toBe(total)
  const report = countSwitchesBySource(
    [['core/src/x.ts', "spatialOwner(n,'storey'); spatialOwner(n,'space')"]],
    kinds,
  )
  expect(report.spatialContainerSwitches).toBe(2)
})
