import { DoubleSide } from 'three'
import { MeshStandardNodeMaterial } from 'three/webgpu'

const DEFAULT_ROUGHNESS = 0.88

let foliage: MeshStandardNodeMaterial | undefined
const finishes = new Map<number, MeshStandardNodeMaterial>()

/**
 * The material hedges share. Its whole look is the vertex colour its generator bakes (leaf tone,
 * patches, the shade it keeps toward its base): no texture is sampled and no UV is read, so a
 * hedge costs a lit material no sampled texture. Both faces are drawn because a leaf is one sheet
 * of two triangles. A plant whose leaves are glossier or more matte than plain foliage's, such as
 * a laurel's, has one of its own for that roughness: one a finish, shared by every hedge of it.
 */
export function hedgeMaterial(roughness = DEFAULT_ROUGHNESS): MeshStandardNodeMaterial {
  if (roughness === DEFAULT_ROUGHNESS) {
    if (!foliage) {
      foliage = new MeshStandardNodeMaterial({
        vertexColors: true,
        roughness: DEFAULT_ROUGHNESS,
        metalness: 0,
        side: DoubleSide,
      })
      foliage.name = 'hedge-foliage'
    }
    return foliage
  }
  let finish = finishes.get(roughness)
  if (!finish) {
    finish = new MeshStandardNodeMaterial({
      vertexColors: true,
      roughness,
      metalness: 0,
      side: DoubleSide,
    })
    finish.name = `hedge-foliage-${roughness}`
    finishes.set(roughness, finish)
  }
  return finish
}
