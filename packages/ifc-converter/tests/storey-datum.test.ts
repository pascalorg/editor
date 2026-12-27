import { describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getLevelElevations, type LevelNode } from '@pascal-app/core'
import { convertIfcToPascal } from '../src'
import { buildIfcExport } from '../src/export'
import { IfcBuilder } from './ifc-builder'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const MM = 3

async function importFixture(elevation: number) {
  const builder = new IfcBuilder({ elevation })
  builder.rectangleProfileWall({ start: [0, 0], end: [5, 0], thickness: 0.2 })
  const scene = await convertIfcToPascal(new TextEncoder().encode(builder.toString()), undefined, {
    wasmPath,
    simplify: false,
  })
  const levels = Object.values(scene.nodes).filter(
    (node): node is LevelNode => node.type === 'level',
  )
  expect(levels.length).toBe(1)
  return { scene, level: levels[0]! }
}

// A storey that sits below the datum is a storey, not a stack starting at 0:
// the IFC elevation has to survive the import, otherwise the whole building
// moves up by the depth of its basement on the way back out.
describe('storey datum', () => {
  test('a storey at a negative elevation keeps it as baseElevation', async () => {
    const { level } = await importFixture(-3)

    expect(level.baseElevation).toBeCloseTo(-3, MM)
    expect(Number(level.metadata?.elevation)).toBeCloseTo(-3, MM)
  })

  test('a storey placed relative to itself still imports', async () => {
    const text = new IfcBuilder({ elevation: 3 })
      .toString()
      .replace('#32=IFCLOCALPLACEMENT(#22,', '#32=IFCLOCALPLACEMENT(#32,')
    const scene = await convertIfcToPascal(new TextEncoder().encode(text), undefined, { wasmPath })
    const level = Object.values(scene.nodes).find((node) => node.type === 'level')
    expect(level).toMatchObject({ baseElevation: 3 })
  })

  test('the level stack starts at the IFC datum, not at zero', async () => {
    const { scene, level } = await importFixture(-3)

    const stacked = getLevelElevations(scene.nodes as never).get(level.id)
    expect(stacked?.baseY).toBeCloseTo(-3, MM)
  })

  test('the re-exported storey keeps the elevation it was imported with', async () => {
    const { scene } = await importFixture(-3)

    const ifc = buildIfcExport({
      nodes: scene.nodes,
      timestamp: new Date(Date.UTC(2026, 0, 1)),
    })
    const text = typeof ifc === 'string' ? ifc : ifc.ifc
    const storeys = text.split('\n').filter((line) => line.includes('IFCBUILDINGSTOREY'))
    expect(storeys.length).toBe(1)
    // Last attribute of IfcBuildingStorey is Elevation.
    const elevation = Number(storeys[0]!.match(/,(-?\d+(?:\.\d*)?)\);/)![1])
    expect(elevation).toBeCloseTo(-3, MM)
  })
})
