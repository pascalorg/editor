// @ts-expect-error — Bun types are not part of the viewer's production declaration build.
import { expect, test } from 'bun:test'
import { Box3, BoxGeometry, Color, Mesh, PerspectiveCamera, Scene, Vector3 } from 'three'
import { normalWorld, positionWorld } from 'three/tsl'
import { MeshStandardNodeMaterial, WebGPURenderer, WGSLNodeBuilder } from 'three/webgpu'
import { type RoomLamp, RoomLighting } from './rooms'

const windows = 437
const lamps = 297

// Exercise the real table writer and switch path without a 486-room geometry build.
function tower(limit = 8192) {
  const lighting = new RoomLighting()
  lighting.map.textureLimit = limit
  lighting.levels = Array.from({ length: 23 }, (_, i) => ({ building: 0, y: i * 5 }))
  const fixture = (i: number, position: Vector3): RoomLamp => ({
    itemId: String(i),
    position,
    color: new Color(1, 0.6 + (i % 3) * 0.12, 0.44),
    intensity: 4 + (i % 9),
    range: 4 + (i % 6),
    on: true,
  })
  // Interleave floors to exercise sorting. Each suite faces out of the tower.
  for (let i = 0; i < 486; i++) {
    const levelIndex = i % 23
    const a = (2 * Math.PI * Math.floor(i / 23)) / 19
    const normal = new Vector3(-Math.cos(a), 0, -Math.sin(a))
    const y = levelIndex * 5
    const center = normal
      .clone()
      .multiplyScalar(-40)
      .setY(y + 1.8)
    const centroid = center.clone().addScaledVector(normal, 4).setY(y)
    const portal = {
      center,
      normal,
      width: 1.5 + (i % 4),
      height: 2.4,
      room: i,
      kind: i % 7 === 0 ? (2 as const) : (0 as const),
      doorId: i % 7 === 0 ? String(i) : undefined,
      neighbor: -1,
      gain: 1,
    }
    const portals = i < windows ? [portal] : []
    lighting.portals.push(...portals)
    const lamp = fixture(i, centroid.clone().setY(y + 3.2))
    lighting.rooms.push({
      bounds: new Box3().setFromCenterAndSize(centroid, new Vector3(6, 8, 6)),
      zone: { id: String(i), levelIndex, polygon: [] },
      centroid,
      levelIndex,
      enclosed: true,
      enclosure: { reason: 'covered', samples: 1, covered: 1 },
      area: 36,
      ceilingY: y + 4,
      coverY: 115,
      coverIsRoof: true,
      surfaces: 168,
      hall: 0,
      hallGain: 1,
      lampE: 1,
      dayE: 1,
      skyVisibility: 1,
      lamps: [lamp],
      portals,
    })
  }
  for (let i = 0; i < lamps; i++) {
    const a = i * 2.39996323
    const r = 42 + (i % 17) * 4
    const light = fixture(i + 486, new Vector3(Math.cos(a) * r, 2.6, Math.sin(a) * r))
    if (i % 3 === 0)
      light.spot = { direction: new Vector3(0, -1, 0), cosOuter: 0.55, cosInner: 0.9 }
    lighting.exteriorLamps.push(light)
  }
  lighting['allocateData']()
  return lighting
}

// Decode the packed LUT like the fragment shader, including the final floor break.
function candidates(lighting: RoomLighting, p: Vector3, spill: boolean) {
  const u = lighting['u']
  const data = u.data.value.image.data
  const lo = spill ? u.spillMin.value : u.lampMin.value
  const hi = spill ? u.spillMax.value : u.lampMax.value
  const list: number[] = []
  if (p.x < lo.x || p.z < lo.z || p.y < lo.y || p.x > hi.x || p.z > hi.z || p.y > hi.y) return list
  const base = lo.w * 4
  const n = -hi.w
  let start = base,
    count = hi.w,
    stride = 4
  if (n > 0) {
    const tile = (v: number, axis: number) => {
      const d = Math.fround(v - data[base + axis]!)
      const i = Math.trunc(Math.fround(d * data[base + axis + 2]!))
      return Math.min(n - 1, Math.max(0, i))
    }
    const cell = base + 4 * (1 + tile(p.z, 1) * n + tile(p.x, 0))
    if (p.y < data[cell + 2]! || p.y > data[cell + 3]!) return list
    start = data[cell]! * 4
    count = data[cell + 1]!
    stride = 1
  }
  for (let i = 0; i < count; i++) {
    const k = data[start + i * stride]!
    list.push(k)
    if (spill && p.y <= data[(u.portalBase.value + 4 * k + 3) * 4]! - 0.18) break
  }
  return list
}

