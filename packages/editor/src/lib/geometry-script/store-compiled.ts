import {
  type ArtifactStore,
  type CompiledGeometryScript,
  GEOMETRY_SCRIPT_MIME_TYPES,
  type GeometryArtifactMetadata,
  publishVisualLods,
} from '@pascal-app/core'
import { storedVisualCosts } from '@pascal-app/core/schema'
import type { GeometryScriptCompileOutput } from '@pascal-app/geometry-script'

/**
 * Stores what a compile returned (its GLB, visual tiers and module text) and answers it with the
 * stored hashes and sizes. Take `artifacts` before the compile is awaited: the scene may show
 * another project, with another store, by the time it resolves.
 */
export async function storeCompiledScript(
  { glb, sidecars, geometry: _geometry, ...compiled }: GeometryScriptCompileOutput,
  code: string,
  artifacts: ArtifactStore,
  context: { nodeId: string; metadata: GeometryArtifactMetadata },
): Promise<CompiledGeometryScript> {
  const [sha256, manifest] = await Promise.all([
    artifacts.put(compiled.sha256, glb, 'model/gltf-binary', context),
    publishVisualLods(compiled.manifest, sidecars, (hash, data) =>
      artifacts.put(hash, data, 'model/gltf-binary', context),
    ),
    artifacts.put(
      compiled.script,
      new TextEncoder().encode(code),
      GEOMETRY_SCRIPT_MIME_TYPES.three,
      context,
    ),
  ])
  return {
    ...compiled,
    manifest: storedVisualCosts(manifest, sha256, (hash) => artifacts.storedByteLength?.(hash)),
    sha256,
  }
}
