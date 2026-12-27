import { DataTexture, LinearFilter, LinearMipmapLinearFilter, RepeatWrapping } from 'three'

// Neutral linear multipliers over the imported base colour. Coordinates are
// in metres, so the pattern scale stays fixed when the camera moves.
export function inspectionTexture(kind: string) {
  const n = 256
  const data = new Uint8Array(n * n * 4)
  let seed = 13
  const noise = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  for (let y = 0; y < n; y++) {
    const row = Math.floor(y / 32)
    for (let x = 0; x < n; x++) {
      const u = (2 * Math.PI * x) / n
      const grain = Math.sin(1.77 * y + 3 * Math.sin(u + row) + Math.sin(u * 3))
      let value: number
      switch (kind) {
        case 'inspection-tile':
          value = x % 128 === 0 || y % 128 === 0 ? 169 : 238 + 14 * noise()
          break
        case 'inspection-carpet':
          value = 208 + 38 * noise() + 8 * ((x + y) % 2)
          break
        default:
          value = 222 + 11 * grain + noise() * 12
          if (kind === 'inspection-hardwood') {
            value += 9 * Math.sin(row * 4)
            if (y % 32 === 0 || (x + 89 * row) % n === 0) value = 156
          }
      }
      const i = (x + n * y) * 4
      data[i] = data[i + 1] = data[i + 2] = value
      data[i + 3] = 255
    }
  }
  const texture = new DataTexture(data, n, n)
  texture.generateMipmaps = true
  texture.minFilter = LinearMipmapLinearFilter
  texture.magFilter = LinearFilter
  texture.wrapS = texture.wrapT = RepeatWrapping
  texture.repeat.set(1 / 1.2, 1 / 1.2)
  texture.anisotropy = 4
  texture.needsUpdate = true
  return texture
}
