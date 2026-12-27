import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BuildingNode, CeilingNode, FloorOpeningNode, LevelNode, SlabNode } from '@pascal-app/core'
import { convertIfcToPascal } from '../src'
import { exportSceneToIfc } from '../src/export'
import { expectWellFormedStep } from './export-step-check'

const wasmPath = dirname(fileURLToPath(import.meta.resolve('web-ifc'))) + '/'
test('one editable shaft voids three separate products and preserves an unrelated hole', async () => {
  const building = BuildingNode.parse({})
  const level = (n: number) => LevelNode.parse({ parentId: building.id, level: n, height: 3 })
  const base = level(0),
    top = level(1)
  const ring = [
    [1, 1],
    [2, 1],
    [2, 2],
    [1, 2],
  ]
  const bind = (target: string) => ({ target, feature: 'elevation', offset: 0 })
  const shaft = FloorOpeningNode.parse({
    parentId: base.id,
    polygon: ring,
    base: bind(base.id),
    top: bind(top.id),
  })
  const shared = {
    polygon: [
      [0, 0],
      [5, 0],
      [5, 5],
      [0, 5],
    ],
    holes: [ring],
    holeMetadata: [{ source: 'floor-opening', openingId: shaft.id }],
  }
  const ceiling = CeilingNode.parse({ ...shared, parentId: base.id, height: 2.7 })
  const floor = SlabNode.parse({ ...shared, parentId: top.id })
  const deck = SlabNode.parse({
    ...shared,
    parentId: top.id,
    elevation: 0.2,
    holes: [
      ring,
      [
        [3, 3],
        [4, 3],
        [4, 4],
        [3, 4],
      ],
    ],
    holeMetadata: [...shared.holeMetadata, { source: 'manual' }],
  })
  const nodes = Object.fromEntries(
    [building, base, top, shaft, ceiling, floor, deck].map((n) => [n.id, n]),
  )
  const ifc = exportSceneToIfc({ nodes })
  expectWellFormedStep(ifc)
  expect(ifc.match(/=IFCRELVOIDSELEMENT\(/g) ?? []).toHaveLength(4)
  expect(ifc.match(/=IFCOPENINGELEMENT\(/g) ?? []).toHaveLength(4)
  const converted = await convertIfcToPascal(new TextEncoder().encode(ifc), undefined, {
    wasmPath,
    simplify: false,
  })
  expect(converted.nodes[shaft.id]).toMatchObject({
    base: shaft.base,
    top: shaft.top,
    polygon: ring,
  })
  for (const host of [floor, ceiling, deck]) {
    const imported = converted.nodes[host.id] as SlabNode
    expect(imported.holes).toHaveLength(host.holes.length)
    expect(imported.holeMetadata.filter((h) => h.openingId === shaft.id)).toHaveLength(1)
  }

  const plates = { ...nodes }
  delete plates[ceiling.id]
  const single = await convertIfcToPascal(
    new TextEncoder().encode(exportSceneToIfc({ nodes: plates })),
    undefined,
    { wasmPath, simplify: false },
  )
  expect(single.nodes[shaft.id]).toMatchObject({ base: shaft.base, top: shaft.top, polygon: ring })
})
