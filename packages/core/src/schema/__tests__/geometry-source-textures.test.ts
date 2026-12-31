import { expect, test } from 'bun:test'
import { GeometryArtifactManifest, GeometryScriptSource } from '../index'

const stats = {
  meshes: 1,
  emissiveMeshes: 0,
  transparentMeshes: 0,
  animatedMeshes: 0,
  distinctMaterials: 1,
}
const embeddedTextures = {
  count: 2,
  uncompressedCount: 1,
  totalEncodedBytes: 4096,
  estimatedGpuBytes: 5_592_405,
  maxWidth: 1024,
  maxHeight: 512,
}
const manifest = { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, triangles: 12 }

test('embedded texture evidence survives source parsing', () => {
  const source = {
    kind: 'script',
    script: 'a'.repeat(64),
    artifact: 'b'.repeat(64),
    manifest: { ...manifest, stats: { ...stats, embeddedTextures } },
  }
  expect(GeometryScriptSource.parse(source).manifest.stats).toEqual({ ...stats, embeddedTextures })
})

test('older manifests parse unchanged, with or without stats', () => {
  expect(GeometryArtifactManifest.parse(manifest).stats).toBeUndefined()
  expect(GeometryArtifactManifest.parse({ ...manifest, stats }).stats).toStrictEqual(stats)
})

test('encoded bytes may be unknown; texture counts must be nonnegative integers', () => {
  const parse = (change: object) =>
    GeometryArtifactManifest.safeParse({
      ...manifest,
      stats: { ...stats, embeddedTextures: { ...embeddedTextures, ...change } },
    }).success
  expect(parse({ totalEncodedBytes: undefined })).toBe(true)
  expect(parse({ count: -1 })).toBe(false)
  expect(parse({ estimatedGpuBytes: 1.5 })).toBe(false)
})
