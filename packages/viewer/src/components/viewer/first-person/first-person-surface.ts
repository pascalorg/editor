import * as THREE from 'three'
import {
  dFdx,
  dFdy,
  Fn,
  float,
  materialColor,
  normalGeometry,
  normalView,
  positionGeometry,
  positionView,
  texture,
  vec3,
} from 'three/tsl'
import { MeshPhysicalNodeMaterial } from 'three/webgpu'
import { resolveCdnUrl } from '../../../lib/asset-url'
import { requestViewerFrame } from '../../../lib/frame-demand'
import { loadWithOriginFallback } from '../../../lib/shared-texture-images'

type Surface = { set: string; tile: number; mean: number }

/**
 * What each part of the body is made of: the metres that a tile covers, and the linear mean of its
 * albedo, which is a detail over the colour of the part.
 */
const SURFACES: Partial<Record<string, Surface>> = {
  trousers: { set: 'suit_wool', tile: 0.07, mean: 0.5 },
  jacket: { set: 'suit_wool', tile: 0.07, mean: 0.5 },
  shirt: { set: 'shirt_poplin', tile: 0.032, mean: 0.75 },
  leather: { set: 'shoe_calf', tile: 0.06, mean: 0.5 },
}
type Look = { color: string; roughness: number } & THREE.MeshPhysicalMaterialParameters

const SKIN = {
  url: '/material/body/skin/skin_detail_512.webp',
  tile: 0.022,
  mean: 0.5,
  relief: 0.75,
  tone: 0.8,
} as const
const FLAT = 0.5

const byte = (value: number) => Math.round(THREE.MathUtils.clamp(value, 0, 1) * 255)

/** One texel, sampled like the map that takes its place: the shader stays the same when it lands. */
function plain(rgb: readonly number[], colorSpace: THREE.ColorSpace) {
  const color = new THREE.Color().setRGB(rgb[0]!, rgb[1]!, rgb[2]!)
  if (colorSpace === THREE.SRGBColorSpace) color.convertLinearToSRGB()
  const texel = new Uint8Array([...color.toArray().map(byte), 255])
  return tiled(new THREE.DataTexture(texel, 1, 1), colorSpace)
}

function tiled<T extends THREE.Texture>(map: T, colorSpace: THREE.ColorSpace, tile = 1) {
  map.colorSpace = colorSpace
  map.wrapS = map.wrapT = THREE.RepeatWrapping
  map.minFilter = THREE.LinearMipmapLinearFilter
  map.magFilter = THREE.LinearFilter
  map.generateMipmaps = true
  map.anisotropy = 8
  map.repeat.setScalar(1 / tile)
  map.needsUpdate = true
  return map
}

/** The materials that have maps, which are all freed together. */
export function createSurfaces() {
  const owned = new Set<THREE.Texture>()
  let open = true
  const own = <T extends THREE.Texture>(map: T) => {
    owned.add(map)
    return map
  }

  /** A body without its maps has the colours that it always had: a failure stays a warning. */
  function load(
    url: string,
    colorSpace: THREE.ColorSpace,
    tile: number,
    use: (map: THREE.Texture) => void,
  ) {
    if (typeof document === 'undefined') return
    const loader = new THREE.TextureLoader()
    const from = (target: string) => loader.loadAsync(target)
    const current = () => open
    loadWithOriginFallback(url, resolveCdnUrl(url) ?? url, undefined, from, current, () => {}).then(
      (shared) => {
        if (!open) return
        use(own(tiled(shared.clone(), colorSpace, tile)))
        requestViewerFrame('material-texture')
      },
      (error) => console.warn(`[viewer] Could not load ${url}`, error),
    )
  }

  /** Cloth and leather, on uvs in metres. */
  function dress({ set, tile, mean }: Surface, material: THREE.MeshPhysicalMaterial) {
    const { SRGBColorSpace, NoColorSpace } = THREE
    const { roughness } = material
    material.color.multiplyScalar(1 / mean)
    material.roughness = 1
    const maps = [
      ['map', 'basecolor', [mean, mean, mean], SRGBColorSpace],
      ['normalMap', 'normal', [FLAT, FLAT, 1], NoColorSpace],
      ['roughnessMap', 'roughness', [roughness, roughness, roughness], NoColorSpace],
    ] as const
    for (const [slot, file, value, colorSpace] of maps) {
      material[slot] = own(plain(value, colorSpace))
      load(`/material/body/${set}/${set}_${file}_512.webp`, colorSpace, tile, (map) => {
        material[slot] = map
      })
    }
    return material
  }

  /**
   * Skin has no uvs: its lines are laid from three sides on the hand at rest, and turned with it. Red
   * and green are the lean of the surface along the two axes of a side, and blue is its tone.
   */
  function skin(look: Look) {
    const material = new MeshPhysicalNodeMaterial(look)
    const detail = texture(own(plain([FLAT, FLAT, SKIN.mean], THREE.NoColorSpace)))
    const at = positionGeometry.div(SKIN.tile)
    const facing = normalGeometry.normalize().abs().pow(vec3(4)).toVar()
    const share = facing.div(facing.x.add(facing.y).add(facing.z))
    const [x, y, z] = [detail.sample(at.zy), detail.sample(at.xz), detail.sample(at.xy)]
    const tone = x.b.mul(share.x).add(y.b.mul(share.y)).add(z.b.mul(share.z)).div(SKIN.mean)
    material.colorNode = materialColor.mul(tone.sub(1).mul(SKIN.tone).add(1))
    material.roughnessNode = float(look.roughness).mul(tone.oneMinus().mul(0.9).add(1))
    material.normalNode = Fn(() => {
      const lean = (side: typeof x) => side.rg.mul(2).sub(1).toVar()
      const [a, b, c] = [lean(x), lean(y), lean(z)]
      const rest = vec3(0, a.y, a.x)
        .mul(share.x)
        .add(vec3(b.x, 0, b.y).mul(share.y))
        .add(vec3(c.x, c.y, 0).mul(share.z))
        .mul(SKIN.relief)
        .toVar()
      // The same two steps over the screen, on the hand at rest and on the posed one, say how the
      // surface was turned in between.
      const [restX, restY, up] = [dFdx(positionGeometry), dFdy(positionGeometry), normalGeometry]
      const [acrossX, acrossY] = [restY.cross(up).toVar(), up.cross(restX).toVar()]
      const area = restX.dot(acrossX).toVar()
      const scale = area.sign().div(area.abs().max(1e-14))
      const turned = dFdx(positionView)
        .mul(rest.dot(acrossX))
        .add(dFdy(positionView).mul(rest.dot(acrossY)))
        .mul(scale)
        .toVar()
      // Where a fold squeezes the skin, its lines get closer but no deeper.
      const depth = rest.length().div(turned.length().max(1e-5)).min(1)
      return normalView.add(turned.mul(depth)).normalize()
    })()
    load(SKIN.url, THREE.NoColorSpace, 1, (map) => {
      detail.value = map
    })
    return material
  }

  function make(part: string, look: Look) {
    const surface = SURFACES[part]
    const flat = () => new THREE.MeshPhysicalMaterial(look)
    const material = part === 'skin' ? skin(look) : surface ? dress(surface, flat()) : flat()
    material.vertexColors = true
    return material
  }

  function dispose() {
    open = false
    for (const map of owned) map.dispose()
  }
  return { make, dispose }
}
