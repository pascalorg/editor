import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RepeatWrapping,
  SRGBColorSpace,
} from 'three'
import { HEDGE_LEAF_ATLAS_WEBP } from './leaf-atlas-data'

export type HedgeLeafMaps = { map: DataTexture; normalMap: DataTexture }

const empty = (color: [number, number, number, number]) => {
  const texture = new DataTexture(new Uint8Array(color), 1, 1)
  texture.needsUpdate = true
  return texture
}

// Until the picture is decoded a card is wholly cut out, so only the body shows.
const blank: HedgeLeafMaps = { map: empty([0, 0, 0, 0]), normalMap: empty([128, 128, 255, 255]) }
let maps: HedgeLeafMaps | undefined
let loading: Promise<HedgeLeafMaps | undefined> | undefined

function texture(data: Uint8Array, width: number, height: number, srgb: boolean) {
  const out = new DataTexture(data, width, height)
  out.colorSpace = srgb ? SRGBColorSpace : NoColorSpace
  out.wrapS = RepeatWrapping
  out.generateMipmaps = true
  out.minFilter = LinearMipmapLinearFilter
  out.magFilter = LinearFilter
  out.anisotropy = 4
  out.needsUpdate = true
  return out
}

/**
 * The colour, with each leaf's cut-out as its alpha, and a normal map raised from the picture: a
 * leaf stands above the gap round it and its paler veins and edges above its darker blade.
 */
export function hedgeLeafMapsOf(pixels: Uint8ClampedArray, width: number, tall: number) {
  const height = tall / 2
  const color = new Uint8Array(width * height * 4)
  const lift = new Float32Array(width * height)
  for (let i = 0; i < width * height; i++) {
    const [r, g, b] = [pixels[i * 4] ?? 0, pixels[i * 4 + 1] ?? 0, pixels[i * 4 + 2] ?? 0]
    const alpha = pixels[(width * height + i) * 4] ?? 0
    color[i * 4] = r
    color[i * 4 + 1] = g
    color[i * 4 + 2] = b
    color[i * 4 + 3] = alpha
    lift[i] = (alpha / 255) * (0.6 + (0.4 * (0.3 * r + 0.59 * g + 0.11 * b)) / 255)
  }
  const normal = new Uint8Array(width * height * 4)
  const at = (x: number, y: number) =>
    lift[Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))] ?? 0
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const dx = at(x + 1, y) - at(x - 1, y)
      const dy = at(x, y + 1) - at(x, y - 1)
      const [nx, ny] = [-dx * 2.5, -dy * 2.5]
      const d = Math.sqrt(nx * nx + ny * ny + 1)
      const i = (y * width + x) * 4
      normal[i] = 127.5 + (127.5 * nx) / d
      normal[i + 1] = 127.5 + (127.5 * ny) / d
      normal[i + 2] = 127.5 + 127.5 / d
      normal[i + 3] = 255
    }
  return {
    map: texture(color, width, height, true),
    normalMap: texture(normal, width, height, false),
  }
}

async function decode(): Promise<HedgeLeafMaps | undefined> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return
  const bytes = Uint8Array.from(atob(HEDGE_LEAF_ATLAS_WEBP), (c) => c.charCodeAt(0))
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  })
  const canvas = new OffscreenCanvas(image.width, image.height)
  const context = canvas.getContext('2d')
  if (!context) return
  context.drawImage(image, 0, 0)
  image.close()
  const { data } = context.getImageData(0, 0, canvas.width, canvas.height)
  return hedgeLeafMapsOf(data, canvas.width, canvas.height)
}

/**
 * The leaf atlas's maps once decoded, or blank ones (every card cut out) until then; `ready` is
 * called once with the decoded maps. Decoding runs once, the first time a card needs them, and
 * not at all where there is no image decoder (a test, a worker without one).
 */
export function hedgeLeafMaps(ready?: (maps: HedgeLeafMaps) => void): HedgeLeafMaps {
  if (maps) return maps
  loading ??= decode()
    .then((decoded) => {
      maps = decoded
      return decoded
    })
    .catch(() => undefined)
  if (ready)
    loading.then((decoded) => {
      if (decoded) ready(decoded)
    })
  return blank
}
