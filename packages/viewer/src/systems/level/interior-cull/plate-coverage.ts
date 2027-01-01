import {
  type CeilingNode,
  pointInPolygon2D,
  polygonContainsPolygon,
  polygonsIntersect,
  polygonsOverlap,
  type SlabNode,
} from '@pascal-app/core'
import * as THREE from 'three'
import type { LevelRoom } from './level-metadata'

export type FloorPlate = SlabNode | CeilingNode

export function rectangle(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): [number, number][] {
  return [
    [minX, minZ],
    [minX, maxZ],
    [maxX, maxZ],
    [maxX, minZ],
  ]
}

const ringBounds = new WeakMap<[number, number][], { box: THREE.Box2; rectangular: boolean }>()
function ringExtent(ring: [number, number][]) {
  let extent = ringBounds.get(ring)
  if (!extent) {
    const box = new THREE.Box2()
    for (const [x, z] of ring) box.expandByPoint(new THREE.Vector2(x, z))
    const [a, b, c, d] = ring
    const rectangular =
      ring.length === 4 &&
      !box.isEmpty() &&
      ((a![0] === b![0] && b![1] === c![1] && c![0] === d![0] && d![1] === a![1]) ||
        (a![1] === b![1] && b![0] === c![0] && c![1] === d![1] && d![0] === a![0]))
    extent = { box, rectangular }
    ringBounds.set(ring, extent)
  }
  return extent
}

type PlateSatGrid = {
  step: number
  stride: number
  solidSat: Uint32Array
  anySat: Uint32Array
}
const plateGrids = new WeakMap<FloorPlate, PlateSatGrid>()

// Clip each edge to a closed row strip. Its X span touches every cell
// between the clipped ends (both neighbours at a grid line). Between
// these runs one point classifies the entire connected strip.
function rasterRing(
  ring: [number, number][],
  minX: number,
  minZ: number,
  step: number,
  width: number,
  height: number,
  cells: Uint8Array,
  hole: boolean,
) {
  const edges = new Uint8Array(width)
  const point: [number, number] = [0, 0]
  const { min, max } = ringExtent(ring).box
  for (let iz = 0; iz < height; iz++) {
    const z = minZ + iz * step
    if (z > max.y || z + step < min.y) continue
    edges.fill(0)
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!
      const q = ring[(i + 1) % ring.length]!
      const a = p[1] < q[1] ? p : q
      const b = p[1] < q[1] ? q : p
      if (b[1] < z || a[1] > z + step) continue
      const dz = b[1] - a[1]
      const dx = b[0] - a[0]
      const x0 = a[1] >= z ? a[0] : a[0] + dx * ((z - a[1]) / dz)
      const x1 = b[1] <= z + step ? b[0] : a[0] + dx * ((z + step - a[1]) / dz)
      const lo = Math.ceil((Math.min(x0, x1) - minX) / step) - 1
      const hi = Math.floor((Math.max(x0, x1) - minX) / step)
      if (hi >= 0 && lo < width) edges.fill(1, Math.max(0, lo), hi + 1)
    }
    point[1] = z + step / 2
    let inside = false
    for (let ix = 0; ix < width; ix++) {
      const index = iz * width + ix
      if (edges[ix]) {
        // A boundary can intersect the closed cell, but never proves coverage.
        if (!hole || cells[index]) cells[index] = 1
        continue
      }
      if (!ix || edges[ix - 1]) {
        point[0] = minX + (ix + 0.5) * step
        inside = pointInPolygon2D(point, ring)
      }
      if (inside) cells[index] = hole ? 0 : 2
    }
  }
}

