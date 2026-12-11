import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { cyclicComponents, runtimeSpecifiers, schemaImportCycles } from './schema-import-cycles'

test('core schema import closures have no runtime cycles', () => {
  expect(schemaImportCycles(resolve(import.meta.dir, '../packages/core/src'))).toEqual([])
})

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
    expect(schemaImportCycles(root)).toEqual([['barrel.ts', 'runtime.ts', 'schema/node.ts']])
    writeFileSync(join(root, 'barrel.ts'), "export type { node } from './schema/node.js'\n")
    expect(schemaImportCycles(root)).toEqual([])
    writeFileSync(join(root, 'barrel.ts'), "export * from './missing.js'\n")
    expect(() => schemaImportCycles(root)).toThrow('Unresolved import')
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
    expect(schemaImportCycles(root)).toEqual([['procedural-items/query.ts', 'runtime.ts']])
    writeFileSync(join(root, 'procedural-items/node.ts'), "import './node'\n")
    expect(schemaImportCycles(root)).toEqual([['procedural-items/node.ts']])
    writeFileSync(join(root, 'procedural-items/node.ts'), "import type {} from './query'\n")
    expect(schemaImportCycles(root)).toEqual([])
    writeFileSync(join(root, 'unreachable.ts'), 'const path = "./runtime"; import(path)\n')
    expect(() => schemaImportCycles(root)).toThrow('Non-literal module specifier')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
