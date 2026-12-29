import { DoubleSide } from 'three'
import { float } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { lightThroughLeaves } from '../shared/leaf-material'

let foliage: MeshStandardNodeMaterial | undefined

/**
 * The one material every hedge shares. Its whole look is the vertex colour its generator bakes
 * (leaf tone, patches, the shade it keeps toward its base): no texture is sampled and no UV is
 * read, so a hedge costs a lit material no sampled texture. Both faces are drawn because a leaf
 * is one sheet of two triangles.
 */
export function hedgeMaterial(): MeshStandardNodeMaterial {
  if (!foliage) {
    foliage = new MeshStandardNodeMaterial({
      vertexColors: true,
      roughness: 0.7,
      metalness: 0,
      side: DoubleSide,
    })
    foliage.name = 'hedge-foliage'
    // Clipped leaves lie on a dark body that stops most of the light behind them.
    lightThroughLeaves(foliage, { thinness: float(0.45) })
  }
  return foliage
}
