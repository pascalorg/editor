import {
  type BatchedMesh,
  Box3,
  type BufferAttribute,
  type BufferGeometry,
  Color,
  DataTexture,
  DoubleSide,
  HalfFloatType,
  type InstancedMesh,
  type Material,
  Matrix4,
  type Mesh,
  type MeshPhysicalMaterial,
  NoBlending,
  NormalBlending,
  type Object3D,
  OrthographicCamera,
  RenderTarget,
  RGBAFormat,
  Scene,
  SRGBColorSpace,
  type Texture,
  Vector2,
  Vector3,
} from 'three'
import {
  Fn,
  ivec2,
  mix,
  positionWorld,
  screenCoordinate,
  select,
  smoothstep,
  texture,
  textureLoad,
  textureSize,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import {
  type Node,
  NodeMaterial,
  QuadMesh,
  type Renderer,
  RendererUtils,
  type TextureNode,
} from 'three/webgpu'
import { drawsWhole } from '../deferred-programs'
import { requestViewerFrame } from '../frame-demand'
import { SCENE_LAYER } from '../layers'
import { materialCastsShadow } from '../material-shadow'
import { getMaterialTextureVersion } from '../materials'
import { shadowChangeVersions } from '../shadow-cache'

/**
 * The colour the sun takes from the stained glass it crosses, as a map seen from the sun: the share
 * of each channel that passes in rgb, and in alpha how deep along the light the glass stands, for
 * the air on its sunny side keeps the sun's own colour. White wherever there is none.
 *
 * It is fitted to the glass and not to a shadow cascade: the near ones follow the eye, and each step
 * of a walk would draw it again. So it is drawn when the glass or the sun moves, and never else.
 */

type Scalar = Node<'float'>
type RGB = Node<'vec3'>

/** Texels across. 128 metres of cathedral leave 12 cm to each: a medallion of a rose keeps its colour. */
const MAP_SIZE = 1024
/** HSV saturation of a plain tint from which glass is stained. The sky blue of the library's clear glass is 0.43. */
const STAINED = 0.5
/** Metres across. Smaller glass, a bottle or a tail lamp, makes no shaft. */
const LEAST_PANE = 0.3
/**
 * Metres and texels a pane's colour goes past its edge. The shadow map is too coarse for a frame or a
 * glazing bar and lights the air behind it, which would be white in the middle of a red shaft.
 */
const SPREAD = 0.15
const SPREAD_TEXELS = 16
/** Cosine of the 0.05 degrees the sun moves between two maps. */
const SAME_SUN = 1 - 4e-7
/** Frames between two searches while the scene changes, and while nothing says that it does. */
const SEARCH_CHANGED = 10
const SEARCH_IDLE = 60

type Glass = Material & {
  color?: Color
  map?: Texture | null
  emissive?: Color
  emissiveMap?: Texture | null
  isMeshBasicMaterial?: boolean
  isMeshBasicNodeMaterial?: boolean
} & Partial<Pick<MeshPhysicalMaterial, 'transmission' | 'attenuationColor' | 'attenuationDistance'>>

export type StainedPane = { mesh: Mesh; materials: (Glass | null)[] }

/** The map as the march reads it. `ready` is 0 while the scene has no stained glass. */
export type StainedGlassMap = { map: TextureNode; matrix: Node<'mat4'>; ready: Scalar }

const _tint = new Color()
const _hsl = { h: 0, s: 0, l: 0 }

/** The colour of the glass itself, without its maps. */
function plainTint(glass: Glass, out: Color): Color {
  out.set(0xffffff)
  if (glass.color) out.copy(glass.color)
  if (glass.attenuationColor && Number.isFinite(glass.attenuationDistance))
    out.multiply(glass.attenuationColor)
  return out
}

const glows = ({ emissive, emissiveMap }: Glass) =>
  Boolean(emissiveMap && emissive && emissive.r + emissive.g + emissive.b > 0)

/**
 * Whether light crosses a surface and may come out of it coloured. A map can only be read where it
 * is drawn: a neutral one gives white there. An opaque one is no proof of glass: louvers of oak fill
 * the glass slot of a window, and the `isGlass` that slot leaves on their material is on every door
 * frame of the same oak.
 */
export function isStainedGlass(material: Material, slotId?: unknown): boolean {
  const glass = material as Glass
  if (!glass.visible || glass.blending !== NormalBlending || glass.userData.isWaterReflector)
    return false
  // Guides, zones and shadows painted on the ground are unlit.
  if (glass.isMeshBasicMaterial || glass.isMeshBasicNodeMaterial) return false
  const clear = !materialCastsShadow(glass)
  if (!clear && slotId !== 'glass') return false
  if ((clear && glass.map) || glows(glass)) return true
  const { s, l } = plainTint(glass, _tint).getHSL(_hsl, SRGBColorSpace)
  const value = l + s * Math.min(l, 1 - l)
  return value > 0 && 2 * (1 - l / value) >= STAINED
}

const _box = new Box3()
const _size = new Vector3()

/** The bounds of what a mesh draws, all its instances included. */
function paneBounds(mesh: Mesh, out: Box3): Box3 {
  const many = mesh as Mesh & Partial<InstancedMesh & BatchedMesh>
  if (many.isInstancedMesh || many.isBatchedMesh) {
    many.computeBoundingBox!()
    out.copy(many.boundingBox!)
  } else {
    const geometry = mesh.geometry as BufferGeometry
    if (!geometry.boundingBox) geometry.computeBoundingBox()
    out.copy(geometry.boundingBox!)
  }
  return out.applyMatrix4(mesh.matrixWorld)
}

/** The stained glass the scene draws. Reads `children`: `traverse` would unfold compiled nodes. */
export function findStainedGlass(root: Object3D, found: StainedPane[] = []): StainedPane[] {
  if (!root.visible) return found
  const mesh = root as Mesh
  if (mesh.isMesh && mesh.material && mesh.geometry && mesh.layers.isEnabled(SCENE_LAYER)) {
    const own = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as Glass[]
    // What casts a shadow lets no light through, whatever it is called.
    const materials = own.map((material) =>
      material &&
      !(mesh.castShadow && materialCastsShadow(material)) &&
      isStainedGlass(material, mesh.userData.slotId)
        ? material
        : null,
    )
    if (materials.some(Boolean)) {
      const across = paneBounds(mesh, _box).getSize(_size).length()
      if (across >= LEAST_PANE) found.push({ mesh, materials })
    }
  }
  for (const child of root.children) findStainedGlass(child, found)
  return found
}

/** All that the map shows of the glass: while it stays the same, so does the map. */
function describe(panes: readonly StainedPane[]): string {
  const image = (map?: Texture | null) =>
    map ? `${map.id}:${map.version}:${map.matrix.elements}` : ''
  return panes
    .map(({ mesh, materials }) => {
      const many = mesh as Mesh & Partial<InstancedMesh>
      const batch = mesh as unknown as { _matricesTexture?: Texture; _indirectTexture?: Texture }
      const glass = materials.map((own) =>
        own
          ? [
              own.id,
              plainTint(own, _tint).getHex(),
              own.emissive?.getHex(),
              image(own.map),
              image(own.emissiveMap),
            ].join()
          : '',
      )
      return [
        mesh.id,
        mesh.geometry.id,
        (mesh.geometry.getAttribute('position') as BufferAttribute | undefined)?.version,
        mesh.matrixWorld.elements,
        many.count,
        many.instanceMatrix?.version,
        batch._matricesTexture?.version,
        ...glass,
      ].join()
    })
    .join('|')
}

/**
 * What a piece of glass of this linear colour lets through. Its hue, deeper than the lit surface
 * shows it, at the full strength of its brightest channel: how light the glass is painted says how
 * it reflects. Neutral glass gives white, and the lead between the pieces lets nothing by. A texel
 * holds several pieces and their mean is pale: the threshold is low, or most of a rose would be white.
 * Blue is held back more than green: ruby that lets as much of both by turns pink on pale stone, and
 * old glass in the sun is amber. Cobalt has blue for its brightest channel and keeps it whole.
 */
export function transmittedTint(colour: RGB): RGB {
  return Fn(() => {
    const c = vec3(colour).toVar()
    const peak = c.r.max(c.g).max(c.b).toVar()
    const hue = c.div(peak.max(1e-4)).toVar()
    const stain = smoothstep(0.12, 0.4, hue.r.min(hue.g).min(hue.b).oneMinus())
    return mix(vec3(1), hue.pow(vec3(1.8, 1.8, 2.8)), stain).mul(smoothstep(0.012, 0.05, peak))
  })() as unknown as RGB
}

/** Draws a pane into the map. */
function cookieMaterial(glass: Glass, matrix: Node<'mat4'>): NodeMaterial {
  const { r, g, b } = plainTint(glass, _tint)
  const plain = vec3(r, g, b)
  let colour = (glass.map ? plain.mul(texture(glass.map).rgb) : plain) as RGB
  if (glows(glass)) {
    // A backlit panel says its colours in its glow. Where that is black it says nothing.
    const { r, g, b } = glass.emissive!
    const glow = texture(glass.emissiveMap!)
      .rgb.mul(vec3(r, g, b))
      .toVar()
    colour = select(glow.r.max(glow.g).max(glow.b).greaterThan(0.02), glow, colour) as RGB
  }
  const material = new NodeMaterial()
  material.name = 'Daylight_StainedGlass'
  material.fragmentNode = vec4(transmittedTint(colour), matrix.mul(vec4(positionWorld, 1)).z)
  material.side = DoubleSide
  material.blending = NoBlending
  material.fog = false
  return material
}

/** Gives a texel without glass that of the nearest pane within `reach`, in texels. */
export function spreadStainedGlass(drawn: TextureNode, reach: Node<'vec2'>): Node<'vec4'> {
  return Fn(() => {
    const here = screenCoordinate.xy.floor().toVar()
    const last = vec2(textureSize(drawn) as unknown as Node<'uvec2'>).sub(1)
    const at = (x: number, y: number) =>
      Object.assign(
        textureLoad(drawn, ivec2(here.add(reach.mul(vec2(x, y)).round()).clamp(vec2(0), last))),
        { updateMatrix: false },
      )
    const out = vec4(1).toVar()
    // From the farthest to the nearest, so that the nearest stays. Alpha is 1 where nothing is drawn.
    for (const ring of [1, 0.75, 0.5, 0.25])
      for (let i = 0; i < 8; i++) {
        const near = at(ring * Math.cos((i * Math.PI) / 4), ring * Math.sin((i * Math.PI) / 4))
        out.assign(select(near.a.lessThan(1), near, out))
      }
    const own = at(0, 0)
    return select(own.a.lessThan(1), own, out)
  })() as unknown as Node<'vec4'>
}

const _basis = new Matrix4()
const [_x, _y, _corner] = [new Vector3(), new Vector3(), new Vector3()]

/**
 * Looks at the panes from the sun. `matrix` takes a place in the world to its texel, from the top
 * left as they are stored, both from 0 to 1, and to its depth along the light, 0 at the first glass.
 */
export function fitStainedGlass(
  panes: readonly StainedPane[],
  toSun: Vector3,
  camera: OrthographicCamera,
  matrix: Matrix4,
) {
  _x.set(0, 1, 0).cross(toSun)
  if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0)
  _x.normalize()
  _y.crossVectors(toSun, _x)
  const seen = new Box3()
  for (const { mesh } of panes) {
    const { min, max } = paneBounds(mesh, _box)
    for (let i = 0; i < 8; i++) {
      _corner.set(i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z)
      seen.expandByPoint(_corner.set(_corner.dot(_x), _corner.dot(_y), _corner.dot(toSun)))
    }
  }
  seen.expandByVector(seen.getSize(_size).multiplyScalar(0.01).addScalar(0.05))
  const { min, max } = seen
  seen.getSize(_size)
  camera.right = _size.x / 2
  camera.left = -camera.right
  camera.top = _size.y / 2
  camera.bottom = -camera.top
  camera.near = 0
  camera.far = _size.z
  camera.position
    .set(0, 0, 0)
    .addScaledVector(_x, (min.x + max.x) / 2)
    .addScaledVector(_y, (min.y + max.y) / 2)
    .addScaledVector(toSun, max.z)
  camera.quaternion.setFromRotationMatrix(_basis.makeBasis(_x, _y, toSun))
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld(true)
  const row = (axis: Vector3, scale: number, from: number) =>
    [axis.x * scale, axis.y * scale, axis.z * scale, from] as const
  matrix.set(
    ...row(_x, 1 / _size.x, -min.x / _size.x),
    ...row(_y, -1 / _size.y, max.y / _size.y),
    ...row(toSun, -1 / _size.z, max.z / _size.z),
    0,
    0,
    0,
    1,
  )
}

