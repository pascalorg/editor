import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const rule = './scripts/biome/element-predicate.grit'

test('the element predicate gate covers runtime and tests, except the predicate module', async () => {
  const config = Bun.JSONC.parse(await Bun.file(join(root, 'biome.jsonc')).text())
  const override = config.overrides.find((entry: { plugins?: string[] }) =>
    entry.plugins?.includes(rule),
  )
  expect(override?.includes).toEqual([
    'packages/**/src/**',
    'apps/editor/**',
    'scripts/perf/**',
    '!packages/core/src/schema/element-class-names.ts',
  ])
})

test('literal element branches fail the gate in either orientation; the shared predicate passes', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'element-predicate-'))
  try {
    writeFileSync(
      join(scratch, 'biome.json'),
      JSON.stringify({
        linter: { rules: { preset: 'none' } },
        plugins: [join(root, rule)],
      }),
    )
    const source = join(scratch, 'sample.ts')
    const run = (text: string) => {
      writeFileSync(source, text)
      return Bun.spawnSync(
        [
          Bun.resolveSync('@biomejs/biome/bin/biome', root),
          'lint',
          `--config-path=${scratch}`,
          source,
        ],
        { cwd: root },
      )
    }
    for (const expression of [
      "node.type === 'element'",
      "node?.type !== 'element'",
      "'element' === nodes.get(id)?.type",
      "type === 'element'",
      "'element' !== type",
      "doc.byKind('element')",
      "doc.hasKind('element')",
    ]) {
      const result = run(`const element = ${expression}`)
      expect(result.exitCode).toBe(1)
      expect(result.stderr.toString()).toContain('Use isElementNode')
    }
    expect(run("switch (node.type) { case 'element': break }").exitCode).toBe(1)
    expect(run('const element = isElementNode(node)').exitCode).toBe(0)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
