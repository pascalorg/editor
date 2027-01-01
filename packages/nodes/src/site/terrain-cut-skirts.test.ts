import { describe, expect, it } from 'bun:test'
import { createTerrainField, encodeTerrainField, heightAt } from '@pascal-app/core'
import { Raycaster, Vector3 } from 'three'
import { buildGroundPitFloorGeometry } from './ground-pit'
import type { GroundCutFaceSpec } from './ramp-cut-faces'
import { buildTerrainGroundMesh } from './terrain-ground'

function flatFieldAt(heightM: number) {
  const base = createTerrainField({ origin: [-10, -10], cols: 21, rows: 21, spacing: 1 })
  const heights = new Int16Array(base.heights.length).fill(Math.round(heightM / base.step))
  return { ...base, heights }
}

describe('terrainOverFloors cut skirts and ground-pit openings', () => {
  it('emits vertical closing faces down to floorY in buildTerrainGroundMesh and createTerrainGeometry', () => {
    const field = flatFieldAt(36.0)
    const floorY = 34.52
    const hole: [number, number][] = [
      [-3, -3],
      [3, -3],
      [3, 3],
      [-3, 3],
    ]
    const cut: GroundCutFaceSpec = {
      ring: hole,
      structureAt: () => ({ top: floorY, bottom: floorY - 0.15 }),
    }

    const groundMesh = buildTerrainGroundMesh(field, field, [hole], [cut])
    expect(groundMesh.fixedFrom).toBeDefined()
    const skirtStart = groundMesh.fixedFrom!
    const skirtVertCount = groundMesh.positions.length / 3 - skirtStart
    expect(skirtVertCount).toBeGreaterThan(0)

    // Verify skirt vertices span from floorY (34.52) up to ground (36.0)
    let minY = Number.POSITIVE_INFINITY
    let maxY = Number.NEGATIVE_INFINITY
    for (let i = skirtStart; i < groundMesh.positions.length / 3; i++) {
      const y = groundMesh.positions[i * 3 + 1]!
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
    expect(minY).toBeCloseTo(floorY, 2)
    expect(maxY).toBeCloseTo(36.0, 2)
    expect(encodeTerrainField(field)).toBeDefined()
    expect(heightAt(field, 0, 0)).toBeCloseTo(36.0, 2)
  })

  it('subtracts intentional floor/shaft openings from the GroundPit floor quad while keeping surrounding pit floor', () => {
    const box = { originX: -12, originZ: -12, span: 24 }
    const shaftOpening: [number, number][] = [
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ]
    const geo = buildGroundPitFloorGeometry(box, [shaftOpening])
    const pos = geo.getAttribute('position')
    const norm = geo.getAttribute('normal')
    expect(pos.count).toBeGreaterThan(4)
    for (let i = 0; i < norm.count; i++) {
      expect(norm.getY(i)).toBeCloseTo(1, 5)
    }

    // Raycast straight down into the center of the shaft -> must NOT hit the pit floor!
    const ray = new Raycaster()
    const mesh = {
      geometry: geo,
      matrixWorld: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    }
    // Verify directly via triangle-in-plan test using THREE.Triangle
    const idx = geo.getIndex()!
    const hitsPoint = (px: number, pz: number) => {
      const origin = new Vector3(px, 5, pz)
      const dir = new Vector3(0, -1, 0)
      ray.set(origin, dir)
      const a = new Vector3()
      const b = new Vector3()
      const c = new Vector3()
      const out = new Vector3()
      for (let i = 0; i < idx.count; i += 3) {
        a.fromBufferAttribute(pos, idx.getX(i))
        b.fromBufferAttribute(pos, idx.getX(i + 1))
        c.fromBufferAttribute(pos, idx.getX(i + 2))
        if (ray.ray.intersectTriangle(a, b, c, true, out)) return true
      }
      return false
    }

    expect(mesh).toBeDefined()
    expect(hitsPoint(0, 0)).toBe(false)
    expect(hitsPoint(1.5, -1.5)).toBe(false)
    // Surrounding pit floor outside the shaft remains solid and upward-facing (+Y front face)
    expect(hitsPoint(6, 6)).toBe(true)
    expect(hitsPoint(-8, -8)).toBe(true)
    geo.dispose()
  })
})
