import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, relative } from 'node:path'

const root = dirname(import.meta.dir)

/**
 * A server settles edits with a scene store of its own, and reads and plans them through the other
 * entries. A module marked for the client is only a reference there, and calling into it throws, so
 * none may stand on the way.
 */
test('no client-only module on the way from an entry a server uses', async () => {
  const transpiler = new Bun.Transpiler({ loader: 'ts' })
  const seen = new Set<string>()
  const client: string[] = []
  const { exports } = await Bun.file(`${root}/../package.json`).json()
  // The whole of core and its translations hold the hooks too: a server only loads those.
  const queue = Object.entries<{ types: string }>(exports).flatMap(([entry, { types }]) =>
    entry === '.' || entry === './i18n'
      ? []
      : Bun.resolveSync(types.replace('./dist/', './').replace('.d.ts', ''), root),
  )
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    if (/^\s*['"]use client/.test(source)) {
      client.push(relative(root, file))
      continue
    }
    for (const { path } of transpiler.scanImports(source))
      if (path.startsWith('.')) queue.push(Bun.resolveSync(path, dirname(file)))
  }
  expect(seen).toContain(`${root}/store/use-scene.ts`)
  // Only read while a person operates a door or a window.
  expect(client).toEqual(['store/use-interactive.ts'])
})

/** Next refuses to build a server that reaches one of these hooks in a module without the mark. */
test('a module that uses a client hook of React says so', () => {
  const unmarked = [...new Bun.Glob('**/*.{ts,tsx}').scanSync(root)].filter((file) => {
    const source = readFileSync(`${root}/${file}`, 'utf8')
    return (
      !file.includes('.test.') &&
      !/^\s*['"]use client/.test(source) &&
      /import [^;']*\buse(Effect|LayoutEffect|InsertionEffect|Ref|State|Reducer|SyncExternalStore|ImperativeHandle|Transition|DeferredValue|Optimistic)\b[^;']* from 'react'/.test(
        source,
      )
    )
  })
  expect(unmarked).toEqual([])
})
