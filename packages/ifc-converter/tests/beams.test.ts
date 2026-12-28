import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AnyNode,
  BlockTopology,
  beamPlan,
  blockUndirectedEdgeKey,
  isGeneralElement,
  isNativeBeam,
} from '@pascal-app/core'
import * as WebIFC from 'web-ifc'
import { convertIfcToPascal, type PascalSceneGraph } from '../src'

const fixture = new URL('./fixtures/beams.ifc', import.meta.url)
const duplex = new URL(
  '../../../apps/ifc-converter/public/test-ifc-files/01-duplex.ifc',
  import.meta.url,
)
const originalSetWasmPath = WebIFC.IfcAPI.prototype.SetWasmPath
const originalGetLineIDsWithType = WebIFC.IfcAPI.prototype.GetLineIDsWithType

function beams(graph: PascalSceneGraph) {
  return Object.values(graph.nodes).filter(
    (node) => node.type === 'beam' && String(node.metadata.ifcType).startsWith('IFCBEAM'),
  )
}

type Member = ReturnType<typeof beams>[number]
// Independently reconstruct the solid of a native prism or decode a fallback's
// indexed triangles. The same topology, volume and bounds checks apply to both.
function geometry(node: Member) {
  const topology: BlockTopology = { vertices: [], edges: [], faces: [] }
  const edges = new Set<string>()
  const point = (p: number[]) =>
    topology.vertices.push({
      id: 'v' + topology.vertices.length,
      position: p as [number, number, number],
    })
  const face = (ids: number[]) => {
    const vertexIds = ids.map((id) => 'v' + id)
    topology.faces.push({ id: 'f' + topology.faces.length, vertexIds, materialSlot: 'body' })
    for (let i = 0; i < 3; i++) {
      const a = vertexIds[i]!,
        b = vertexIds[(i + 1) % 3]!,
        key = blockUndirectedEdgeKey(a, b)
      if (!edges.has(key))
        topology.edges.push({ id: 'e' + topology.edges.length, vertexIds: [a, b] })
      edges.add(key)
    }
  }
  if (isNativeBeam(node)) {
    const [dx, dz] = beamPlan(node).direction
    for (const y of [node.topElevation! - node.depth, node.topElevation!]) {
      for (const [end, side] of [
        [node.start, -1],
        [node.end, -1],
        [node.end, 1],
        [node.start, 1],
      ] as const)
        point([end[0] - (side * dz * node.width) / 2, y, end[1] + (side * dx * node.width) / 2])
    }
    for (const [a, b, c, d] of [
      [0, 1, 2, 3],
      [4, 7, 6, 5],
      [0, 4, 5, 1],
      [1, 5, 6, 2],
      [2, 6, 7, 3],
      [3, 7, 4, 0],
    ] as const) {
      face([a, b, c])
      face([a, c, d])
    }
    return { topology, position: [0, 0, 0] }
  }
  if (!isGeneralElement(node) || node.shapeSource?.kind !== 'mesh')
    throw Error('Missing beam solid')
  for (const part of node.shapeSource.plainGeometry.parts) {
    const base = topology.vertices.length
    for (let i = 0; i < part.positions.length; i += 3) point(part.positions.slice(i, i + 3))
    const indices = part.indices!
    for (let i = 0; i < indices.length; i += 3)
      face(indices.slice(i, i + 3).map((index) => index + base))
  }
  return { topology, position: node.position }
}

function bounds(node: Member) {
  const { topology, position } = geometry(node)
  const points = topology.vertices.map((vertex) =>
    vertex.position.map((value, axis) => value + position[axis]!),
  )
  return [
    [0, 1, 2].map((axis) => Math.min(...points.map((point) => point[axis]!))),
    [0, 1, 2].map((axis) => Math.max(...points.map((point) => point[axis]!))),
  ]
}

function signedVolume(node: Member) {
  const { topology } = geometry(node)
  const vertices = new Map(topology.vertices.map((vertex) => [vertex.id, vertex.position]))
  return topology.faces.reduce((volume, face) => {
    const [a, b, c] = face.vertexIds.map((id) => vertices.get(id)!)
    return (
      volume +
      (a![0] * (b![1] * c![2] - b![2] * c![1]) +
        a![1] * (b![2] * c![0] - b![0] * c![2]) +
        a![2] * (b![0] * c![1] - b![1] * c![0])) /
        6
    )
  }, 0)
}

