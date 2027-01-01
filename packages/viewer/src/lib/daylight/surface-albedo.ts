import {
  type BufferGeometry,
  Color,
  LinearSRGBColorSpace,
  type Material,
  Matrix4,
  RGBAFormat,
  SRGBColorSpace,
  type Texture,
  UnsignedByteType,
  Vector3,
} from 'three'
import type { NodePart } from './node-parts'

const SIDE = 16
const means = new WeakMap<Texture, { version: number; mean: Color | null }>()
let canvas: CanvasRenderingContext2D | null = null

function readPixels(texture: Texture): ArrayLike<number> | null {
  const image = texture.image as { width: number; height: number; data?: unknown }
  if (image.data) {
    const { data, width, height } = image
    if (
      !(data instanceof Uint8Array) ||
      texture.format !== RGBAFormat ||
      texture.type !== UnsignedByteType ||
      data.length !== width * height * 4
    )
      return null
    const out = new Uint8Array(SIDE * SIDE * 4)
    for (let i = 0; i < SIDE * SIDE; i++) {
      const x = Math.floor((((i % SIDE) + 0.5) * width) / SIDE)
      const y = Math.floor(((Math.floor(i / SIDE) + 0.5) * height) / SIDE)
      const at = 4 * (y * width + x)
      out.set(data.subarray(at, at + 4), i * 4)
    }
    return out
  }
  if (typeof document === 'undefined') return null
  try {
    if (!canvas) {
      const target = document.createElement('canvas')
      target.width = target.height = SIDE
      canvas = target.getContext('2d', { willReadFrequently: true })
    }
    if (!canvas) return null
    canvas.globalCompositeOperation = 'copy'
    canvas.imageSmoothingQuality = 'high'
    canvas.drawImage(image as unknown as CanvasImageSource, 0, 0, SIDE, SIDE)
    return canvas.getImageData(0, 0, SIDE, SIDE).data
  } catch {
    // A cross-origin image taints the canvas for good, and a compressed one cannot be drawn.
    canvas = null
    return null
  }
}

/** Mean colour of a map in linear light, weighted by coverage. Null while it cannot be read. */
export function meanAlbedo(texture: Texture): Color | null {
  if (!(texture.image as { width?: number } | null)?.width) return null
  if (texture.userData.meanLinear) return new Color(...texture.userData.meanLinear)
  const cached = means.get(texture)
  if (cached?.version === texture.version) return cached.mean
  const pixels = readPixels(texture)
  let mean: Color | null = null
  if (pixels) {
    const space = texture.colorSpace === SRGBColorSpace ? SRGBColorSpace : LinearSRGBColorSpace
    const sum = new Color(0, 0, 0)
    const texel = new Color()
    let cover = 0
    for (let i = 0; i < pixels.length; i += 4) {
      const alpha = pixels[i + 3]! / 255
      texel.setRGB(pixels[i]! / 255, pixels[i + 1]! / 255, pixels[i + 2]! / 255, space)
      sum.add(texel.multiplyScalar(alpha))
      cover += alpha
    }
    if (cover > 0) mean = sum.multiplyScalar(1 / cover)
  }
  means.set(texture, { version: texture.version, mean })
  return mean
}

function materialAlbedo(material: Material | undefined): Color | null {
  if (!material?.visible || material.opacity <= 0.5) return null
  const { color, map } = material as Material & { color?: unknown; map?: Texture | null }
  if (!(color instanceof Color)) return null
  const albedo = color.clone()
  const mean = map && meanAlbedo(map)
  return mean ? albedo.multiply(mean) : albedo
}

type Surface = Pick<NodePart, 'geometry' | 'material'> & Partial<Pick<NodePart, 'matrixWorld'>>

const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()]

/** Area of a range of triangles; with a `side`, only what faces that sign of local z. */
function shownArea(
  geometry: BufferGeometry,
  start: number,
  count: number,
  side: number,
  local?: Matrix4,
): number {
  const position = geometry.getAttribute('position')
  const { index } = geometry
  const end = Math.min(start + count, index?.count ?? position.count)
  let area = 0
  for (let i = start; i + 2 < end; i += 3) {
    for (const [j, corner] of [a, b, c].entries()) {
      corner.fromBufferAttribute(position, index ? index.getX(i + j) : i + j)
      if (local) corner.applyMatrix4(local)
    }
    b.sub(a).cross(c.sub(a))
    area += side ? Math.max(0, b.z * side) : b.length()
  }
  return area
}

/**
 * Diffuse colour of a node's meshes, their finishes weighted by area. `side` keeps only the faces
 * turned to that sign of `frame`'s z: a box holds one colour, and a facade must not dilute the
 * room behind it.
 */
export function partsAlbedo(
  parts: readonly Surface[],
  side: number,
  frame?: Matrix4,
): Color | null {
  const toFrame = frame?.clone().invert()
  const sum = new Color(0, 0, 0)
  let total = 0
  let fallback: Color | null = null
  for (const { geometry, material, matrixWorld } of parts) {
    const finishes = Array.isArray(material) ? material : [material]
    fallback ??= materialAlbedo(finishes[0])
    if (!geometry?.getAttribute('position')) continue
    const local =
      toFrame && matrixWorld ? new Matrix4().multiplyMatrices(toFrame, matrixWorld) : undefined
    const groups =
      Array.isArray(material) && geometry.groups.length
        ? geometry.groups
        : [{ start: 0, count: Number.POSITIVE_INFINITY, materialIndex: 0 }]
    for (const { start, count, materialIndex } of groups) {
      const albedo = materialAlbedo(finishes[materialIndex ?? 0])
      if (!albedo) continue
      const area = shownArea(geometry, start, count, side, local)
      total += area
      sum.add(albedo.multiplyScalar(area))
    }
  }
  return total > 0 ? sum.multiplyScalar(1 / total) : fallback
}

/** Diffuse colour of one mesh, its finishes weighted by area. */
export function meshAlbedo(mesh: Surface): Color | null {
  const { material, geometry } = mesh
  if (!Array.isArray(material)) return materialAlbedo(material)
  return geometry?.groups.length ? partsAlbedo([mesh], 0) : materialAlbedo(material[0])
}
