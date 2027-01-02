import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DoorNode, WallNode, WindowNode } from '@pascal-app/core'
import { convertIfcToPascal } from '../src'
import { IfcBuilder } from './ifc-builder'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`

type Fill = { kind: 'IFCDOOR' | 'IFCWINDOW'; openingShape?: boolean; openingLow?: number }

/** A 6 m wall with one 1.2 m wide opening whose placement is the opening's corner, 2 m along. */
async function importFill({ kind, openingShape = true, openingLow = 0 }: Fill) {
  const b = new IfcBuilder()
  const box = (x: number, width: number, depth: number, height: number, low = 0) => {
    const profile = b.entity(`IFCRECTANGLEPROFILEDEF(.AREA.,$,$,${width},${depth})`)
    const point = b.entity(`IFCCARTESIANPOINT((${x},0.,${low}))`)
    const axis = b.entity(`IFCAXIS2PLACEMENT3D(#${point},$,$)`)
    const solid = b.entity(`IFCEXTRUDEDAREASOLID(#${profile},#${axis},#3,${height})`)
    const body = b.entity(`IFCSHAPEREPRESENTATION(#8,'Body','SweptSolid',(#${solid}))`)
    return `#${b.entity(`IFCPRODUCTDEFINITIONSHAPE($,$,(#${body}))`)}`
  }
  const wall = b.entity(
    `IFCWALL('0000000000000000000080',$,'Wall',$,$,#32,${box(3, 6, 0.2, 3)},$,$)`,
  )
  const corner = b.entity(`IFCCARTESIANPOINT((2.,0.,${kind === 'IFCDOOR' ? '0.' : '0.9'}))`)
  const axis = b.entity(`IFCAXIS2PLACEMENT3D(#${corner},$,$)`)
  const place = b.entity(`IFCLOCALPLACEMENT(#32,#${axis})`)
  const shape = openingShape ? box(0.6, 1.2, 0.4, 1.1, openingLow) : '$'
  const opening = b.entity(
    `IFCOPENINGELEMENT('0000000000000000000081',$,$,$,$,#${place},${shape},$,$)`,
  )
  const fill = b.entity(
    `${kind}('0000000000000000000082',$,'Fill',$,$,#${place},${box(0.6, 1.2, 0.1, 1.1)},$,1.1,1.2,$,$,$)`,
  )
  b.entity(`IFCRELVOIDSELEMENT('0000000000000000000083',$,$,$,#${wall},#${opening})`)
  b.entity(`IFCRELFILLSELEMENT('0000000000000000000084',$,$,$,#${opening},#${fill})`)
  b.entity(
    `IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000085',$,$,$,(#${wall},#${fill}),#33)`,
  )
  const scene = await convertIfcToPascal(new TextEncoder().encode(b.toString()), undefined, {
    wasmPath,
  })
  const nodes = Object.values(scene.nodes)
  const node = nodes.find((n) => n.metadata?.ifcType === kind) as DoorNode | WindowNode
  const host = nodes.find((n) => n.id === node.wallId) as WallNode
  const length = Math.hypot(host.end[0] - host.start[0], host.end[1] - host.start[1])
  const forward = host.end[0] > host.start[0]
  return { along: forward ? node.position[0] : length - node.position[0], height: node.position[1] }
}

test('a window placed by its corner is centred on its opening', async () => {
  const { along, height } = await importFill({ kind: 'IFCWINDOW' })
  expect(along).toBeCloseTo(2.6, 2)
  expect(height).toBeCloseTo(0.9 + 1.1 / 2, 2)
})

test('a door placed by its corner is centred on its opening', async () => {
  const { along, height } = await importFill({ kind: 'IFCDOOR' })
  expect(along).toBeCloseTo(2.6, 2)
  expect(height).toBeCloseTo(1.1 / 2, 2)
})

test('the sill is the bottom of the opening, not its reference point', async () => {
  const { height } = await importFill({ kind: 'IFCWINDOW', openingLow: 0.3 })
  expect(height).toBeCloseTo(0.9 + 0.3 + 1.1 / 2, 2)
})

test('an opening without a shape keeps its placement', async () => {
  const { along, height } = await importFill({ kind: 'IFCWINDOW', openingShape: false })
  expect(along).toBeCloseTo(2, 2)
  expect(height).toBeCloseTo(0.9 + 1.1 / 2, 2)
})

test('the doors and windows of the duplex sample sit in their openings', async () => {
  const sample = new URL(
    '../../../apps/ifc-converter/public/test-ifc-files/01-duplex.ifc',
    import.meta.url,
  )
  const scene = await convertIfcToPascal(await Bun.file(sample).bytes(), undefined, {
    wasmPath,
    simplify: false,
  })
  const place = (globalId: string) => {
    const node = Object.values(scene.nodes).find((n) => n.metadata?.globalId === globalId)
    return (node as DoorNode | WindowNode).position
  }
  // Measured from the openings' own geometry with IfcOpenShell.
  expect(place('1hOSvn6df7F8_7GcBWlR72')[0]).toBeCloseTo(5.965, 2)
  expect(place('1hOSvn6df7F8_7GcBWlRH8')[0]).toBeCloseTo(15.761, 2)
})
