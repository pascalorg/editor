import { type Color, type Vector3, Vector4 } from 'three'

export type ExteriorGridLamp = {
  color: Color
  intensity: number
  on: boolean
}

export type ExteriorGridPortal = {
  normal: Vector3
  width: number
  height: number
  gain: number
}

export type ExteriorLight = {
  index: number
  lamp: ExteriorGridLamp
  portal?: ExteriorGridPortal
  x: number
  z: number
  radius: number
  low: number
  high: number
  active?: boolean
}

/**
 * Spatial XZ grid (+ vertical Y range) over exterior spill windows and exterior lamps,
 * packed into the room data LUT so per-pixel loops visit only nearby active emitters.
 */
export class ExteriorLightGrid {
  readonly cells: ExteriorLight[][] = []
  readonly transform = new Vector4()
  readonly size: number
  readonly texels: number

  constructor(
    private readonly lights: ExteriorLight[],
    private readonly base: number,
    capacity: number,
    budget: number,
  ) {
    const spill = !!lights[0]?.portal
    if (spill) {
      // The gobo ray crosses the softened rectangle before reaching P. Both
      // its source and the glow sample are therefore at least d(P, centre)
      // minus the padded half-diagonal away. Divide the *sum's* error budget
      // across all possible emitters, even when some switches are off.
      for (const light of lights) {
        const { lamp, portal } = light
        const { width, height, gain } = portal!
        const doorId = 'doorId' in portal! && portal.doorId
        const peak = Math.hypot(lamp.color.r, lamp.color.g, lamp.color.b) * lamp.intensity
        const power = peak * (doorId ? 1 : gain) * (1.4 + (0.35 * width * height) / Math.PI)
        light.radius =
          Math.hypot(width / 2 + 0.06, height / 2 + 0.06) +
          Math.sqrt((power * lights.length) / 0.0009)
        light.high =
          ('center' in portal! ? (portal as { center: Vector3 }).center.y : light.low) +
          light.radius
      }
      lights.sort((a, b) => a.low - b.low)
    }
    // Even the pathological case (every light overlaps every cell) fits.
    // Small lists use one cell, addressed directly from the bounds uniforms.
    const perCell = 1 + Math.ceil(lights.length / 4)
    const side = Math.floor(Math.sqrt(Math.max(0, budget - 1) / perCell))
    this.size = lights.length <= 64 ? 1 : Math.max(1, Math.min(64, side))
    if (this.size === 1) {
      this.texels = capacity
      return
    }

    let x0 = Infinity,
      z0 = Infinity,
      x1 = -Infinity,
      z1 = -Infinity
    for (const { x, z, radius } of lights) {
      const r = spill ? 0 : radius
      x0 = Math.min(x0, x - r)
      z0 = Math.min(z0, z - r)
      x1 = Math.max(x1, x + r)
      z1 = Math.max(z1, z + r)
    }
    // Keep detail near the facades. The outermost cells extend to the
    // influence bounds, matched by clamping the lookup in the shader.
    const padX = spill ? Math.max(1, (x1 - x0) / 8) : 0
    const padZ = spill ? Math.max(1, (z1 - z0) / 8) : 0
    const n = this.size
    const dx = (x1 - x0 + 2 * padX) / n
    const dz = (z1 - z0 + 2 * padZ) / n
    x0 -= padX
    z0 -= padZ
    this.transform.set(x0, z0, 1 / dx, 1 / dz)
    // Cover f32 rounding of the lookup and the two plane tests at edges.
    const eps =
      2e-6 * Math.max(1, Math.abs(x0), Math.abs(z0), Math.abs(x1), Math.abs(z1), dx * n, dz * n)
    let texels = 1 + n * n
    for (let j = 0; j < n; j++) {
      const bottom = j === 0 ? -Infinity : z0 + j * dz - eps
      const top = j === n - 1 ? Infinity : z0 + (j + 1) * dz + eps
      for (let i = 0; i < n; i++) {
        const left = i === 0 ? -Infinity : x0 + i * dx - eps
        const right = i === n - 1 ? Infinity : x0 + (i + 1) * dx + eps
        const cell: ExteriorLight[] = []
        for (const light of lights) {
          const { x, z, radius, portal } = light
          const rx = Math.max(0, left - x, x - right)
          const rz = Math.max(0, bottom - z, z - top)
          if (rx * rx + rz * rz > radius * radius) continue
          if (portal) {
            // Inward normal: reject only if the entire cell is behind the pane.
            const nx = Math.fround(portal.normal.x)
            const nz = Math.fround(portal.normal.z)
            const px = nx * (nx > 0 ? Math.max(-radius, left - x) : Math.min(radius, right - x))
            const pz = nz * (nz > 0 ? Math.max(-radius, bottom - z) : Math.min(radius, top - z))
            if (px + pz > eps) continue
          }
          cell.push(light)
        }
        this.cells.push(cell)
        texels += Math.ceil(cell.length / 4)
      }
    }
    this.texels = texels
  }

  write(data: Float32Array, min: Vector4, max: Vector4) {
    let dirty = false
    for (const light of this.lights) {
      const active = light.lamp.on && (!light.portal || light.portal.gain > 0.01)
      if (light.active !== active) {
        light.active = active
        dirty = true
      }
    }
    if (!dirty && this.lights.length) return
    min.set(Infinity, Infinity, Infinity, this.base)
    max.set(-Infinity, -Infinity, -Infinity, 0)
    let count = 0
    for (const light of this.lights) {
      if (!light.active) continue
      const { x, z, radius } = light
      min.x = Math.min(min.x, x - radius)
      min.y = Math.min(min.y, light.low)
      min.z = Math.min(min.z, z - radius)
      max.x = Math.max(max.x, x + radius)
      max.y = Math.max(max.y, light.high)
      max.z = Math.max(max.z, z + radius)
      if (this.size === 1) data[(this.base + count) * 4] = light.index
      count++
    }
    if (count === 0) {
      min.set(1, 1, 1, 0)
      max.set(0, 0, 0, 0)
      return
    }
    max.w = count
    if (this.size === 1) return
    max.w = -this.size
    this.transform.toArray(data, this.base * 4)
    let header = (this.base + 1) * 4
    let offset = this.base + 1 + this.cells.length
    for (const cell of this.cells) {
      let low = Infinity,
        high = -Infinity,
        length = 0
      for (const light of cell) {
        if (!light.active) continue
        low = Math.min(low, light.low)
        high = Math.max(high, light.high)
        data[offset * 4 + length++] = light.index
      }
      data[header++] = offset
      data[header++] = length
      data[header++] = length ? low : 0
      data[header++] = length ? high : 0
      offset += Math.ceil(length / 4)
    }
  }
}
