import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, relative } from 'node:path'

/**
 * A server that settles an edit makes its own scene store. A module marked for the client is only
 * a reference there, and calling into it throws, so none may stand between the runtime and a store.
 */
test('a server can make a scene store: no client-only module on the way to it', () => {
  const root = dirname(import.meta.dir)
  const transpiler = new Bun.Transpiler({ loader: 'ts' })
  const seen = new Set<string>()
  const client: string[] = []
  const queue = [`${import.meta.dir}/index.ts`]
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
