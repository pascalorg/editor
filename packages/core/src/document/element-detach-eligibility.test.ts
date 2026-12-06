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

const frame = { origin: [0, 0, 0.5], uAxis: [1, 0, 0], normal: [0, 0, 1] }
const polygon = [-4, 4, 4, -4].map((x, i) => [x, i < 2 ? -4 : 4])
const front = { surfaceId: 'front', frame, polygon, thickness: 0.2, cutMode: 'analytic-2d' }
const origin: [number, number, number] = [0, 0, 0]

test('canDetachPart names the refusal detachPart would throw, and allows what it would do', () => {
  // A composite set whose assembly offers `front` while its `p` part's type does not.
  const doc = new SceneDocument()
  const level = LevelNode.parse({ id: 'level_detach_eligibility' })
  doc.transact({ origin: 'local', history: 'ignore' }, (tx) => tx.createNode(level))
  const box = { kind: 'recipe', recipeId: 'pascal:box', version: 1 } as const
  const { node: partType } = defineElementType(doc, { bimClass: 'column', shape: box })
  const pPart = { partId: 'p', bimClass: 'column', typeId: partType.id, namePattern: 'p' } as const
  const { node: assembly } = defineElementType(doc, {
    bimClass: 'assembly',
    shape: { kind: 'none' },
    contracts: { hostsOpening: [front as never] },
    parts: [{ ...pPart, localPosition: origin, localRotation: origin }],
  })
  const generator = { kind: 'linear' as const, count: 2, axis: [1, 0, 0] as typeof origin }
  const { node: set } = placeElementSet(doc, {
    typeId: assembly.id,
    containedIn: level.id,
    generator: { ...generator, pitch: 2, align: 'start', namePattern: 'R-{n}' },
  })
  const placementId = set.placements!.rows[0]!.placementId
  const part = { nodeId: set.id, placementId, partId: 'p' }
  expect(canDetachPart(doc, part)).toEqual({ ok: true })
  const host = { hostId: set.id, hostPlacementId: placementId, surfaceId: 'front' }
  const { node: opening } = cutOpening(doc, { ...host, partKey: 'p/body/front' })
  const reason = `Cannot re-anchor opening ${opening.id}: detached part lacks surface front`
  expect(canDetachPart(doc, part)).toEqual({ ok: false, reason })
  const before = doc.revision()
  expect(() => detachPart(doc, part)).toThrow(reason)
  expect(doc.revision()).toBe(before)
  // The whole row still detaches: the standalone composite keeps the assembly's surface.
  expect(canDetachPart(doc, { nodeId: set.id, placementId })).toEqual({ ok: true })
  const refusal = (address: Parameters<typeof canDetachPart>[1]) => canDetachPart(doc, address)
  expect(refusal({ nodeId: set.id, placementId: 'pl_missing' })).toEqual({
    ok: false,
    reason: 'Missing element placement: pl_missing',
  })
  const notPart = `Element is not a part of an assembly: ${set.id}`
  expect(refusal({ nodeId: set.id })).toEqual({ ok: false, reason: notPart })
})
