import { describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WallNode } from '@pascal-app/core'
import { convertIfcToPascal } from '../src'
import { IfcBuilder } from './ifc-builder'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const MM = 3

async function wallOf(builder: IfcBuilder) {
  const scene = await convertIfcToPascal(new TextEncoder().encode(builder.toString()), undefined, {
    wasmPath,
    // Keep the fixture's walls as they were imported: the cleanup pass merges
    // and trims ends, which is not what this test measures.
    simplify: false,
  })
  const walls = Object.values(scene.nodes).filter(
    (node): node is WallNode => node.type === 'wall',
  )
  expect(walls.length).toBe(1)
  return walls[0]!
}

// IfcRectangleProfileDef.Position is geometry: the rectangle is centred on its
// own origin and then moved by Position inside the swept area. Reading only
// XDim/YDim puts the wall half its length back along its own axis.
describe('IfcRectangleProfileDef.Position', () => {
  test('a profile positioned at (length/2, 0) keeps the wall on its placement axis', async () => {
    const builder = new IfcBuilder()
    builder.rectangleProfileWall({ start: [0, 0], end: [5, 0], thickness: 0.2 })
    const wall = await wallOf(builder)

    expect(wall.start[0]).toBeCloseTo(0, MM)
    expect(wall.start[1]).toBeCloseTo(0, MM)
    expect(wall.end[0]).toBeCloseTo(5, MM)
    expect(wall.end[1]).toBeCloseTo(0, MM)
    expect(wall.thickness).toBeCloseTo(0.2, MM)
  })

  test('a rotated placement with a positioned profile starts where the placement says', async () => {
    const builder = new IfcBuilder()
    // A 4 m wall running north (+Y), the orientation whose profiles were the
    // ones the importer used to give up on.
    builder.rectangleProfileWall({ start: [2, 1], end: [2, 5], thickness: 0.1 })
    const wall = await wallOf(builder)

    expect(wall.start[0]).toBeCloseTo(2, MM)
    expect(wall.start[1]).toBeCloseTo(-1, MM)
    expect(wall.end[0]).toBeCloseTo(2, MM)
    expect(wall.end[1]).toBeCloseTo(-5, MM)
    expect(wall.thickness).toBeCloseTo(0.1, MM)
  })

  test('a profile positioned off the placement axis moves the wall with it', async () => {
    const builder = new IfcBuilder()
    builder.rectangleProfileWall({
      start: [0, 0],
      end: [4, 0],
      thickness: 0.2,
      profileOffset: [2, 0.5],
    })
    const wall = await wallOf(builder)

    expect(wall.start[0]).toBeCloseTo(0, MM)
    expect(wall.start[1]).toBeCloseTo(-0.5, MM)
    expect(wall.end[0]).toBeCloseTo(4, MM)
    expect(wall.end[1]).toBeCloseTo(-0.5, MM)
    expect(wall.thickness).toBeCloseTo(0.2, MM)
  })
})
