import {
  pendingSceneWork,
  requestShadowUpdate,
  requestViewerFrame,
  resolveCdnUrl,
} from '@pascal-app/viewer'
import {
  DoubleSide,
  NoColorSpace,
  RepeatWrapping,
  SRGBColorSpace,
  type Texture,
  TextureLoader,
  Vector2,
} from 'three'
import {
  attribute,
  Fn,
  normalLocal,
  positionLocal,
  positionPrevious,
  positionView,
  sin,
  texture,
  time,
  transformNormalToView,
  uv,
  vec3,
} from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'

type MapSet = 'plants' | 'mulch' | 'soil'
type TextureState = 'pending' | 'ready' | 'failed'
const MAPS = ['basecolor', 'normal', 'orm'] as const
const RELIEF = { plants: 1.9, mulch: 1.3, soil: 1.3 } as const

const library = new Map<MapSet, { material: MeshStandardNodeMaterial; state: TextureState }>()
const waiting = new Set<() => void>()
// A capture or bake taken before the atlas lands would show a bare bed.
const pending = pendingSceneWork('planting-textures')

/** Runs once if the atlas cannot be had, so a bed falls back instead of staying bare. */
export function onPlantAtlasFailure(fallback: () => void) {
  const { state } = textured('plants')
  if (state === 'pending') waiting.add(fallback)
  else if (state === 'failed') fallback()
}

function settle(set: MapSet, state: TextureState) {
  const entry = library.get(set)
  if (!entry) return
  if (entry.state !== 'pending') return
  entry.state = state
  pending.set([...library.values()].some((other) => other.state === 'pending'))
  if (set !== 'plants') {
    if (state === 'failed') {
      const { material } = entry
      material.map = material.normalMap = material.roughnessMap = material.aoMap = null
      material.color.set(set === 'soil' ? '#594333' : '#49392b')
      material.needsUpdate = true
    }
  } else {
    entry.material.visible = state === 'ready'
    if (state === 'failed') for (const fallback of waiting) fallback()
    waiting.clear()
  }
  requestShadowUpdate()
  requestViewerFrame('planting-textures')
}

/** Left without a Pascal texture ref: bakes resolve those to KTX2 only, so these embed. */
function loadMaps(set: MapSet, material: MeshStandardNodeMaterial): Texture[] {
  const loader = new TextureLoader()
  let left = MAPS.length
  pending.set(true)
  return MAPS.map((map) => {
    const loaded = loader.load(
      resolveCdnUrl(`/material/planting/${set}_${map}.webp`) as string,
      () => {
        if (--left === 0) settle(set, 'ready')
      },
      undefined,
      () => settle(set, 'failed'),
    )
    loaded.colorSpace = map === 'basecolor' ? SRGBColorSpace : NoColorSpace
    loaded.anisotropy = 8
    if (set !== 'plants') loaded.wrapS = loaded.wrapT = RepeatWrapping
    loaded.name = `${material.name}-${map}`
    return loaded
  })
}

/**
 * Leaves keep the normal of their crown whichever face is seen. Three turns a back face's normal
 * around, which blackens half the cards of a plant; a lit leaf also glows through its back.
 */
function foliageNormal(relief: Texture) {
  return Fn(() => {
    const base = transformNormalToView(normalLocal).normalize()
    const [px, py] = [positionView.dFdx(), positionView.dFdy()]
    const [ux, uy] = [uv().dFdx(), uv().dFdy()]
    const turn = ux.x.mul(uy.y).sub(ux.y.mul(uy.x)).sign()
    const tangent = px.mul(uy.y).sub(py.mul(ux.y)).mul(turn)
    const bitangent = py.mul(ux.x).sub(px.mul(uy.x)).mul(turn)
    const bump = texture(relief).xy.mul(2).sub(1).mul(RELIEF.plants)
    const size = tangent.length().max(bitangent.length()).max(1e-12)
    return base.add(tangent.div(size).mul(bump.x)).add(bitangent.div(size).mul(bump.y)).normalize()
  })()
}

/** A slow gust across the garden with a quicker flutter; roots do not move. */
const windPosition = Fn((builder) => {
  const gust = sin(positionLocal.x.mul(0.55).add(positionLocal.z.mul(0.38)).add(time.mul(1.15)))
    .mul(0.6)
    .add(sin(positionLocal.x.mul(2.3).sub(positionLocal.z.mul(1.9)).add(time.mul(2.7))).mul(0.4))
  const flutter = sin(positionLocal.y.mul(9).add(positionLocal.x.mul(13)).add(time.mul(4.1)))
  const sway = attribute<'float'>('plantSway', 'float')
  const position = positionLocal
    .add(
      vec3(
        gust.mul(0.9).add(flutter.mul(0.18)),
        gust.abs().mul(-0.12),
        gust.mul(0.5).sub(flutter.mul(0.14)),
      ).mul(sway),
    )
    .toVar()
  // Temporal anti-aliasing reprojects from `positionPrevious`, which three does not derive from
  // `positionNode`; see the lawn's blades. The type for `needsPreviousData` is missing upstream.
  if ((builder as typeof builder & { needsPreviousData(): boolean }).needsPreviousData())
    positionPrevious.assign(position)
  return position
})

function textured(set: MapSet) {
  const made = library.get(set)
  if (made) return made
  const plants = set === 'plants'
  const material = new MeshStandardNodeMaterial({
    vertexColors: true,
    roughness: 1,
    metalness: 0,
    ...(plants ? { side: DoubleSide, alphaTest: 0.32 } : {}),
  })
  material.name = `planting-${set}`
  const entry = { material, state: 'pending' as TextureState }
  library.set(set, entry)
  // Without its cutout a sprig is a solid rectangle: draw nothing until the maps are in.
  material.visible = !plants
  // Headless builds (MCP, tests) have no image decoding and want geometry only.
  if (typeof document === 'undefined' || typeof document.createElementNS !== 'function')
    return entry
  const [map, normalMap, orm] = loadMaps(set, material) as [Texture, Texture, Texture]
  material.map = map
  material.normalMap = normalMap
  material.normalScale = new Vector2(RELIEF[set], RELIEF[set])
  material.roughnessMap = orm
  material.aoMap = orm
  if (plants) {
    // The crown's own depth is already in the vertex colours.
    material.aoMapIntensity = 0.55
    material.normalNode = foliageNormal(normalMap)
    material.positionNode = windPosition()
  }
  return entry
}

export const plantMaterial = () => textured('plants').material
export const bedGroundMaterial = (ground: 'mulch' | 'soil') => textured(ground).material

const edgings = new Map<'steel' | 'stone', MeshStandardNodeMaterial>()
export function edgingMaterial(edging: 'steel' | 'stone') {
  let material = edgings.get(edging)
  if (!material) {
    const steel = edging === 'steel'
    material = new MeshStandardNodeMaterial({
      vertexColors: true,
      side: DoubleSide,
      roughness: steel ? 0.5 : 0.9,
      metalness: steel ? 0.55 : 0,
    })
    material.name = `planting-edging-${edging}`
    edgings.set(edging, material)
  }
  return material
}
