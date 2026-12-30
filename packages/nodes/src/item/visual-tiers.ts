import { artifactUrl, type ItemNode } from '@pascal-app/core'
import type { AssetStandIns, AssetTierMesh, AssetTiers } from '@pascal-app/core/registry'
import {
  bootstrapLevel,
  isChunkyMesh,
  lodStandIns,
  type VisualLevel,
  visualArtifact,
} from '@pascal-app/viewer/geometry'
import { Box3, Euler, Matrix4, Quaternion, Sphere, Vector3 } from 'three'

/** The box of an item's model, by its measured bounds, in the item's own frame. */
export function itemVisualBounds(node: ItemNode): Box3 {
  const bounds = node.source?.manifest.bounds ?? node.asset.visualLods?.bounds
  if (!bounds) throw new Error('Missing item visual bounds')
  const transform = new Matrix4()
    .compose(
      new Vector3(...(node.asset.offset ?? [0, 0, 0])),
      new Quaternion().setFromEuler(new Euler(...(node.asset.rotation ?? [0, 0, 0]))),
      new Vector3(...(node.asset.scale ?? [1, 1, 1])),
    )
    .premultiply(new Matrix4().makeScale(...node.scale))
  return new Box3(new Vector3(...bounds.min), new Vector3(...bounds.max)).applyMatrix4(transform)
}

type ItemVisualUrls = readonly [base: string, mid: string | null, far: string | null]

/** The mesh to load at each level, or nothing for an item that is always drawn whole. */
export function itemVisualUrls({ source, asset }: ItemNode): ItemVisualUrls | undefined {
  if (asset.interactive) return
  if (source) {
    const { manifest, artifact } = source
    const { lods, animations, lights, cutout, collider } = manifest
    // Walk collides with the mesh on screen, so a base that carries a collider stays on screen.
    // The generator makes no sidecars for one either.
    if (!lods || animations.length || lights.length || cutout || collider) return
    const url = (level: VisualLevel) => {
      const hash = visualArtifact(lods, artifact, level)
      return hash && artifactUrl(hash)
    }
    return [artifactUrl(artifact), url(1), url(2)]
  }
  const tiers = asset.visualLods
  if (!tiers || tiers.base.url !== asset.src) return
  const url = (tier: typeof tiers.mid, limit: number) => {
    if (!tier || !(tier.triangles > 0 && tier.triangles < limit) || tier.hash === tiers.base.hash)
      return
    const src = tier.url ?? (tier.hash && artifactUrl(tier.hash))
    if (src && src !== asset.src && src !== artifactUrl(tiers.base.hash)) return src
  }
  const mid = url(tiers.mid, tiers.base.triangles)
  const far = url(tiers.far, mid ? tiers.mid!.triangles : tiers.base.triangles)
  if (mid || far || tiers.cullFar)
    return [asset.src, mid ?? asset.src, tiers.cullFar ? null : (far ?? mid ?? asset.src)]
}

/** What may stand in for an item, lit or animated ones included: they have no levels otherwise. */
export function itemStandIns({ source, asset }: ItemNode): AssetStandIns {
  if (source?.manifest.lods) return lodStandIns(source.manifest.lods)
  const { base, mid, far } = asset.visualLods ?? {}
  const chunky = base && far && isChunkyMesh(base.triangles, far.triangles)
  return { direct: false, mid: !!mid, far: !far || far.proxy ? null : chunky ? 'chunky' : 'clear' }
}

/**
 * The mesh of an item at a level, or the one it shows first while nothing of it is on screen and it
 * stands `firstPixels` tall. Null where it draws nothing.
 */
export function itemTierMesh(
  node: ItemNode,
  level: VisualLevel,
  firstPixels?: number,
): AssetTierMesh<ItemNode> | null {
  if (firstPixels !== undefined)
    return itemTierMesh(node, bootstrapLevel(level, firstPixels, itemStandIns(node)))
  const lods = node.source?.manifest.lods
  const key = lods
    ? visualArtifact(lods, node.source!.artifact, level)
    : (itemVisualUrls(node)?.[level] ?? null)
  if (!key) return null
  const file = lods ? artifactUrl(key) : key
  return {
    key,
    file,
    load: (placed) => ({ ...placed, asset: { ...placed.asset, src: file } }),
  }
}

export function itemTiers(node: ItemNode): AssetTiers<ItemNode> | null {
  if (!itemVisualUrls(node)) return null
  return {
    bounds: () => {
      const { min, max } = itemVisualBounds(node)
      return { min: min.toArray(), max: max.toArray() }
    },
    lods: node.source?.manifest.lods,
    standIns: () => itemStandIns(node),
    mesh: (level) => itemTierMesh(node, level),
  }
}

const extents = new WeakMap<ItemNode, Sphere>()

/** An item's own sphere in its parent's frame, from its measured bounds or its stated size. */
function itemExtent(node: ItemNode): Sphere {
  const known = extents.get(node)
  if (known) return known
  const bounds = node.source?.manifest.bounds ?? node.asset.visualLods?.bounds
  const [width, height, depth] = node.asset.dimensions ?? [1, 1, 1]
  const min = new Vector3(...(bounds?.min ?? [-width / 2, 0, -depth / 2]))
  const max = new Vector3(...(bounds?.max ?? [width / 2, height, depth / 2]))
  const scale = new Vector3(...node.scale).multiply(new Vector3(...(node.asset.scale ?? [1, 1, 1])))
  const radius = max.clone().sub(min).multiply(scale).length() / 2
  const center = min.add(max).multiplyScalar(0.5).multiply(scale)
  center.add(new Vector3(...(node.asset.offset ?? [0, 0, 0])))
  center.applyEuler(new Euler(...node.rotation)).add(new Vector3(...node.position))
  const sphere = new Sphere(center, radius)
  extents.set(node, sphere)
  return sphere
}

/** Where an item is, near enough to rank its load: `parent` is the frame it stands in. */
export function itemLoadSphere(node: ItemNode, parent?: Matrix4): Sphere {
  const sphere = itemExtent(node).clone()
  return parent ? sphere.applyMatrix4(parent) : sphere
}
