import { expect, test } from 'bun:test'
import { LevelNode } from '../schema'
import {
  canDetachPart,
  cutOpening,
  defineElementType,
  detachPart,
  placeElementSet,
} from './element-ops'
import { SceneDocument } from './scene-document'

const frontSurface = {
  surfaceId: 'front',
  frame: { origin: [0, 0, 0.5], uAxis: [1, 0, 0], normal: [0, 0, 1] },
  polygon: [
    [-4, -4],
    [4, -4],
    [4, 4],
    [-4, 4],
  ],
  thickness: 0.2,
  cutMode: 'analytic-2d',
} as const

/** A composite set whose assembly offers `front` while its `p` part's type does not. */
function fixture() {
  const doc = new SceneDocument()
  const level = LevelNode.parse({ id: 'level_detach_eligibility' })
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) => tx.createNode(level))
  const { node: partType } = defineElementType(doc, {
    id: 'element-type_plain_part',
    bimClass: 'column',
    shape: { kind: 'recipe', recipeId: 'pascal:box', version: 1 },
  })
  const { node: assembly } = defineElementType(doc, {
    id: 'element-type_fronted_assembly',
    bimClass: 'assembly',
    shape: { kind: 'none' },
    contracts: { hostsOpening: [frontSurface as never] },
    parts: [
      {
        partId: 'p',
        bimClass: 'column',
        typeId: partType.id,
        namePattern: 'p',
        localPosition: [0, 0, 0],
        localRotation: [0, 0, 0],
      },
    ],
  })
  const { node: set } = placeElementSet(doc, {
    id: 'element_fronted_set',
    typeId: assembly.id,
    containedIn: level.id,
    generator: {
      kind: 'linear',
      count: 2,
      axis: [1, 0, 0],
      pitch: 2,
      align: 'start',
      namePattern: 'R-{n}',
    },
  })
  const placementId = set.placements!.rows[0]!.placementId
  return { doc, set, placementId }
}

test('canDetachPart names the refusal detachPart would throw, and allows what it would do', () => {
  const { doc, set, placementId } = fixture()
  const part = { nodeId: set.id, placementId, partId: 'p' }
  expect(canDetachPart(doc, part)).toEqual({ ok: true })

  const { node: opening } = cutOpening(doc, {
    hostId: set.id,
    hostPlacementId: placementId,
    surfaceId: 'front',
    partKey: 'p/body/front',
  })
  const reason = `Cannot re-anchor opening ${opening.id}: detached part lacks surface front`
  expect(canDetachPart(doc, part)).toEqual({ ok: false, reason })
  const before = doc.revision()
  expect(() => detachPart(doc, part)).toThrow(reason)
  expect(doc.revision()).toBe(before)

  // The whole row still detaches: the standalone composite keeps the assembly's surface.
  expect(canDetachPart(doc, { nodeId: set.id, placementId })).toEqual({ ok: true })
  expect(canDetachPart(doc, { nodeId: set.id, placementId: 'pl_missing' })).toEqual({
    ok: false,
    reason: 'Missing element placement: pl_missing',
  })
  expect(canDetachPart(doc, { nodeId: set.id })).toEqual({
    ok: false,
    reason: `Element is not a part of an assembly: ${set.id}`,
  })
})