function expectBounds(node: Member, expected: number[][]) {
  const actual = bounds(node)
  for (let side = 0; side < 2; side++) {
    for (let axis = 0; axis < 3; axis++) {
      expect(actual[side]![axis]).toBeCloseTo(expected[side]![axis]!, 5)
    }
  }
}

function assertAttached(graph: PascalSceneGraph, node: Member) {
  const parent = node.parentId ? graph.nodes[node.parentId] : undefined
  expect(parent?.type).toBe('level')
  expect(node.metadata.levelId).toBe(parent?.id)
  if (parent && 'children' in parent) {
    expect(parent.children.filter((id) => id === node.id)).toHaveLength(1)
  }
  expect(BlockTopology.safeParse(geometry(node).topology).success).toBe(true)
  expect(AnyNode.parse(JSON.parse(JSON.stringify(node)))).toEqual(node)
  expect(node.supportedBy?.nodeId).toBe('ground')
  if (isNativeBeam(node)) expect(node.supportSlabId).toBe('ground')
}

describe('IFC beam import', () => {
  const spies: { mockRestore: () => void }[] = []

  beforeEach(() => {
    const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`
    spies.push(
      spyOn(WebIFC.IfcAPI.prototype, 'SetWasmPath').mockImplementation(function (
        this: WebIFC.IfcAPI,
      ) {
        originalSetWasmPath.call(this, wasmPath, true)
      }),
    )
  })

  afterEach(() => {
    for (const spy of spies.splice(0).reverse()) spy.mockRestore()
  })

  for (const simplify of [false, true]) {
    it(`preserves all eight duplex I-beams with simplify=${simplify}`, async () => {
      const graph = await convertIfcToPascal(await Bun.file(duplex).bytes(), undefined, {
        simplify,
      })
      const imported = beams(graph)
      expect(imported.map((node) => node.metadata.expressID).sort()).toEqual([
        28785, 28839, 28883, 28927, 28971, 29015, 29059, 29103,
      ])
      for (const node of imported) {
        assertAttached(graph, node)
        expect(geometry(node).topology.faces.length).toBeGreaterThan(12)
        expect(signedVolume(node)).toBeGreaterThan(0)
      }
      const first = imported.find((node) => node.metadata.expressID === 28785)!
      const level = graph.nodes[first.parentId!]
      const elevation = Number(level?.metadata.elevation)
      expectBounds(first, [
        [4.2985, 2.797 - elevation, 10],
        [4.5015, 3.1 - elevation, 17.4213],
      ])
      expect(first.metadata.globalId).toBe('2OrWItJ6zAwBNp0OUxK_l8')
      expect(first.metadata.material).toBe('Metal - Steel - 345 MPa')
    })
  }

  for (const swapYZ of [true, false]) {
    it(`converts millimeters, nested placements, slopes and storey offsets with swapYZ=${swapYZ}`, async () => {
      const graph = await convertIfcToPascal(await Bun.file(fixture).bytes(), undefined, { swapYZ })
      const imported = beams(graph)
      expect(imported).toHaveLength(2)
      const horizontal = imported.find((node) => node.metadata.expressID === 100)!
      const sloped = imported.find((node) => node.metadata.expressID === 130)!
      expect(isNativeBeam(horizontal)).toBe(swapYZ)
      expect(sloped.shapeSource?.kind).toBe('mesh')
      // Expected bounds in IFC axes [X, Y (north), Z (up)], relative to the site.
      // The default preset maps them to Pascal [x, y, z] = [X, Z, -Y].
      const toPascal = (bounds: number[][]) =>
        swapYZ
          ? [
              [bounds[0]![0]!, bounds[0]![2]!, -bounds[1]![1]!],
              [bounds[1]![0]!, bounds[1]![2]!, -bounds[0]![1]!],
            ]
          : bounds
      expectBounds(
        horizontal,
        toPascal([
          [7.8, 21, 2.35],
          [8.2, 25, 2.65],
        ]),
      )
      // A mesh without normals is refused by whatever draws or exports it.
      if (!isGeneralElement(sloped) || sloped.shapeSource?.kind !== 'mesh') throw Error('No mesh')
      for (const { positions, normals } of sloped.shapeSource.plainGeometry.parts) {
        expect(normals).toHaveLength(positions.length)
        const middle = [0, 1, 2].map(
          (axis) =>
            positions.filter((_, i) => i % 3 === axis).reduce((sum, value) => sum + value) /
            (positions.length / 3),
        )
        for (let i = 0; i < positions.length; i += 3)
          expect(
            [0, 1, 2].reduce(
              (sum, axis) => sum + (positions[i + axis]! - middle[axis]!) * normals[i + axis]!,
              0,
            ),
          ).toBeGreaterThan(0)
      }
      const halfDepth = 0.15 / Math.SQRT2
      const rise = 4 / Math.SQRT2
      expectBounds(
        sloped,
        toPascal([
          [7.8, 23 - halfDepth, 2.5 - halfDepth],
          [8.2, 23 + rise + halfDepth, 2.5 + rise + halfDepth],
        ]),
      )
      expect(sloped.metadata.ifcType).toBe('IFCBEAMSTANDARDCASE')
      expect(horizontal.name).toBe('Horizontal beam')
      expect(horizontal.metadata.properties).toEqual({ Pset_BeamCommon: { Reference: 'B1' } })
      for (const node of imported) {
        assertAttached(graph, node)
        expect(node.metadata.material).toBe('Steel')
        expect(signedVolume(node)).toBeCloseTo(0.4 * 0.3 * 4, 5)
      }
    })
  }

  it('emits each beam once when type queries return repeated IDs', async () => {
    spies.push(
      spyOn(WebIFC.IfcAPI.prototype, 'GetLineIDsWithType').mockImplementation(function (
        this: WebIFC.IfcAPI,
        modelID,
        type,
        inherited,
      ) {
        const ids = originalGetLineIDsWithType.call(this, modelID, type, inherited)
        if (type !== WebIFC.IFCBEAM && type !== WebIFC.IFCBEAMSTANDARDCASE) return ids
        const repeated = Array.from({ length: ids.size() * 2 }, (_, i) => ids.get(i % ids.size()))
        return {
          size: () => repeated.length,
          get: (i: number) => repeated[i]!,
          [Symbol.iterator]: () => repeated.values(),
        }
      }),
    )
    const graph = await convertIfcToPascal(await Bun.file(fixture).bytes(), undefined, {
      simplify: false,
    })
    expect(beams(graph)).toHaveLength(2)
    for (const node of beams(graph)) assertAttached(graph, node)
  })

  it('preserves all placed parts of a mapped representation', async () => {
    const source = await Bun.file(fixture).text()
    const mapped = source.replace('#92,#97,', '#92,#309,').replace(
      'ENDSEC;\nEND-ISO',
      `
#300=IFCREPRESENTATIONMAP(#6,#96);
#301=IFCCARTESIANPOINT((1000.,0.,0.));
#302=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#4,#5,#301,1.,#3);
#303=IFCMAPPEDITEM(#300,#302);
#304=IFCCARTESIANPOINT((6000.,0.,0.));
#305=IFCCARTESIANTRANSFORMATIONOPERATOR3D(#4,#5,#304,1.,#3);
#306=IFCMAPPEDITEM(#300,#305);
#308=IFCSHAPEREPRESENTATION(#8,'Body','MappedRepresentation',(#303,#306));
#309=IFCPRODUCTDEFINITIONSHAPE($,$,(#308));
ENDSEC;
END-ISO`,
    )
    const graph = await convertIfcToPascal(new TextEncoder().encode(mapped))
    const node = beams(graph).find((candidate) => candidate.metadata.expressID === 100)!
    assertAttached(graph, node)
    expect(geometry(node).topology.faces).toHaveLength(24)
    expectBounds(node, [
      [7.8, 2.35, -31],
      [8.2, 2.65, -22],
    ])
    expect(signedVolume(node)).toBeCloseTo(2 * 0.4 * 0.3 * 4, 5)
  })

  it('retains uncontained beams as reachable roots', async () => {
    const source = (await Bun.file(fixture).text()).replace(/^#42=.*\n/m, '')
    const graph = await convertIfcToPascal(new TextEncoder().encode(source))
    const node = beams(graph).find((candidate) => candidate.metadata.expressID === 100)!
    expect(node.parentId).toBeNull()
    expect(graph.rootNodeIds).toContain(node.id)
    expectBounds(node, [
      [7.8, 8.35, -25],
      [8.2, 8.65, -21],
    ])
  })

  it('reports a missing representation and continues importing other beams', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    spies.push(warn)
    const data = (await Bun.file(fixture).text()).replace('#92,#97,', '#92,$,')
    const graph = await convertIfcToPascal(new TextEncoder().encode(data))
    expect(beams(graph).map((node) => node.metadata.expressID)).toEqual([130])
    expect(warn.mock.calls.some(([message]) => String(message).includes('beam #100'))).toBe(true)
  })
})
