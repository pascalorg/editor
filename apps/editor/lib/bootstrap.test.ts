import { expect, test } from 'bun:test'

/** The app as it starts, in a process of its own: it registers the kinds for good. */
const START = `
for (const name of ['@mint/pascal-plugin', '@webxr/plugin'])
  Bun.plugin({
    name,
    setup: (build) =>
      build.module(name, () => ({
        loader: 'object',
        exports: { mintPlugin: {}, mintHostPanel: { id: 'a', pluginId: 'a' }, webXRPlugin: {}, webXRHostPanel: { id: 'b', pluginId: 'b' } },
      })),
  })
globalThis.requestAnimationFrame ??= (run) => setTimeout(run, 0)
const { builtinEditRules, editRules } = await import('@pascal-app/core')
const before = editRules().length
await import('./lib/bootstrap')
const ids = editRules().map(({ id }) => id)
console.log(JSON.stringify({ before, missing: builtinEditRules.filter(({ id }) => !ids.includes(id)).length }))
process.exit(0)
`

test('the app runs the edit rules of the built-in kinds', () => {
  const { stdout, stderr } = Bun.spawnSync([process.execPath, '-e', START], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, NODE_ENV: 'production' },
  })
  const said = stdout.toString().trim().split('\n').at(-1)
  expect({ said, stderr: said ? '' : stderr.toString() }).toEqual({
    said: '{"before":0,"missing":0}',
    stderr: '',
  })
}, 120_000)
