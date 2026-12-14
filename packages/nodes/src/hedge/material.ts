import {
  DataTexture,
  DoubleSide,
  LinearFilter,
  LinearMipmapLinearFilter,
  MirroredRepeatWrapping,
  SRGBColorSpace,
} from 'three'
import { texture } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'
import { treeAtlas } from '../tree/sprig-atlas'
import { hedgeLeafMaps } from './leaf-atlas'

const DEFAULT_ROUGHNESS = 0.88

let foliage: MeshStandardNodeMaterial | undefined
const finishes = new Map<number, MeshStandardNodeMaterial>()
const cards = new Map<number, MeshStandardNodeMaterial>()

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

/**
 * The material of a plant's leaf cards: the leaf atlas's sprig, cut out round its leaves, its
 * colour times the vertex colour (the shade toward the base, one plant's tone to the next), lit
 * through a normal map raised from the picture. One a finish, shared by every hedge of it. Until
 * the atlas is decoded its cards are wholly cut out; they fill in together when it is.
 */
export function hedgeCardMaterial(roughness: number): MeshStandardNodeMaterial {
  const known = cards.get(roughness)
  if (known) return known
  const card = new MeshStandardNodeMaterial({
    vertexColors: true,
    roughness,
    metalness: 0,
    side: DoubleSide,
    alphaTest: 0.4,
  })
  const apply = ({ map, normalMap }: ReturnType<typeof hedgeLeafMaps>) => {
    card.map = map
    card.normalMap = normalMap
    card.needsUpdate = true
  }
  apply(hedgeLeafMaps(apply))
  card.name = `hedge-cards-${roughness}`
  cards.set(roughness, card)
  return card
}

let plainCards: MeshStandardNodeMaterial | undefined

/**
 * Cards with textures off: the plain clay a hedge's body takes then, still cut out round the
 * sprig's leaves, so a card does not show as a square.
 */
export function hedgePlainCardMaterial(color: string): MeshStandardNodeMaterial {
  if (plainCards) return plainCards
  const cutout = texture(hedgeLeafMaps((maps) => (cutout.value = maps.map)).map)
  plainCards = new MeshStandardNodeMaterial({
    color,
    roughness: 0.95,
    metalness: 0,
    side: DoubleSide,
    alphaTest: 0.4,
  })
  plainCards.opacityNode = cutout.a
  plainCards.name = 'hedge-cards-plain'
  return plainCards
}

let bark: MeshStandardNodeMaterial | undefined

/**
 * The bark a hedge's trunks wear: the trees' own picture of it, lifted out of their atlas into a
 * texture of its own that repeats mirrored, so a trunk's `uv` can run on round it and up it
 * without a seam. Its colour times the vertex colour (darker at the foot). One for every hedge.
 */
export function hedgeBarkMaterial(): MeshStandardNodeMaterial {
  if (bark) return bark
  const atlas = treeAtlas()
  const { data, width } = atlas.image as { data: Uint8Array; width: number }
  // The bark is the atlas's tile in the third column of its fourth row.
  const tile = width / 4
  const bytes = new Uint8Array(tile * tile * 4)
  for (let y = 0; y < tile; y++) {
    const from = ((3 * tile + y) * width + 2 * tile) * 4
    bytes.set(data.subarray(from, from + tile * 4), y * tile * 4)
  }
  const map = new DataTexture(bytes, tile, tile)
  map.name = 'Hedge bark'
  map.colorSpace = SRGBColorSpace
  map.wrapS = MirroredRepeatWrapping
  map.wrapT = MirroredRepeatWrapping
  map.generateMipmaps = true
  map.minFilter = LinearMipmapLinearFilter
  map.magFilter = LinearFilter
  map.needsUpdate = true
  bark = new MeshStandardNodeMaterial({ vertexColors: true, map, roughness: 0.92, metalness: 0 })
  bark.name = 'hedge-bark'
  return bark
}
