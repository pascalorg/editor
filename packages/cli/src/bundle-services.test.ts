import { afterAll, describe, expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { type BundledService, bundleServices } from '../scripts/bundle-services.js'

const SHARED_MARKER = 'pascal-shared-module-marker'

/**
 * Stand-ins for the MCP server and its geometry worker: two entries over one shared module,
 * where the shared module is the one that locates a sibling through `import.meta.url`.
 */
const SOURCES: Record<string, string> = {
  'shared.ts': `import { fileURLToPath } from 'node:url'
export function describeShared(): string {
  return '${SHARED_MARKER}'
}
export function sibling(name: string): string {
  return fileURLToPath(new URL(\`./\${name}\`, import.meta.url))
}
`,
  'service.ts': `#!/usr/bin/env node
import { describeShared, sibling } from './shared'
export const serviceName = 'service'
const { lazy } = await import('./lazy')
process.stdout.write(
  JSON.stringify({
    shared: describeShared(),
    worker: sibling('worker.js'),
    lazy,
    version: process.env.PASCAL_MCP_VERSION,
  }),
)
`,
  // The real worker strips these before it runs a module, and still loads a chunk afterwards.
  'worker.ts': `import { describeShared } from './shared'
for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'Request', 'Response']) {
  Reflect.deleteProperty(globalThis, name)
}
for (const name of ['getBuiltinModule', 'binding', 'dlopen']) Reflect.deleteProperty(process, name)
const { lazy } = await import('./lazy')
process.stdout.write(\`\${describeShared()} \${lazy}\`)
`,
  'lazy.ts': `export const lazy = 'lazy-chunk-loaded'
`,
  'worker-importing-service.ts': `const service = await import('./service')
process.stdout.write(service.serviceName)
`,
}

const run = promisify(execFile)
const nodeBinary = process.env.PASCAL_NODE_BINARY || 'node'
// Node reports module URLs by their real path, and the temporary directory is a symlink on macOS.
const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pascal-cli-bundle-services-')))
const sourceDirectory = path.join(root, 'sources')
await mkdir(sourceDirectory)
await Promise.all(
  Object.entries(SOURCES).map(([name, source]) =>
    writeFile(path.join(sourceDirectory, name), source),
  ),
)
const service: BundledService = {
  source: path.join(sourceDirectory, 'service.ts'),
  fileName: 'service.mjs',
}
const worker: BundledService = {
  source: path.join(sourceDirectory, 'worker.ts'),
  fileName: 'worker.js',
}

afterAll(() => rm(root, { recursive: true, force: true }))

describe('service bundling', () => {
  test('writes the code two services share once, in one flat directory', async () => {
    const outputDirectory = path.join(root, 'shared-once')

    const files = await bundleServices({
      services: [service, worker],
      outputDirectory,
      version: '9.9.9',
    })

    const entries = await readdir(outputDirectory, { withFileTypes: true })
    expect(entries.every((entry) => entry.isFile())).toBe(true)
    const names = entries.map((entry) => entry.name)
    expect(new Set(names)).toEqual(new Set(files.map((file) => file.fileName)))
    expect(names).toContain('service.mjs')
    expect(names).toContain('worker.js')
    expect(names).not.toContain('service.js')
    for (const file of files) {
      expect((await stat(path.join(outputDirectory, file.fileName))).size).toBe(file.bytes)
    }
    const holders: string[] = []
    for (const name of names) {
      const content = await readFile(path.join(outputDirectory, name), 'utf8')
      if (content.includes(SHARED_MARKER)) holders.push(name)
    }
    expect(holders).toHaveLength(1)
    expect(['service.mjs', 'worker.js']).not.toContain(holders[0])
  })

  test('keeps each service runnable under its name, with siblings found from a chunk', async () => {
    const outputDirectory = path.join(root, 'runnable')
    await bundleServices({ services: [service, worker], outputDirectory, version: '9.9.9' })
    const servicePath = path.join(outputDirectory, 'service.mjs')

    const started = await run(nodeBinary, [servicePath], { cwd: root })
    // The MCP server starts its worker by absolute path, with an empty environment.
    const node = (await run(nodeBinary, ['-p', 'process.execPath'])).stdout.trim()
    const worked = await run(node, [path.join(outputDirectory, 'worker.js')], {
      cwd: root,
      env: {},
    })

    expect(JSON.parse(started.stdout)).toEqual({
      shared: SHARED_MARKER,
      worker: path.join(outputDirectory, 'worker.js'),
      lazy: 'lazy-chunk-loaded',
      version: '9.9.9',
    })
    expect(worked.stdout).toBe(`${SHARED_MARKER} lazy-chunk-loaded`)
    expect(await readFile(servicePath, 'utf8')).toStartWith('#!/usr/bin/env node\n')
    if (process.platform !== 'win32') {
      expect((await stat(servicePath)).mode & 0o111).toBe(0o111)
    }
  })

  test('drops the chunks an earlier build left behind', async () => {
    const outputDirectory = path.join(root, 'rebuilt')
    await bundleServices({ services: [service, worker], outputDirectory, version: '9.9.9' })
    await writeFile(path.join(outputDirectory, 'service-stale000.js'), 'export {}\n')

    const files = await bundleServices({
      services: [service, worker],
      outputDirectory,
      version: '9.9.9',
    })

    expect(new Set(await readdir(outputDirectory))).toEqual(
      new Set(files.map((file) => file.fileName)),
    )
  })

  test('refuses to rename a service that another file imports by name', async () => {
    const importer: BundledService = {
      source: path.join(sourceDirectory, 'worker-importing-service.ts'),
      fileName: 'worker-importing-service.js',
    }

    const bundling = bundleServices({
      services: [service, importer],
      outputDirectory: path.join(root, 'imported-entry'),
      version: '9.9.9',
    })

    await expect(bundling).rejects.toThrow(
      'service.js cannot be renamed to service.mjs: worker-importing-service.js imports it by name',
    )
  })
})
