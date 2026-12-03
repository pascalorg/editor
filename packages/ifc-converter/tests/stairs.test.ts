import { describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { StairNode, StairSegmentNode } from '@pascal-app/core'
import { convertIfcToPascalWithReport } from '../src'
import { IfcBuilder } from './ifc-builder'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
const MM = 3

async function importStairs(builder: IfcBuilder) {
  return convertIfcToPascalWithReport(new TextEncoder().encode(builder.toString()), undefined, {
    wasmPath,
    simplify: false,
  })
}

// IfcStair used to be in no converter and in no fallback: the stair, its
// geometry and its step counts disappeared while the report still said nothing
// was skipped.
describe('IfcStair', () => {
  test('imports as a parametric stair with its rise, steps and a flight', async () => {
    const builder = new IfcBuilder()
    builder.stair({ at: [2, 1], width: 1.2, run: 4.2, rise: 2.9, risers: 16, treads: 15 })
    const { scene, report } = await importStairs(builder)

    const stairs = Object.values(scene.nodes).filter(
      (node): node is StairNode => node.type === 'stair',
    )
    expect(stairs.length).toBe(1)
    // The empty flight is the converted stair's steps, not a lost element.
    expect(report.unconverted).toEqual([])
    const stair = stairs[0]!
    expect(stair.stairType).toBe('straight')
    expect(stair.totalRise).toBeCloseTo(2.9, MM)
    // Pascal counts risers: 16 of them, the last arriving flush with the floor.
    expect(stair.stepCount).toBe(16)
    expect(stair.width).toBeCloseTo(1.2, 2)

    const segments = stair.children
      .map((id) => scene.nodes[id])
      .filter((node): node is StairSegmentNode => node?.type === 'stair-segment')
    expect(segments.length).toBe(1)
    const segment = segments[0]!
    expect(segment.stepCount).toBe(16)
    expect(segment.height).toBeCloseTo(2.9, MM)
    // The first tread stands one source riser (2.9 / 16) up, one source going (4.2 / 15) in.
    expect(segment.height / segment.stepCount).toBeCloseTo(0.18125, MM)
    expect(segment.length / segment.stepCount).toBeCloseTo(0.28, MM)
  })

  test('a stair whose flights carry no geometry is still imported, not dropped', async () => {
    const builder = new IfcBuilder()
    // The stair's own body is authored; the flight is empty, which is how many
    // exporters write it.
    builder.stair({ at: [0, 0], risers: 17, treads: 16, rise: 3 })
    const { scene } = await importStairs(builder)

    expect(Object.values(scene.nodes).filter((node) => node.type === 'stair').length).toBe(1)
  })

  test('a stair with no geometry at all is reported instead of vanishing', async () => {
    const builder = new IfcBuilder()
    builder.stair({ at: [0, 0], withBody: false })
    const { scene, report } = await importStairs(builder)

    const stairs = Object.values(scene.nodes).filter((node) => node.type === 'stair')
    const reported = report.unconverted.filter((entry) => entry.ifcType.startsWith('IFCSTAIR'))
    // Either it converts from its own step attributes, or the conversion says
    // it did not — but it never disappears without a trace.
    expect(stairs.length + reported.length).toBeGreaterThan(0)
    if (stairs.length === 0) expect(report.unconverted.length).toBeGreaterThan(0)
  })

  test('the stair starts at its lower end, whichever way the treads climb', async () => {
    const importStart = async (descending: boolean) => {
      const builder = new IfcBuilder()
      builder.stair({ at: [2, 1], width: 1.2, run: 4.2, rise: 2.9, risers: 16, descending })
      const { scene } = await importStairs(builder)
      const stair = Object.values(scene.nodes).find(
        (node): node is StairNode => node.type === 'stair',
      )
      expect(stair).toBeDefined()
      return stair!
    }
    // Same placement and plan bounds; only the tread elevations are reversed.
    // IFC y runs to Pascal -z, so the run spans z = -1 .. -5.2.
    const up = await importStart(false)
    expect(up.position[0]).toBeCloseTo(2.6, MM)
    expect(up.position[2]).toBeCloseTo(-1, MM)
    expect(Math.cos(up.rotation)).toBeCloseTo(-1, MM)

    const down = await importStart(true)
    expect(down.position[0]).toBeCloseTo(2.6, MM)
    expect(down.position[2]).toBeCloseTo(-5.2, MM)
    expect(Math.cos(down.rotation)).toBeCloseTo(1, MM)
  })

  test('a body that does not say which end it climbs from keeps its mesh', async () => {
    const builder = new IfcBuilder()
    builder.stair({ at: [0, 0], flatBody: true })
    const { scene } = await importStairs(builder)

    expect(Object.values(scene.nodes).filter((node) => node.type === 'stair')).toEqual([])
    const meshes = Object.values(scene.nodes).filter((node) => node.type === 'imported-mesh')
    expect(meshes.map((node) => node.metadata?.ifcType)).toEqual(['IFCSTAIR'])
  })

  test('a switchback keeps each flight as its own mesh instead of one summed segment', async () => {
    const builder = new IfcBuilder()
    builder.switchbackStair()
    const { scene, report } = await importStairs(builder)

    expect(Object.values(scene.nodes).filter((node) => node.type === 'stair')).toEqual([])
    const flights = Object.values(scene.nodes).filter(
      (node) => node.type === 'imported-mesh' && node.metadata?.ifcType === 'IFCSTAIRFLIGHT',
    )
    expect(flights.length).toBe(2)
    // The body-less stair is represented by its flights, not lost.
    expect(report.unconverted).toEqual([])
  })

  test('a flight that carries the body is measured in its own frame', async () => {
    const builder = new IfcBuilder()
    builder.stair({ at: [0, 0], width: 1.2, run: 4.2, rise: 2.9, flightRotation: Math.PI / 6 })
    const { scene } = await importStairs(builder)

    const stair = Object.values(scene.nodes).find(
      (node): node is StairNode => node.type === 'stair',
    )
    expect(stair).toBeDefined()
    expect(stair!.width).toBeCloseTo(1.2, MM)
    // Up the flight's local +y: IFC (-sin 30°, cos 30°), Pascal (x, -y).
    expect(Math.sin(stair!.rotation)).toBeCloseTo(-0.5, MM)
    expect(Math.cos(stair!.rotation)).toBeCloseTo(-Math.sqrt(3) / 2, MM)
    expect(stair!.position[0]).toBeCloseTo(0.6 * Math.cos(Math.PI / 6), MM)
    expect(stair!.position[2]).toBeCloseTo(-0.6 * Math.sin(Math.PI / 6), MM)
  })

  test('a body that is not square to its frame keeps its mesh', async () => {
    const builder = new IfcBuilder()
    builder.stair({ at: [0, 0], bodyRotation: Math.PI / 6 })
    const { scene } = await importStairs(builder)

    expect(Object.values(scene.nodes).filter((node) => node.type === 'stair')).toEqual([])
    const meshes = Object.values(scene.nodes).filter((node) => node.type === 'imported-mesh')
    expect(meshes.map((node) => node.metadata?.ifcType)).toEqual(['IFCSTAIR'])
  })

  test('a curved or spiral stair keeps its mesh until its arc can be fitted', async () => {
    for (const predefinedType of ['CURVED_RUN_STAIR', 'SPIRAL_STAIR']) {
      const builder = new IfcBuilder()
      builder.stair({ at: [0, 0], predefinedType })
      const { scene } = await importStairs(builder)

      expect(Object.values(scene.nodes).filter((node) => node.type === 'stair')).toEqual([])
      const meshes = Object.values(scene.nodes).filter((node) => node.type === 'imported-mesh')
      expect(meshes.map((node) => node.metadata?.ifcType)).toEqual(['IFCSTAIR'])
    }
  })

  test('the Z-up preset keeps the stair mesh rather than misread its axes', async () => {
    const builder = new IfcBuilder()
    builder.stair({ at: [0, 0] })
    const { scene } = await convertIfcToPascalWithReport(
      new TextEncoder().encode(builder.toString()),
      undefined,
      { wasmPath, simplify: false, swapYZ: false },
    )

    expect(Object.values(scene.nodes).filter((node) => node.type === 'stair')).toEqual([])
    const meshes = Object.values(scene.nodes).filter((node) => node.type === 'imported-mesh')
    expect(meshes.map((node) => node.metadata?.ifcType)).toEqual(['IFCSTAIR'])
  })
})
