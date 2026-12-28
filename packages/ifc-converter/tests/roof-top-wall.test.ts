import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BuildingNode,
  getWallTopLine,
  LevelNode,
  RoofNode,
  RoofSegmentNode,
  SceneDocument,
  WallNode,
  wallTopAt,
} from '@pascal-app/core'
import { buildIfcExport } from '../src/export'
import { convertIfcToPascal } from '../src/index'

const wasmPath = `${dirname(fileURLToPath(import.meta.resolve('web-ifc')))}/`

test('a wall under a gable, and a curved one with a shape of its own, keep the line of their tops out to IFC and back', async () => {
  const doc = new SceneDocument()
  const add = (node: object, parentId?: string) => ({ node, parentId }) as never
  const top = { target: 'roof_1', feature: 'underside', offset: 0 }
  doc.transact({ origin: 'local' }, (tx) =>
    tx.createNodes([
      add(BuildingNode.parse({ id: 'building_1' })),
      add(LevelNode.parse({ id: 'level_0', level: 0, height: 2.7 }), 'building_1'),
      add(LevelNode.parse({ id: 'level_1', level: 1, height: 3 }), 'building_1'),
      add(RoofNode.parse({ id: 'roof_1' }), 'level_1'),
      add(
        RoofSegmentNode.parse({
          id: 'rseg_1',
          roofType: 'gable',
          width: 14,
          depth: 8,
          pitch: 45,
          wallHeight: 0,
        }),
        'roof_1',
      ),
      add(
        WallNode.parse({ id: 'wall_1', name: 'end', start: [7, -4], end: [7, 4], top }),
        'level_0',
      ),
      add(
        WallNode.parse({
          id: 'wall_2',
          name: 'bow',
          start: [1, -4],
          end: [1, 4],
          curveOffset: 3,
          height: 6,
          topProfile: [
            { t: 0, height: 2.7 },
            { t: 0.5, height: 6 },
            { t: 1, height: 2.7 },
          ],
        }),
        'level_0',
      ),
    ]),
  )
  const { nodes } = doc.snapshot()
  const { ifc } = buildIfcExport({ nodes })
  const back = await convertIfcToPascal(new TextEncoder().encode(ifc), undefined, { wasmPath })
  const line = (scene: object, name: string) => {
    const all = scene as typeof nodes
    const wall = Object.values(all).find((node) => node.name === name) as WallNode
    return getWallTopLine(wall, wall.parentId!, all, 0)
  }
  for (const name of ['end', 'bow'])
    for (const t of [0.05, 0.2, 0.35, 0.5, 0.8])
      expect(wallTopAt(line(back.nodes, name), t)).toBeCloseTo(wallTopAt(line(nodes, name), t), 1)
})
