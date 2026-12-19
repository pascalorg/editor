import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

test('production WebGPU renderers avoid the CPU multi-draw loop in BatchedMesh', () => {
  const packages = resolve(import.meta.dir, '../../../..')
  const offenders: string[] = []
  for (const pkg of ['nodes', 'viewer']) {
    const cwd = resolve(packages, pkg, 'src')
    const files = [...new Bun.Glob('**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs}').scanSync({ cwd })]
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      if (/\.test\.|(?:^|\/)__tests__\//.test(file)) continue
      if (pkg === 'viewer' && file === 'components/viewer/batched-mesh-spike.tsx') continue
      if (pkg === 'viewer' && file === 'engine/compiler/render-compiler.ts') continue
      if (
        /\bnew\s+(?:THREE\s*\.\s*)?BatchedMesh\s*\(/.test(readFileSync(resolve(cwd, file), 'utf8'))
      ) {
        offenders.push(pkg + '/src/' + file)
      }
    }
  }
  expect(offenders.sort()).toEqual([])
})
