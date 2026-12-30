import type { GeometryArtifactManifest, VisualTier } from '../schema/geometry-source'

/** Publish every referenced payload before the node, adopting the store's post-compression hash. */
export async function publishVisualLods<T>(
  manifest: GeometryArtifactManifest,
  bytes: Record<string, T> | undefined,
  put: (hash: string, data: T) => Promise<string>,
) {
  const lods = manifest.lods
  if (!lods) return manifest
  const uploads = new Map<string, Promise<string>>()
  const publish = async (tier: VisualTier): Promise<VisualTier> => {
    if (tier.kind !== 'mesh') return tier
    const data = bytes?.[tier.artifact]
    if (data === undefined) throw new Error('Missing visual tier payload')
    let hash = uploads.get(tier.artifact)
    if (!hash) {
      hash = put(tier.artifact, data)
      uploads.set(tier.artifact, hash)
    }
    return { ...tier, artifact: await hash }
  }
  const [lod1, lod2] = await Promise.all([publish(lods.lod1), publish(lods.lod2)])
  return { ...manifest, lods: { ...lods, lod1, lod2 } }
}