const ramp = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

// Independent, unculled reference using the original gobo, glow, spot and soft-clamp terms.
function irradiance(
  lighting: RoomLighting,
  p: Vector3,
  n: Vector3,
  portals: number[],
  exterior: number[],
) {
  const sum = new Vector3()
  const v = new Vector3()
  const right = new Vector3()
  for (const k of exterior) {
    const l = lighting.exteriorLamps[k]!
    if (!l.on) continue
    v.subVectors(l.position, p)
    const d = v.length()
    const range = Math.max(6, l.range)
    if (d >= range) continue
    v.divideScalar(d)
    const cone = l.spot ? ramp(l.spot.cosOuter, l.spot.cosInner, -v.dot(l.spot.direction)) : 1
    const facing = l.spot ? n.dot(v) : n.dot(v) * 0.75 + 0.25
    const win = (1 - (d / range) ** 4) ** 2
    const amount = (l.intensity * win * Math.max(facing, 0) * cone) / Math.max(d * d, 0.64)
    sum.addScaledVector(right.set(...l.color.toArray()), amount)
  }
  const lum = Math.max(1e-5, sum.dot(right.set(0.2126, 0.7152, 0.0722)))
  sum.multiplyScalar((3.2 * (1 - Math.exp(-lum / 3.2))) / lum)
  for (const k of portals) {
    const { center, normal, width, height, room, gain } = lighting.portals[k]!
    const r = lighting.rooms[room]!
    const l = r.lamps[0]!
    if (!l.on || p.y <= r.centroid.y - 0.18 || gain <= 0.01) continue
    right.set(-normal.z, 0, normal.x).normalize()
    v.subVectors(p, l.position)
    const denom = -v.dot(normal)
    const t = new Vector3().subVectors(l.position, center).dot(normal) / denom
    let gobo = 0
    if (denom > 0 && t > 0 && t < 1) {
      const d2 = Math.max(v.lengthSq(), 0.04)
      const facing = Math.max(-n.dot(v) / Math.sqrt(d2), 0)
      v.multiplyScalar(t).add(l.position).sub(center)
      const edge = (extent: number, x: number) =>
        ramp(extent / 2 + 0.06, extent / 2 - 0.06, Math.abs(x))
      gobo = (edge(width, v.dot(right)) * edge(height, v.y) * facing) / d2
    }
    v.subVectors(p, center)
    v.addScaledVector(right, -Math.min(width / 2, Math.max(-width / 2, v.dot(right))))
    v.y -= Math.min(height / 2, Math.max(-height / 2, v.y))
    const e2 = Math.max(v.lengthSq(), 1e-3)
    v.divideScalar(Math.sqrt(e2))
    const area = width * height
    const glow =
      (Math.max(-normal.dot(v), 0) * Math.max(-n.dot(v), 0) * area) / (e2 * Math.PI + area)
    sum.addScaledVector(
      v.set(...l.color.toArray()),
      l.intensity * gain * (1.4 * gobo + 0.35 * glow),
    )
  }
  return sum
}

