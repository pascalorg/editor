// @ts-expect-error — bun:test is provided by the Bun runtime; viewer does not
// depend on @types/bun so the import type is unresolved at compile time.
import { describe, expect, test } from 'bun:test'
import {
  calculateLevelMiters,
  MIN_WALL_END_HEIGHT,
  sceneRegistry,
  WallNode,
  wallTopAt,
} from '@pascal-app/core'
import * as THREE from 'three'
import { generateExtrudedWall } from './wall-geometry'

describe('sloped wall top', () => {
  test('follows the slope inside the wall and never drops below the minimum end height', () => {
    // A 2 m wall, read at `x` metres along it.
    const at = (start: number, end: number, x: number) =>
      wallTopAt(
        [
          { t: 0, height: start },
          { t: 1, height: end },
        ],
        x / 2,
        true,
      )
    expect(at(2.5, MIN_WALL_END_HEIGHT, 0)).toBeCloseTo(2.5, 9)
    expect(at(2.5, MIN_WALL_END_HEIGHT, 1)).toBeCloseTo(1.255, 9)
    expect(at(2.5, MIN_WALL_END_HEIGHT, 2)).toBeCloseTo(MIN_WALL_END_HEIGHT, 9)
    expect(at(2.5, MIN_WALL_END_HEIGHT, 2.4)).toBe(MIN_WALL_END_HEIGHT)
    expect(at(0.2, 6.2, -0.5)).toBe(MIN_WALL_END_HEIGHT)
    expect(at(0.2, 6.2, 1)).toBeCloseTo(3.2, 9)
    expect(at(2, 2, -10)).toBe(2)
  })

  test('keeps a mitered corner extended past the low end above the wall base', () => {
    const wall = WallNode.parse({
      id: 'wall_steep-slope-miter',
      start: [0, 0],
      end: [2, 0],
      height: 2.5,
      endHeightOffset: -(2.5 - MIN_WALL_END_HEIGHT),
      thickness: 0.3,
    })
    // An acute corner at the low end pushes one face's miter vertex well past x = 2.
    const neighbour = WallNode.parse({
      id: 'wall_steep-slope-neighbour',
      start: [2, 0],
      end: [0, 0.6],
      height: 2.5,
      thickness: 0.3,
    })
    sceneRegistry.nodes.set(wall.id, new THREE.Mesh())
    try {
      const geometry = generateExtrudedWall(wall, [], calculateLevelMiters([wall, neighbour]))
      const position = geometry.getAttribute('position')
      let maxX = -Infinity
      let minY = Infinity
      for (let i = 0; i < position.count; i++) {
        maxX = Math.max(maxX, position.getX(i))
        minY = Math.min(minY, position.getY(i))
      }
      expect(maxX).toBeGreaterThan(2.1)
      expect(minY).toBeGreaterThanOrEqual(-1e-6)
      geometry.dispose()
    } finally {
      sceneRegistry.nodes.delete(wall.id)
    }
  })
})
