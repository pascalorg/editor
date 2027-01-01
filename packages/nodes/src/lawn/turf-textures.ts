import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  type Material,
  RedFormat,
  RepeatWrapping,
  RGFormat,
} from 'three'

function seededStream(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
}

// The four silhouettes each occupy a padded square. Red carries the fold and tip light,
// green the coverage. Empty texels have a neutral tone so mip filtering leaves no dark halo.
function makeTufts(): DataTexture {
  const size = 256
  const tile = size / 2
  const pixels = new Uint8Array(size * size * 2)
  const random = seededStream(217)
  for (let i = 0; i < pixels.length; i += 2) pixels[i] = 148
  for (let patch = 0; patch < 4; patch++) {
    const rough = patch >= 2
    const ox = (patch % 2) * tile
    const oy = Math.floor(patch / 2) * tile
    // Continuous root thatch cushion across the base of each tuft so crossed cards
    // lock together cleanly without sparse bare holes between blades.
    const rootTop = Math.round(tile * 0.22)
    for (let y = 1; y <= rootTop; y++) {
      const vt = y / rootTop
      const taperX = 0.03 + 0.08 * vt
      const x0 = Math.max(1, Math.round(tile * taperX))
      const x1 = Math.min(tile - 2, Math.round(tile * (1 - taperX)))
      for (let x = x0; x <= x1; x++) {
        const edge = Math.min((x - x0) / 6, (x1 - x) / 6, 1)
        const crest = 1 - Math.max(0, vt - 0.55) / 0.45
        const cover = Math.min(1, Math.max(0, edge * crest * (0.85 + random() * 0.15)))
        if (cover <= 0.05) continue
        const i = ((oy + y) * size + ox + x) * 2
        const tone = (72 + 48 * vt) * (0.85 + random() * 0.28)
        pixels[i] = Math.round((pixels[i] ?? 0) * (1 - cover) + tone * cover)
        pixels[i + 1] = Math.max(pixels[i + 1] ?? 0, Math.round(255 * cover))
      }
    }
    for (let leaf = 0; leaf < 68; leaf++) {
      const root = 0.025 + random() * 0.95
      const side = (root - 0.5) * 0.42 + (random() - 0.5) * 0.48
      const tip = Math.max(0.015, Math.min(0.985, root + side))
      const height = (rough ? 0.44 + random() * 0.54 : 0.6 + random() * 0.38) * tile
      const bow = (random() - 0.5) * 0.18
      const width = (0.022 + random() * 0.026) * tile
      const face = 0.72 + random() * 0.36
      for (let y = 1; y <= height; y++) {
        const t = y / height
        const center = (root + (tip - root) * t * t + bow * t * (1 - t)) * tile
        const half = width * (rough ? 1 - t * t * 0.88 : 1 - t * 0.56)
        for (
          let x = Math.max(1, Math.floor(center - half));
          x <= Math.min(tile - 2, Math.ceil(center + half));
          x++
        ) {
          const cover = Math.min(1, Math.max(0, half + 0.5 - Math.abs(x - center)))
          const i = ((oy + y) * size + ox + x) * 2
          const tone = (80 + 114 * t + (x > center ? 18 : -8)) * face
          pixels[i] = (pixels[i] ?? 0) * (1 - cover) + tone * cover
          pixels[i + 1] = Math.max(pixels[i + 1] ?? 0, Math.round(255 * cover))
        }
      }
    }
  }
  return new DataTexture(pixels, size, size, RGFormat)
}

// A square of overlapping fallen leaves seen from above. Wrap writes, including their
// shadows, across both tile boundaries so the ground has no seams at grazing angles.
function makeSward(): DataTexture {
  const size = 256
  const pixels = new Uint8Array(size * size)
  const random = seededStream(913)
  for (let i = 0; i < pixels.length; i++) pixels[i] = 104 + random() * 34
  for (let tuft = 0; tuft < 2800; tuft++) {
    const x = random() * size,
      z = random() * size,
      yaw = random() * Math.PI * 2
    for (let leaf = 0; leaf < 6; leaf++) {
      const angle = yaw + (random() - 0.5) * 4.2
      const length = 6 + random() * 14,
        width = 0.72 + random() * 0.92
      const dx = Math.cos(angle),
        dz = Math.sin(angle),
        bend = (random() - 0.5) * 4
      const value = 108 + random() * 78
      for (let step = 0; step <= length; step++) {
        const t = step / length
        const cx = x + dx * step - dz * bend * t * t,
          cz = z + dz * step + dx * bend * t * t
        const radius = width * (1 - 0.72 * t)
        const falloff = radius + 0.5
        const limit = falloff * falloff
        const shade = value * (0.72 + 0.44 * t)
        for (let iz = Math.floor(cz - 1); iz <= Math.ceil(cz + 1); iz++)
          for (let ix = Math.floor(cx - 1); ix <= Math.ceil(cx + 1); ix++) {
            const dx = ix - cx,
              dz = iz - cz
            const distanceSq = dx * dx + dz * dz
            if (distanceSq >= limit) continue
            const coverage = Math.min(1, falloff - Math.sqrt(distanceSq))
            const index = (iz & (size - 1)) * size + (ix & (size - 1))
            pixels[index] = (pixels[index] ?? 0) * (1 - coverage) + shade * coverage
          }
      }
    }
  }
  const texture = new DataTexture(pixels, size, size, RedFormat)
  texture.wrapS = texture.wrapT = RepeatWrapping
  texture.anisotropy = 4
  return texture
}

export function sharedTexture(create: () => DataTexture) {
  let texture: DataTexture | undefined
  let owners = 0
  return (material: Material) => {
    if (!texture) {
      texture = create()
      texture.minFilter = LinearMipmapLinearFilter
      texture.magFilter = LinearFilter
      texture.generateMipmaps = true
      texture.needsUpdate = true
    }
    owners++
    const release = () => {
      material.removeEventListener('dispose', release)
      if (--owners === 0) {
        texture?.dispose()
        texture = undefined
      }
    }
    material.addEventListener('dispose', release)
    return texture
  }
}

export const tuftTexture = sharedTexture(makeTufts)
export const swardTexture = sharedTexture(makeSward)
