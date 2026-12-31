import { afterAll, expect, mock, test } from 'bun:test'
import { type ArtifactStore, configureArtifactStore } from '@pascal-app/core'
import {
  compileGeometryScript,
  type GeometryScriptCompileOutput,
} from '@pascal-app/geometry-script'
import * as client from './client'

// The sandbox needs a browser; these run the same compiler here, and hold it at `whileCompiling`.
const sandboxCompile = client.compileGeometryScriptInWorker
let whileCompiling: (() => void) | null = null
mock.module('./client', () => ({
  ...client,
  compileGeometryScriptInWorker: async (
    input: Parameters<typeof sandboxCompile>[0],
  ): Promise<GeometryScriptCompileOutput> => {
    if (!whileCompiling) return sandboxCompile(input)
    const output = await compileGeometryScript({ code: input.code })
    whileCompiling()
    return output
  },
}))
const { compileAndStoreFinishScript, finishScriptHost } = await import('./finish-scripts')
const { compileAndStoreGeometryScript } = await import('./author')

const code = `export function build({ THREE: T }) {
  return new T.Mesh(new T.BoxGeometry(1, 1, 1, 24, 24, 24), new T.MeshStandardMaterial())
}`

/** Keeps its state behind `this`, as a class-based host store does, and stores half the bytes. */
class ProjectStore implements ArtifactStore {
  sizes = new Map<string, number>()
  url(sha256: string) {
    return this.sizes.has(sha256) ? `artifact://${sha256}` : null
  }
  async put(sha256: string, bytes: ArrayBuffer | Uint8Array) {
    this.sizes.set(sha256, bytes.byteLength / 2)
    return sha256
  }
  async text(sha256: string) {
    return this.sizes.has(sha256) ? code : null
  }
  storedByteLength(sha256: string) {
    return this.sizes.get(sha256)
  }
}

afterAll(() => {
  whileCompiling = null
  configureArtifactStore(null)
})

const floor = { nodeId: 'zone_floor', code, params: {}, inputs: {} } as unknown as Parameters<
  typeof compileAndStoreFinishScript
>[0]

test.each([
  ['a finish script', () => compileAndStoreFinishScript(floor)],
  ['an object', () => compileAndStoreGeometryScript({ code })],
  [
    'a refreshed finish script',
    async (artifacts: ArtifactStore) => {
      const host = finishScriptHost(artifacts)
      const stored = await host.readScript('module')
      // The other half of the race: the project changes between the read and the build.
      whileCompiling!()
      return host.build({ ...floor, code: stored ?? code, params: {} })
    },
  ],
])('%s lands whole in the project it was compiled for', async (_, compile) => {
  const [open, next] = [new ProjectStore(), new ProjectStore()]
  configureArtifactStore(open)
  whileCompiling = () => configureArtifactStore(next)

  const { sha256, script, manifest } = await compile(open)

  const { lod0, lod1, lod2 } = manifest.lods!
  if (lod1.kind !== 'mesh' || lod2.kind !== 'mesh') throw new Error('Expected two visual tiers')
  expect(new Set(open.sizes.keys())).toEqual(
    new Set([sha256, script, lod1.artifact, lod2.artifact]),
  )
  expect(open.sizes.size).toBe(4)
  expect(next.sizes.size).toBe(0)
  // The sizes are the store's, not the compiler's.
  expect(lod0.storedBytes).toBe(open.sizes.get(sha256)!)
  expect(lod1.cost.storedBytes).toBe(open.sizes.get(lod1.artifact)!)
  expect(lod2.cost.storedBytes).toBe(open.sizes.get(lod2.artifact)!)
})
