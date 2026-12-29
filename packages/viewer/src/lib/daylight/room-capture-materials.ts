import {
  AddEquation,
  type Material,
  type MeshPhysicalMaterial,
  NormalBlending,
  OneMinusSrcAlphaFactor,
  RGBAFormat,
  SrcAlphaFactor,
  type Texture,
  UnsignedByteType,
} from 'three'
import { materialReference } from 'three/tsl'
import { MeshStandardNodeMaterial } from 'three/webgpu'

import { isPomNode } from '../pbr-pom'

type Surface = MeshPhysicalMaterial & Partial<MeshStandardNodeMaterial>

// A probe cannot resolve individual ORM texels, but their average changes room
// radiance. Share one scalar AO shader input across all capture proxies.
const captureAO = materialReference('aoMapIntensity', 'float')
const neutral = [1, 1, 1] as const
const means = new WeakMap<Texture, { version: number; rgb: readonly number[] }>()
let canvas: CanvasRenderingContext2D | null = null

function meanORM(texture: Texture | null): readonly number[] {
  if (!texture) return neutral
  if (texture.userData.meanLinear) return texture.userData.meanLinear
  const cached = means.get(texture)
  if (cached?.version === texture.version) return cached.rgb
  const image = texture.image as { width: number; height: number; data?: Uint8Array } | null
  let rgb: readonly number[] = neutral
  if (image?.width && image.height) {
    if (
      image.data instanceof Uint8Array &&
      texture.format === RGBAFormat &&
      texture.type === UnsignedByteType &&
      image.data.length === image.width * image.height * 4
    ) {
      const sum = [0, 0, 0]
      const nx = Math.min(16, image.width),
        ny = Math.min(16, image.height)
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const at =
            4 *
            (Math.floor(((y + 0.5) * image.height) / ny) * image.width +
              Math.floor(((x + 0.5) * image.width) / nx))
          for (let c = 0; c < 3; c++) sum[c] = sum[c]! + image.data[at + c]!
        }
      }
      rgb = sum.map((value) => value / (nx * ny * 255))
    } else if (
      typeof document !== 'undefined' &&
      (image instanceof ImageBitmap ||
        image instanceof HTMLImageElement ||
        image instanceof HTMLCanvasElement)
    ) {
      try {
        if (!canvas) {
          const target = document.createElement('canvas')
          target.width = target.height = 1
          canvas = target.getContext('2d', { willReadFrequently: true })
        }
        if (canvas) {
          canvas.globalCompositeOperation = 'copy'
          canvas.drawImage(image, 0, 0, 1, 1)
          rgb = Array.from(canvas.getImageData(0, 0, 1, 1).data, (value) => value / 255)
        }
      } catch {
        // Cross-origin images cannot be read. Use the authored material scalars.
        canvas = null
      }
    }
  }
  means.set(texture, { version: texture.version, rgb })
  return rgb
}

/** Capture proxies own only their uniforms. Geometry and textures still belong to the scene. */
export class RoomCaptureMaterials {
  private readonly entries = new Map<
    Material,
    { proxy: MeshStandardNodeMaterial; version: number; release: () => void }
  >()

  get(material: Material): Material {
    const source = material as Surface
    if (!source.isMeshStandardMaterial && !source.isMeshStandardNodeMaterial) return material
    let entry = this.entries.get(material)
    if (!entry) {
      const proxy = new MeshStandardNodeMaterial()
      proxy.aoNode = captureAO
      const release = () => {
        source.removeEventListener('dispose', release)
        this.entries.delete(material)
        proxy.dispose()
      }
      entry = { proxy, version: -1, release }
      this.entries.set(material, entry)
      source.addEventListener('dispose', release)
      // getGI branches on noRooms when Three builds the shader.
      const baseKey = proxy.customProgramCacheKey.bind(proxy)
      proxy.customProgramCacheKey = () => `${baseKey()}:${Number(!!source.userData.noRooms)}`
    }
    const { proxy } = entry
    // Relief below the probe footprint is unresolved. Use the same base map
    // without marching the viewer's parallax graph in every probe direction.
    const opacityNode = isPomNode(source.opacityNode) ? null : (source.opacityNode ?? null)
    const colorNode = isPomNode(source.colorNode) ? null : (source.colorNode ?? null)
    if (
      entry.version !== source.version ||
      proxy.map !== source.map ||
      proxy.emissiveMap !== source.emissiveMap ||
      proxy.alphaMap !== source.alphaMap ||
      proxy.opacityNode !== opacityNode ||
      proxy.colorNode !== colorNode ||
      proxy.emissiveNode !== (source.emissiveNode ?? null)
    ) {
      entry.version = source.version
      proxy.userData = source.userData
      proxy.map = source.map
      proxy.emissiveMap = source.emissiveMap
      proxy.alphaMap = source.alphaMap
      proxy.vertexColors = source.vertexColors
      proxy.depthTest = source.depthTest
      proxy.depthWrite = source.depthWrite
      proxy.depthFunc = source.depthFunc
      proxy.alphaHash = source.alphaHash
      proxy.alphaToCoverage = source.alphaToCoverage
      proxy.colorWrite = source.colorWrite
      proxy.positionNode = source.positionNode ?? null
      proxy.vertexNode = source.vertexNode ?? null
      proxy.geometryNode = source.geometryNode ?? null
      proxy.colorNode = colorNode
      proxy.emissiveNode = source.emissiveNode ?? null
      proxy.opacityNode = opacityNode
      proxy.lightMap = source.lightMap
      proxy.needsUpdate = true
    }
    proxy.side = source.side
    proxy.forceSinglePass = source.forceSinglePass
    proxy.alphaTest = source.alphaTest
    const transmission = source.transmission ?? 0
    proxy.transparent = source.transparent || transmission > 0
    proxy.blending = proxy.transparent ? source.blending : NormalBlending
    proxy.blendSrc = proxy.transparent ? source.blendSrc : SrcAlphaFactor
    proxy.blendDst = proxy.transparent ? source.blendDst : OneMinusSrcAlphaFactor
    proxy.blendEquation = proxy.transparent ? source.blendEquation : AddEquation
    proxy.blendSrcAlpha = proxy.transparent ? source.blendSrcAlpha : null
    proxy.blendDstAlpha = proxy.transparent ? source.blendDstAlpha : null
    proxy.blendEquationAlpha = proxy.transparent ? source.blendEquationAlpha : null
    proxy.premultipliedAlpha = proxy.transparent && source.premultipliedAlpha
    proxy.opacity = source.transparent ? source.opacity : source.opacity * (1 - transmission)
    proxy.emissive.copy(source.emissive)
    proxy.emissiveIntensity = source.emissiveIntensity
    proxy.color.copy(source.color)
    proxy.aoMapIntensity = 1 + (meanORM(source.aoMap)[0]! - 1) * source.aoMapIntensity
    proxy.metalness = source.metalness * meanORM(source.metalnessMap)[2]!
    proxy.roughness = source.roughness * meanORM(source.roughnessMap)[1]!
    proxy.lightMapIntensity = source.lightMapIntensity
    return proxy
  }

  dispose() {
    for (const entry of this.entries.values()) entry.release()
  }
}