/**
 * The share of the sunlight, by channel, that reaches a place given in the space of the map, and in
 * alpha whether glass has stained it, 0 to 1. White and 0 outside the map, before the glass, behind
 * neutral glass and where there is none.
 */
export function stainedLight({ map }: StainedGlassMap, at: RGB): Node<'vec4'> {
  const size = vec2(textureSize(map) as unknown as Node<'uvec2'>)
  const texel = ivec2(at.xy.clamp(0, 0.9999).mul(size))
  const glass = Object.assign(textureLoad(map, texel), { updateMatrix: false }).toVar()
  const off = at.xy.sub(0.5).abs()
  const behind = off.x.max(off.y).lessThan(0.5).and(at.z.greaterThan(glass.a))
  const stained = smoothstep(0, 0.3, glass.r.min(glass.g).min(glass.b).oneMinus())
  return select(behind, vec4(glass.rgb, stained), vec4(1, 1, 1, 0)) as unknown as Node<'vec4'>
}

/** The scene's stained glass and its map, kept up to date by `follow`. */
export function stainedGlass(scene: Object3D) {
  const white = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
  white.needsUpdate = true
  const map = texture(white)
  const matrix = uniform(new Matrix4())
  const ready = uniform(0)
  const camera = new OrthographicCamera()
  // Holds the meshes of the scene for one draw, without taking them from their parents.
  const stage = new Scene()
  stage.matrixWorldAutoUpdate = false
  const materials = new Map<Glass, NodeMaterial>()
  const hidden = new NodeMaterial()
  hidden.visible = false
  const drawnSun = new Vector3()
  let panes: StainedPane[] = []
  const spread = new NodeMaterial()
  spread.name = 'Daylight_StainedGlassSpread'
  spread.depthTest = false
  spread.depthWrite = false
  spread.blending = NoBlending
  const raw = texture(white)
  const reach = uniform(new Vector2())
  spread.fragmentNode = spreadStainedGlass(raw, reach as unknown as Node<'vec2'>)
  const quad = new QuadMesh(spread)
  let sharp: RenderTarget | null = null
  let target: RenderTarget | null = null
  let drawn = ''
  let searched = ''
  let age = Number.POSITIVE_INFINITY
  let state: RendererUtils.RendererState | undefined

  const forget = () => {
    for (const material of materials.values()) material.dispose()
    materials.clear()
  }

  const draw = (renderer: Renderer, toSun: Vector3) => {
    const options = { type: HalfFloatType, format: RGBAFormat } as const
    sharp ??= new RenderTarget(MAP_SIZE, MAP_SIZE, options)
    target ??= new RenderTarget(MAP_SIZE, MAP_SIZE, { ...options, depthBuffer: false })
    sharp.texture.name = 'Daylight_StainedGlass'
    target.texture.name = 'Daylight_StainedGlassSpread'
    raw.value = sharp.texture
    fitStainedGlass(panes, toSun, camera, matrix.value)
    reach.value
      .set(1 / (camera.right - camera.left), 1 / (camera.top - camera.bottom))
      .multiplyScalar(SPREAD * MAP_SIZE)
      .clampScalar(1, SPREAD_TEXELS)
    const stand = (own: Glass | null) => {
      if (!own) return hidden
      let material = materials.get(own)
      if (!material) {
        material = cookieMaterial(own, matrix as unknown as Node<'mat4'>)
        materials.set(own, material)
      }
      return material
    }
    const kept = panes.map(({ mesh }) => mesh.material)
    let whole = false
    state = RendererUtils.resetRendererState(renderer, state!)
    try {
      for (const { mesh, materials: own } of panes)
        mesh.material = Array.isArray(mesh.material) ? own.map(stand) : stand(own[0]!)
      stage.children = panes.map(({ mesh }) => mesh)
      renderer.setClearColor(0xffffff, 1)
      whole = drawsWhole(() => {
        renderer.setRenderTarget(sharp)
        renderer.render(stage, camera)
        renderer.setRenderTarget(target)
        quad.render(renderer)
      })
    } finally {
      stage.children = []
      panes.forEach(({ mesh }, i) => {
        mesh.material = kept[i]!
      })
      RendererUtils.restoreRendererState(renderer, state)
    }
    // Without all its panes it is no map of this sun yet, and the next frame draws it again.
    if (whole) drawnSun.copy(toSun)
    else drawnSun.set(0, 0, 0)
    map.value = target.texture
    ready.value = 1
  }

  return {
    nodes: { map, matrix, ready } as unknown as StainedGlassMap,
    /** Draws the map if the glass or the sun is no longer what it shows. `toSun` is a unit vector. */
    follow(renderer: Renderer, toSun: Vector3) {
      const now = `${shadowChangeVersions().any}:${getMaterialTextureVersion()}`
      const changed = now !== searched
      let stale = false
      if (++age >= (changed ? SEARCH_CHANGED : SEARCH_IDLE)) {
        age = 0
        searched = now
        panes = findStainedGlass(scene)
        const glass = describe(panes)
        stale = glass !== drawn
        drawn = glass
        if (stale) forget()
      } else if (changed) requestViewerFrame('godrays')
      if (!panes.length) {
        if (!target) return
        target.dispose()
        sharp?.dispose()
        target = sharp = null
        map.value = raw.value = white
        ready.value = 0
      } else if (stale || drawnSun.dot(toSun) < SAME_SUN) draw(renderer, toSun)
    },
    dispose() {
      forget()
      hidden.dispose()
      target?.dispose()
      sharp?.dispose()
      target = sharp = null
      spread.dispose()
      white.dispose()
    },
  }
}
