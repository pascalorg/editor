import { heightAt, type TerrainField, type TerrainOverFloorCut } from '@pascal-app/core'
import * as THREE from 'three'

/**
 * Builds non-indexed vertical skirt collider faces closing every exposed `terrainOverFloors` cut
 * rim from the terrain height down to `cut.floorY`, matching the rendered cut skirts so the
 * walkthrough player neither falls through a seam nor clips into hollow ground behind a sunken
 * terrace or walk-out floor.
 */
export function buildFloorCutSkirtColliderGeometry(
  cuts: readonly TerrainOverFloorCut[],
  field: TerrainField,
): THREE.BufferGeometry | null {
  const positions: number[] = []
  const normals: number[] = []

  const signedArea = (ring: readonly (readonly [number, number])[]) => {
    let area = 0
    for (let i = 0; i < ring.length; i++) {
      const [x0, z0] = ring[i]!
      const [x1, z1] = ring[(i + 1) % ring.length]!
      area += x0 * z1 - x1 * z0
    }
    return area / 2
  }

  for (const cut of cuts) {
    const ring = cut.ring
    if (ring.length < 3) continue
    // Positive area in XZ (x right, z down) means interior is on the left of edge (a -> b),
    // so inward normal is (-dz, dx); negative area flips it to (dz, -dx).
    const areaSign = signedArea(ring) >= 0 ? 1 : -1
    for (let i = 0; i < ring.length; i++) {
      const [ax, az] = ring[i]!
      const [bx, bz] = ring[(i + 1) % ring.length]!
      const len = Math.hypot(bx - ax, bz - az)
      if (len < 1e-4) continue
      const gA = heightAt(field, ax, az)
      const gB = heightAt(field, bx, bz)
      if (gA <= cut.floorY + 0.02 && gB <= cut.floorY + 0.02) continue
      // Where the rim meets the buried roof the room goes on under the ground: no face across it.
      if (
        cut.meetsRoof?.(ax, az) &&
        cut.meetsRoof(bx, bz) &&
        cut.meetsRoof((ax + bx) / 2, (az + bz) / 2)
      )
        continue
      const topA = Math.max(gA, cut.floorY)
      const topB = Math.max(gB, cut.floorY)
      const nx = (areaSign * -(bz - az)) / len
      const nz = (areaSign * (bx - ax)) / len

      const p0: [number, number, number] = [ax, topA, az]
      const p1: [number, number, number] = [bx, topB, bz]
      const p2: [number, number, number] = [bx, cut.floorY, bz]
      const p3: [number, number, number] = [ax, cut.floorY, az]

      // Choose triangle winding so (p1-p0) x (p3-p0) aligns with inward normal (nx, 0, nz).
      const ux = p1[0] - p0[0],
        uy = p1[1] - p0[1],
        uz = p1[2] - p0[2]
      const vx = p3[0] - p0[0],
        vy = p3[1] - p0[1],
        vz = p3[2] - p0[2]
      const cx = uy * vz - uz * vy
      const cz = ux * vy - uy * vx
      const flip = cx * nx + cz * nz < 0

      const pushTri = (
        a: [number, number, number],
        b: [number, number, number],
        c: [number, number, number],
      ) => {
        const verts = flip ? [a, c, b] : [a, b, c]
        for (const v of verts) {
          positions.push(v[0], v[1], v[2])
          normals.push(nx, 0, nz)
        }
      }
      pushTri(p0, p1, p2)
      pushTri(p0, p2, p3)
    }
  }

  if (positions.length === 0) return null
  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3))
  geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(normals), 3))
  return geometry
}