test('437 portals and 297 exterior lamps preserve summed RGB and cut mean iterations by over 20×', () => {
  const lighting = tower()
  const allSpill = lighting.portals.map((_, k) => k)
  const allExterior = lighting.exteriorLamps.map((_, k) => k)
  const table = lighting['u'].data.value
  const check = () => {
    let peak = 0,
      iterations = 0,
      samples = 0
    for (let i = 0; i < 200; i++) {
      const a = i * 2.39996323
      for (const [radius, y] of [
        [52 + (i % 57), 0.1 + (i % 4) * 0.4], // terrace
        [40.05 + (i % 11) * 0.6, 0.2], // tower base
        [i % 3 === 0 ? 350 : 9000, i % 3 === 0 ? 0 : 115], // ocean and aggregate tail
        [40.2 + (i % 7) * 0.5, 5 * (12 + (i % 11)) + 1.4], // upper floors
      ] as const) {
        const p = new Vector3(Math.cos(a) * radius, y, Math.sin(a) * radius)
        const n = new Vector3(-Math.cos(a), i % 4, -Math.sin(a)).normalize()
        const spill = candidates(lighting, p, true)
        const exterior = candidates(lighting, p, false)
        const reference = irradiance(lighting, p, n, allSpill, allExterior)
        const tiled = irradiance(lighting, p, n, spill, exterior)
        peak = Math.max(peak, reference.distanceTo(tiled))
        iterations += spill.length + exterior.length
        if (radius === 9000) expect(spill.length + exterior.length).toBe(0)
        samples++
      }
    }
    const mean = iterations / samples
    expect(samples).toBe(800)
    expect(peak).toBeLessThan(1e-3)
    expect(mean).toBeLessThan((windows + lamps) / 20)
  }
  try {
    expect(allSpill).toHaveLength(windows)
    expect(allExterior).toHaveLength(lamps)
    expect(table.image.height).toBeLessThanOrEqual(lighting.map.textureLimit)
    check()
    lighting.setLampStates(() => false)
    expect(candidates(lighting, new Vector3(43, 2, 0), true)).toEqual([])
    expect(candidates(lighting, new Vector3(43, 2, 0), false)).toEqual([])
    lighting.setLampStates((lamp) => Number(lamp.itemId) % 3 !== 0)
    lighting.updateDoors((id) => (Number(id) % 2 ? 0.4 : 0))
    expect(lighting['u'].data.value).toBe(table)
    check()
  } finally {
    lighting.dispose()
  }
})

test.each([96, 128])('a %i texel limit keeps both light lists addressable', (limit) => {
  const lighting = tower(limit)
  try {
    const texture = lighting.map.lut.forRenderer({}).node.value
    expect(texture.image.height).toBeLessThanOrEqual(limit)
    expect(texture.image.width).toBeLessThanOrEqual(limit)
    const p = new Vector3(42, 0.1, 0)
    expect(candidates(lighting, p, false)).toContain(0)
    expect(candidates(lighting, p, true)).toContain(0)
    lighting.updateDoors(() => 0)
    expect(candidates(lighting, p, true)).not.toContain(0)
    lighting.updateDoors(() => 1)
    expect(candidates(lighting, p, true)).toContain(0)
    lighting.setLampStates((lamp) => lamp.itemId !== '486')
    expect(candidates(lighting, p, false)).not.toContain(0)
  } finally {
    lighting.dispose()
  }
})

test('newly visible materials share the same exterior WGSL and one LUT across lamp changes', () => {
  const lighting = tower()
  const renderer = new WebGPURenderer({
    canvas: { width: 16, height: 16, style: {} } as HTMLCanvasElement,
  })
  renderer.hasFeature = () => false
  Object.assign(renderer, { _bindings: { getSharedBindGroup: (group: unknown) => group } })
  const geometry = new BoxGeometry()
  const scene = new Scene()
  const camera = new PerspectiveCamera()
  const shader = () => {
    const material = new MeshStandardNodeMaterial()
    material.fragmentNode = lighting
      .exteriorSpillNode(positionWorld, normalWorld)
      .add(lighting.exteriorLampsNode(positionWorld, normalWorld))
    const builder = new WGSLNodeBuilder(
      new Mesh(geometry, material),
      renderer,
    ) as WGSLNodeBuilder & {
      build(): void
      fragmentShader: string
    }
    Object.assign(builder, { scene, camera })
    try {
      builder.build()
      return builder.fragmentShader
    } finally {
      material.dispose()
    }
  }
  try {
    const active = shader()
    expect(active.match(/: texture_2d<f32>/g)).toHaveLength(1)
    expect(active).not.toContain(': sampler')
    lighting.setLampStates(() => false)
    expect(shader()).toBe(active)
  } finally {
    geometry.dispose()
    lighting.dispose()
  }
})
