import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const src = fileURLToPath(new URL('..', import.meta.url))

test('every message is written where the extractor sees it', () => {
  // It reads `i18n._({…})` and objects marked `/* i18n */`; any other keeps its {placeholders} in
  // production, where Lingui has no compiler.
  const unseen: string[] = []
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || /\.test\.|__tests__|definition-messages/.test(file)) continue
    const source = readFileSync(`${src}${file}`, 'utf8')
    for (const match of source.matchAll(/\{\s*id:\s*(['"])([\w.-]+)\1,\s*message:/g)) {
      const before = source.slice(Math.max(0, match.index - 80), match.index)
      if (/(^|[^\w$])i18n\.(_|t)\(\s*$/.test(before)) continue
      if (/\/\*+\s*i18n\s*\*+\/\s*\(?\s*$/.test(before)) continue
      unseen.push(`${file}: ${match[2]}`)
    }
  }
  expect(unseen).toEqual([])
})

test('the beam panel fills in its measures in production', () => {
  const result = Bun.spawnSync(
    [
      'bun',
      '--eval',
      `
        import { BeamNode, defaultI18n } from '@pascal-app/core'
        import { beamParametrics } from ${JSON.stringify(`${src}beam/parametrics.ts`)}
        const beam = BeamNode.parse({ start: [0, 0], end: [3, 0] })
        const groups = beamParametrics.target.groups(beam, {
          sceneApi: { nodes: () => ({ [beam.id]: beam }) },
        })
        const { hint } = groups.flatMap((group) => group.fields).find((field) => field.hint)
        console.log(defaultI18n._(hint))
      `,
    ],
    {
      cwd: src,
      env: { ...process.env, NODE_ENV: 'production' },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toMatch(
    /^3(\.00)? ?m long, underside [\d.]+ ?m over the floor, ceiling plane [\d.]+ ?m\.\n$/,
  )
})
