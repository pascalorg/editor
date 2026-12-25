import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * `tsc` over the app. Plugins from outside ship their TypeScript sources, so it checks those too, and
 * their authors write against the types of an earlier release. What breaks in them when they run is
 * patched (`patches/`, `lib/shipped-plugins.test.ts`). What is wrong in types alone is listed, error
 * by error and with the reason, in `plugin-type-errors.json`: an error that is not in the list fails,
 * and so does an entry whose error is gone. After looking at each, `--write` updates the list.
 */
type Known = Record<string, { why: string; errors: Record<string, string[]> }>
const file = fileURLToPath(new URL('plugin-type-errors.json', import.meta.url))
const known: Known = JSON.parse(readFileSync(file, 'utf8'))

const { stdout, stderr, status } = spawnSync(
  process.execPath,
  ['x', 'tsc', '--noEmit', '--pretty', 'false'],
  { encoding: 'utf8', maxBuffer: 1 << 28 },
)
const found: Known = Object.fromEntries(
  Object.entries(known).map(([name, { why }]) => [name, { why, errors: {} }]),
)
const failures: string[] = []
let shown = false
for (const line of stdout.split('\n')) {
  // An indented line says more about the error above it.
  if (/^\s/.test(line)) {
    if (shown) failures.push(line)
    continue
  }
  if (!line) continue
  const [, name, path, at, code] =
    line.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\/([^(]*)\((\d+,\d+)\): error (TS\d+)/) ?? []
  const listed = name ? known[name] : undefined
  if (listed) {
    const { errors } = found[name!]!
    errors[path!] = [...(errors[path!] ?? []), `${at} ${code}`]
  }
  shown = !listed?.errors[path!]?.includes(`${at} ${code}`)
  if (shown) failures.push(line)
}

if (process.argv.includes('--write')) {
  writeFileSync(file, `${JSON.stringify(found, null, 2)}\n`)
  process.exit(0)
}
for (const [name, { why, errors }] of Object.entries(known)) {
  console.log(`${name}: ${Object.values(errors).flat().length} known type errors. ${why}`)
  for (const [path, entries] of Object.entries(errors))
    for (const entry of entries)
      if (!found[name]!.errors[path]?.includes(entry))
        failures.push(`${name}/${path} ${entry}: this error is gone, take it off the list`)
}
const listed = Object.values(found).some(({ errors }) => Object.keys(errors).length)
if (failures.length || stderr || (status && !listed)) {
  console.error([...failures, stderr].join('\n'))
  process.exit(1)
}
