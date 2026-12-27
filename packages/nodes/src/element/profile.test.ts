import { expect, test } from 'bun:test'
import {
  BeamNode,
  ColumnNode,
  defineElementType,
  type ProfileSet,
  placeElement,
  SceneDocument,
  updateElementType,
} from '@pascal-app/core'
import { type JsonValue, validateGeometryResult } from '@pascal-app/core/geometry'
import { buildPlainBeamGeometry } from '../beam/plain-geometry'
import { buildPlainColumnGeometry } from '../column/plain-geometry'
import { buildPlainElementGeometry } from './plain-geometry'

const rolled = { width: 0.2, depth: 0.3, web: 0.01, flange: 0.02 }
const sections: ProfileSet[] = [
  ...(['I', 'W', 'HEB', 'C', 'T'] as const).map((kind) => ({ kind, ...rolled })),
  { kind: 'L', width: 0.2, depth: 0.3, thickness: 0.01 },
  { kind: 'RHS', width: 0.2, depth: 0.3, thickness: 0.01 },
  { kind: 'CHS', diameter: 0.2, thickness: 0.01 },
  {
    kind: 'polygon',
    points: [
      [0, 0],
      [0.2, 0],
      [0.1, 0.3],
    ],
  },
]
function volume(x: Float32Array) {
  let sum = 0
  for (let i = 0; i < x.length; i += 9) {
    const [a, b, c, d, e, f, g, h, j] = x.slice(i, i + 9) as unknown as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    sum += a * (e * j - f * h) + b * (f * g - d * j) + c * (d * h - e * g)
  }
  return sum / 6
}
for (const profileSet of sections)
  test(`${profileSet.kind} is a closed straight section and a circular arch with a live type`, () => {
    const doc = new SceneDocument()
    const type = defineElementType(doc, {
      bimClass: 'member',
      shape: { kind: 'recipe', recipeId: 'pascal:extruded-profile', version: 1 },
      profileSet,
    }).node
    const node = placeElement(doc, { typeId: type.id, params: { height: 3 } }).node
    const build = () =>
      buildPlainElementGeometry({
        node,
        deps: { nodes: doc.view().nodes as unknown as Record<string, JsonValue> },
        detail: 'high',
        depsVersion: '1',
      })
    const upright = build()
    validateGeometryResult(upright)
    expect(upright.bounds[3] - upright.bounds[0]).toBeCloseTo(0.2)
    expect(upright.bounds[4]).toBeCloseTo(3)
    const areas = {
      I: 0.0106,
      W: 0.0106,
      HEB: 0.0106,
      C: 0.0106,
      T: 0.0068,
      L: 0.0049,
      RHS: 0.0096,
      CHS: Math.PI * 0.0019,
      polygon: 0.03,
    }
    expect(volume(upright.parts[0]!.positions)).toBeCloseTo(3 * areas[profileSet.kind], 4)
    updateElementType(doc, type.id, { params: { span: 4, rise: 2 } })
    const arch = build()
    validateGeometryResult(arch)
    expect(arch.geometryHash).not.toBe(upright.geometryHash)
    expect(arch.bounds[4]).toBeCloseTo(profileSet.kind === 'CHS' ? 2.1 : 2.15, 4)
    expect(arch.bounds[5] - arch.bounds[2]).toBeCloseTo(0.2)
    expect(volume(arch.parts[0]!.positions)).toBeGreaterThan(5.9 * areas[profileSet.kind])
  })
test('native members draw the actual hollow and rolled sections', () => {
  const section = sections[6]!
  const input = { detail: 'high', depsVersion: '1' } as const
  const column = buildPlainColumnGeometry({
    ...input,
    node: ColumnNode.parse({ section, width: 0.2, depth: 0.3, height: 3 }),
    deps: {},
  })
  const beam = buildPlainBeamGeometry({
    ...input,
    node: BeamNode.parse({ section, width: 0.2, depth: 0.3, start: [0, 0], end: [3, 0] }),
    deps: { top: 4 },
  })
  for (const result of [column, beam]) {
    validateGeometryResult(result)
    expect(volume(result.parts[0]!.positions)).toBeCloseTo(3 * 0.0096, 4)
  }
})

test('a plate recipe inherits its layered thickness', () => {
  const doc = new SceneDocument()
  const type = defineElementType(doc, {
    bimClass: 'plate',
    shape: { kind: 'recipe', recipeId: 'pascal:extruded-plate', version: 1 },
    layerSet: {
      layers: [
        { id: 'face', role: 'finish', thickness: 0.02 },
        { id: 'body', role: 'structure', thickness: 0.1 },
      ],
    },
  }).node
  const node = placeElement(doc, { typeId: type.id }).node
  const result = buildPlainElementGeometry({
    node,
    deps: { nodes: doc.view().nodes as unknown as Record<string, JsonValue> },
    detail: 'high',
    depsVersion: '1',
  })
  expect(result.bounds[5] - result.bounds[2]).toBeCloseTo(0.12, 6)
})