function plateGrid(plate: FloorPlate, box: THREE.Box2) {
  const known = plateGrids.get(plate)
  if (known) return known
  // At most 2 * 257² uint32s per prototype, including the zero border.
  const dx = box.max.x - box.min.x
  const dz = box.max.y - box.min.y
  const step = Math.max(0.5, dx / 256, dz / 256)
  const width = Math.ceil(dx / step)
  const height = Math.ceil(dz / step)
  const stride = width + 1
  const cells = new Uint8Array(width * height)
  rasterRing(plate.polygon, box.min.x, box.min.y, step, width, height, cells, false)
  for (const hole of plate.holes ?? [])
    rasterRing(hole, box.min.x, box.min.y, step, width, height, cells, true)
  const solidSat = new Uint32Array(stride * (height + 1))
  const anySat = new Uint32Array(solidSat.length)
  for (let z = 0; z < height; z++) {
    let solid = 0
    let any = 0
    for (let x = 0; x < width; x++) {
      const cell = cells[z * width + x]
      if (cell === 2) solid++
      if (cell) any++
      const i = (z + 1) * stride + x + 1
      solidSat[i] = solidSat[i - stride]! + solid
      anySat[i] = anySat[i - stride]! + any
    }
  }
  const grid = { step, stride, solidSat, anySat }
  plateGrids.set(plate, grid)
  return grid
}

function cellSum(sat: Uint32Array, stride: number, x: number, z: number, r: number, b: number) {
  return sat[b * stride + r]! - sat[b * stride + x]! - sat[z * stride + r]! + sat[z * stride + x]!
}

// Core uses 1e-6 for both cross and dot products in pointOnSegment.
// Leave a 2 mm guard around certificates, including very short edges.
export const EDGE_GUARD = 0.002
export function coversRectangle(
  plate: FloorPlate | Pick<LevelRoom, 'part' | 'polygon' | 'holes'>,
  x: number,
  z: number,
  r: number,
  b: number,
) {
  const { box, rectangular } = ringExtent(plate.polygon)
  if (!(x > box.min.x && z > box.min.y && r < box.max.x && b < box.max.y)) return false
  if (rectangular && !plate.holes?.length) return true
  if ('type' in plate) {
    const { step, stride, solidSat, anySat } = plateGrid(plate, box)
    const left = x - box.min.x,
      top = z - box.min.y
    const right = r - box.min.x,
      bottom = b - box.min.y
    const x0 = Math.floor((left - EDGE_GUARD) / step)
    const z0 = Math.floor((top - EDGE_GUARD) / step)
    const x1 = Math.ceil((right + EDGE_GUARD) / step)
    const z1 = Math.ceil((bottom + EDGE_GUARD) / step)
    if (
      x0 >= 0 &&
      z0 >= 0 &&
      x1 < stride &&
      z1 * stride < solidSat.length &&
      cellSum(solidSat, stride, x0, z0, x1, z1) === (x1 - x0) * (z1 - z0)
    )
      return true
    const ix = Math.floor(left / step) + 1,
      iz = Math.floor(top / step) + 1
    const ir = Math.ceil(right / step) - 1,
      ib = Math.ceil(bottom / step) - 1
    if (ix < ir && iz < ib && cellSum(anySat, stride, ix, iz, ir, ib) < (ir - ix) * (ib - iz))
      return false
    // Also reject small footprints wholly inside a void.
    if (
      !cellSum(
        anySat,
        stride,
        Math.floor(left / step),
        Math.floor(top / step),
        Math.ceil(right / step),
        Math.ceil(bottom / step),
      )
    )
      return false
  }
  const rect = rectangle(x, z, r, b)
  // All four corners can be inside while an atrium notch or a hole cuts the middle.
  if (
    !rectangular &&
    (!polygonContainsPolygon(plate.polygon, rect) || polygonsIntersect(plate.polygon, rect))
  )
    return false
  for (const hole of plate.holes ?? []) {
    const extent = ringExtent(hole)
    const { min, max } = extent.box
    if (
      max.x >= x &&
      max.y >= z &&
      min.x <= r &&
      min.y <= b &&
      (extent.rectangular || polygonsOverlap(hole, rect))
    )
      return false
  }
  return true
}
