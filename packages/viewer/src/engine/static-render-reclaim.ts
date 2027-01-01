import type { BufferGeometry } from 'three'
import { type CrossStoreyMesh, disposeCrossStoreyMeshes } from './static-render-cross-storey'
import { type DynamicInstancedPool, disposeDynamicPools } from './static-render-pools'

type Shared = {
  sharedPools: DynamicInstancedPool[]
  poolProxyGeometries: BufferGeometry[]
  crossStorey: CrossStoreyMesh[]
  excludedFromPools: ReadonlySet<string>
  levels?: ReadonlyMap<
    string,
    {
      instancedMeshes?: readonly { geometry: BufferGeometry }[]
      proxyGeometries?: readonly BufferGeometry[]
    }
  >
}

/**
 * Frees the shared meshes that no storey draws from any more. A storey baked again on its own
 * leaves them for good and brings its own buffers, so without this a tower ends up holding its
 * storeys twice.
 */
export function releaseAbandoned(snap: Shared): void {
  const gone = (levelId: string | null) => levelId !== null && snap.excludedFromPools.has(levelId)

  const pools = snap.sharedPools.filter(({ instances }) => instances.every((i) => gone(i.levelId)))
  if (pools.length > 0) {
    snap.sharedPools = snap.sharedPools.filter((pool) => !pools.includes(pool))
    // Disposing one range of a geometry frees the buffers that its other ranges draw from.
    const drawn = new Set<BufferGeometry['attributes']>(
      snap.sharedPools.map(({ mesh }) => mesh.geometry.attributes),
    )
    if (snap.levels) {
      for (const slice of snap.levels.values()) {
        for (const inst of slice.instancedMeshes ?? []) drawn.add(inst.geometry.attributes)
        for (const proxy of slice.proxyGeometries ?? []) drawn.add(proxy.attributes)
      }
    }
    const idle = snap.poolProxyGeometries.filter(({ attributes }) => !drawn.has(attributes))
    snap.poolProxyGeometries = snap.poolProxyGeometries.filter((proxy) => !idle.includes(proxy))
    disposeDynamicPools(pools, idle)
  }

  // Copies are renewed in rounds of their own, which drop what they no longer need.
  const merged = snap.crossStorey.filter(
    ({ dynamic, segments }) => !dynamic && segments.every(({ levelId }) => gone(levelId)),
  )
  if (merged.length === 0) return
  snap.crossStorey = snap.crossStorey.filter((mesh) => !merged.includes(mesh))
  disposeCrossStoreyMeshes(merged)
}
