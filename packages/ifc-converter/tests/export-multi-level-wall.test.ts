import { expect, test } from 'bun:test'
import { multiLevelWallFixture } from '../../../fixtures/multi-level-wall'
import { buildIfcExport } from '../src/export'
import { expectWellFormedStep } from './export-step-check'

for (const parapet of [false, true])
  test(`IFC references each crossed storey with base containment: ${parapet ? 'parapet' : 'level 1 to 3'}`, () => {
    const { doc, walls, levels } = multiLevelWallFixture()
    if (parapet)
      doc.transact({ origin: 'local', history: 'record' }, (tx) => {
        for (const wall of walls)
          tx.updateNode(wall.id, {
            top: { target: levels[1]!.id, feature: 'elevation', offset: 1.1 },
          })
      })
    const { ifc } = buildIfcExport({ nodes: doc.snapshot().nodes })
    const entities = expectWellFormedStep(ifc)
    const rows = [...entities.values()]
    const storeys = rows
      .filter((row) => row.type === 'IFCBUILDINGSTOREY')
      .sort((a, b) => Number(a.args.at(-1)) - Number(b.args.at(-1)))
    const refs = rows.filter((row) => row.type === 'IFCRELREFERENCEDINSPATIALSTRUCTURE')
    expect(refs).toHaveLength(parapet ? 1 : 2)
    for (const wall of walls) {
      const product = rows.find((row) => row.type === 'IFCWALL' && row.args[7] === `'${wall.id}'`)!
      expect(product).toBeDefined()
      const reference = `#${product.id}`
      const contains = rows.filter(
        (row) =>
          row.type === 'IFCRELCONTAINEDINSPATIALSTRUCTURE' &&
          row.args[4]!.match(/#\d+/g)?.includes(reference),
      )
      expect(contains).toHaveLength(1)
      expect(contains[0]!.args[5]).toBe(`#${storeys[0]!.id}`)
      const crossed = refs
        .filter((row) => row.args[4]!.match(/#\d+/g)?.includes(reference))
        .map((row) => row.args[5])
        .sort()
      expect(crossed).toEqual(
        storeys
          .slice(1, parapet ? 2 : 3)
          .map((row) => `#${row.id}`)
          .sort(),
      )
    }
  })
