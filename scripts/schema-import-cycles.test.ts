import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { exports as coreExports } from '../packages/core/package.json'
import {
  coreImportGraph,
  cyclicComponents,
  declarationImportCycles,
  runtimeSpecifiers,
} from './schema-import-cycles'

const core = resolve(import.meta.dir, '../packages/core')
const coreSource = join(core, 'src')
const graph = coreImportGraph(coreSource)

function moduleEntry(path: string) {
  return `./dist/${path.replaceAll('\\', '/').replace(/\.tsx?$/, '.js')}`
}

test('cyclic module imports use portable relative specifiers', () => {
  expect(moduleEntry('lib\\example.ts')).toBe('./dist/lib/example.js')
})

test('core schema and node behavior import closures have no runtime cycles', () => {
  expect(declarationImportCycles(coreSource, graph)).toEqual([])
})

// The bundler puts modules of a cycle and those they read into one function. Entered at the wrong
// one, a module that settles a scene keeps an empty copy of what it reads, for as long as the
// process lives. Settlement stands on the geometry, so nothing of the geometry may import it.
test('what settles a scene is in no import cycle', () => {
  const cyclic = new Set(cyclicComponents(graph).flat())
  const settling = ['resolver', 'settlement', 'graph'].map((name) =>
    join(coreSource, `intent/${name}.ts`),
  )
  expect(settling.filter((file) => !graph.has(file))).toEqual([])
  expect(settling.filter((file) => cyclic.has(file))).toEqual([])
})

// A server bundle can enter a cycle at a different module than the public barrel.
// Cold ESM evaluation catches early reads even when other entry orders succeed.
test('core exports and every cyclic module initialize independently in Node', async () => {
  const entries = new Set(Object.values(coreExports).map((entry) => entry.import))
  for (const file of cyclicComponents(graph).flat()) {
    entries.add(moduleEntry(relative(coreSource, file)))
  }
  const run = promisify(execFile)
  const paths = [...entries]
  for (let i = 0; i < paths.length; i += 4) {
    await Promise.all(
      paths.slice(i, i + 4).map((path) =>
        run('node', ['--input-type=module', '-e', 'await import(process.argv[1])', path], {
          cwd: core,
        }),
      ),
    )
  }
}, 240_000)

test('runtime edges include barrels, side effects and deferred imports, but exclude type-only edges', () => {
  expect(
    runtimeSpecifiers(
      `
    import type { A } from './type-import'
    import { type B } from './named-type-import'
    export type { C } from './type-export'
    export { type D } from './named-type-export'
    type E = import('./import-type').E
    import './side-effect'
    import {} from './empty-import'
    import value, { type F } from './default'
    import * as namespace from './namespace'
    import { type G, value as other } from './mixed'
    export {} from './empty-export'
    export * from './barrel'
    export * as nested from './namespace-export'
    export { value, type H } from './mixed-export'
    const deferred = import('./dynamic')
    const common = require('./require')
    import legacy = require('./import-equals')
  `,
      'edges.ts',
    ),
  ).toEqual([
    './side-effect',
    './empty-import',
    './default',
    './namespace',
    './mixed',
    './empty-export',
    './barrel',
    './namespace-export',
    './mixed-export',
    './dynamic',
    './require',
    './import-equals',
  ])
})

test('cycles include self-imports and disjoint components, not one-way dependents', () => {
  expect(
    cyclicComponents(
      new Map([
        ['consumer', ['a']],
        ['a', ['b']],
        ['b', ['a']],
        ['self', ['self']],
        ['leaf', []],
        ['c', ['d']],
        ['d', ['c', 'leaf']],
      ]),
    ),
  ).toEqual([['a', 'b'], ['c', 'd'], ['self']])
})

test('schema gate follows aliases and ESM extensions through runtime barrels', () => {
  const directory = mkdtempSync(join(tmpdir(), 'schema-cycle-'))
  const root = join(directory, 'src')
  try {
    mkdirSync(join(root, 'schema'), { recursive: true })
    writeFileSync(
      join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          moduleResolution: 'bundler',
          module: 'esnext',
          paths: { '@runtime': ['./src/runtime.ts'] },
        },
        include: ['src'],
      }),
    )
    writeFileSync(join(root, 'schema/node.ts'), "import '@runtime'\nexport const node = 1\n")
    writeFileSync(join(root, 'runtime.ts'), "export * from './barrel.js'\n")
    writeFileSync(join(root, 'barrel.ts'), "export { node } from './schema/node.js'\n")
    expect(declarationImportCycles(root)).toEqual([['barrel.ts', 'runtime.ts', 'schema/node.ts']])
    writeFileSync(join(root, 'barrel.ts'), "export type { node } from './schema/node.js'\n")
    expect(declarationImportCycles(root)).toEqual([])
    writeFileSync(join(root, 'barrel.ts'), "export * from './missing.js'\n")
    expect(() => declarationImportCycles(root)).toThrow('Unresolved import')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

for (const source of [
  'import(specifier)',
  "import('./' + name)",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: source fixture for an interpolated import
  'import(`./${name}`)',
  'require(specifier)',
  "require('./' + name)",
  'const load = require; load(specifier)',
  "import { createRequire as makeLoader } from 'node:module'; const load = makeLoader(import.meta.url); load(specifier)",
  "import * as module from 'node:module'; module.createRequire(import.meta.url)(specifier)",
  "const { createRequire: makeLoader } = require('node:module'); makeLoader(import.meta.url)(specifier)",
  "require('node:module')['createRequire'](import.meta.url)(specifier)",
]) {
  test(`rejects hidden module edges: ${source}`, () => {
    expect(() => runtimeSpecifiers(source, 'hidden.ts')).toThrow(/module (specifier|loader)/)
  })
}

test('schema closure includes cycles outside schema and rejects hidden edges anywhere in core', () => {
  const directory = mkdtempSync(join(tmpdir(), 'schema-closure-'))
  const root = join(directory, 'src')
  try {
    mkdirSync(join(root, 'schema'), { recursive: true })
    mkdirSync(join(root, 'procedural-items'))
    writeFileSync(
      join(directory, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' }, include: ['src'] }),
    )
    writeFileSync(join(root, 'schema/types.ts'), "import '../procedural-items/node'\n")
    writeFileSync(join(root, 'procedural-items/node.ts'), "import './query'\n")
    writeFileSync(join(root, 'procedural-items/query.ts'), "import '../runtime'\n")
    writeFileSync(join(root, 'runtime.ts'), "export {} from './procedural-items/query'\n")
    writeFileSync(join(root, 'unreachable.ts'), "import './unreachable'\n")
    expect(declarationImportCycles(root)).toEqual([['procedural-items/query.ts', 'runtime.ts']])
    writeFileSync(join(root, 'procedural-items/node.ts'), "import './node'\n")
    expect(declarationImportCycles(root)).toEqual([['procedural-items/node.ts']])
    writeFileSync(join(root, 'procedural-items/node.ts'), "import type {} from './query'\n")
    expect(declarationImportCycles(root)).toEqual([])
    // A runtime declaration can reach the same cycle without any import from schema.
    mkdirSync(join(root, 'node-behaviors'))
    writeFileSync(join(root, 'node-behaviors/host.ts'), "import '../runtime'\n")
    expect(declarationImportCycles(root)).toEqual([['procedural-items/query.ts', 'runtime.ts']])
    writeFileSync(join(root, 'unreachable.ts'), 'const path = "./runtime"; import(path)\n')
    expect(() => declarationImportCycles(root)).toThrow('Non-literal module specifier')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
