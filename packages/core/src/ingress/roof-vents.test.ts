import { expect, test } from 'bun:test'
import { SceneDocument } from '../document/scene-document'
import { ElementTypeNode } from '../schema/nodes/element'
import { LevelNode } from '../schema/nodes/level'
import { LegacyRoofNode } from '../schema/nodes/roof'
import { LegacyRoofSegmentNode } from '../schema/nodes/roof-segment'
import type { AnyNode } from '../schema/types'
import { BASELINE_FAMILY_VERSIONS, RETIRED_VENT_VERSIONS } from './family-versions'
import {
  FAMILY_VERSIONS,
  familyVersionsCurrent,
  normalizeIncomingNode,
  normalizeScene,
  type StoredScene,
} from './normalize-scene'

const ridgeBinding = {
  target: 'rseg_main',
  feature: 'ridge:main',
  u: 1.45,
  v: 0,
  offset: 0,
  pose: 'normal',
}
const variants = [
  {
    id: 'bvent_one',
    type: 'box-vent',
    style: 'standard',
    width: 0.77,
    capGap: 0.05,
    topTaper: 0.32,
    slots: { base: 'preset-red', top: 'preset-white' },
  },
  { id: 'bvent_two', type: 'box-vent', style: 'dome', domeCurvature: 0.86, baseHeight: 0.12 },
  {
    id: 'eyebrow-vent_one',
    type: 'eyebrow-vent',
    style: 'scoop',
    backRatio: 0.43,
    louverCount: 7,
    slots: { front: 'preset-red' },
  },
  {
    id: 'rvent_one',
    type: 'ridge-vent',
    style: 'standard',
    length: 3.8,
    endCaps: false,
    surfaceBinding: ridgeBinding,
    metadata: { generatedBy: 'default-ridge-vent' },
  },
  {
    id: 'tvent_one',
    type: 'turbine-vent',
    diameter: 0.7,
    vaneCount: 24,
    spinSpeed: 3.5,
    slots: { head: 'preset-white' },
  },
]
const level = LevelNode.parse({ id: 'level_one', children: ['roof_top'] })
const roof = LegacyRoofNode.parse({ id: 'roof_top', parentId: level.id, children: ['rseg_main'] })
const part = LegacyRoofSegmentNode.parse({
  id: 'rseg_main',
  parentId: roof.id,
  children: variants.map((v) => v.id),
  roofType: 'gable',
})
const { 'roof-vent': _roofVent, ...other } = FAMILY_VERSIONS
const previous = {
  ...other,
  ...RETIRED_VENT_VERSIONS,
  roof: 4,
  'roof-segment': 7,
  skylight: 2,
  cupola: 5,
  chimney: 2,
  'solar-panel': 2,
}
function graph(familyVersions?: Record<string, number>): StoredScene {
  const accessories = variants.map((node) => ({
    parentId: part.id,
    roofSegmentId: part.id,
    position: [1, 0, 0],
    rotation: 0.27,
    ...node,
  }))
  return {
    nodes: Object.fromEntries([level, roof, part, ...accessories].map((n) => [n.id, n])),
    rootNodeIds: [level.id],
    familyVersions,
  }
}
const strict = { strict: true }
for (const [name, versions] of Object.entries({
  absent: undefined,
  baseline: BASELINE_FAMILY_VERSIONS,
  previous,
})) {
  test(`retired vent family upgrades once from ${name}`, () => {
    const input = graph(versions)
    const snapshot = structuredClone(input)
    const scene = normalizeScene(input, strict).scene
    expect(input).toEqual(snapshot)
    expect(scene.rootNodeIds.slice().sort()).toEqual(
      [level.id, ...Object.keys(RETIRED_VENT_VERSIONS).map((k) => `element-type_${k}`)].sort(),
    )
    for (const v of variants) {
      const current = scene.nodes[v.id]
      const shapeSource = { kind: 'native', recipeId: v.type }
      const typeId = `element-type_${v.type}`
      expect(current).toMatchObject({
        ...v,
        ...(v.style === 'standard' && v.type === 'box-vent' ? { style: 'cap' } : {}),
        type: 'roof-vent',
        shapeSource,
        typeId,
        parentId: part.id,
        roofSegmentId: part.id,
        position: [1, 0, 0],
        rotation: 0.27,
        containedIn: level.id,
        hostedBy: { hostId: part.id, cutMode: 'none' },
      })
      expect(scene.nodes[typeId]).toMatchObject({
        type: 'element-type',
        parentId: null,
        bimClass: 'air-terminal',
        shapeSource,
        predefinedType: 'USERDEFINED',
      })
      if (v.type === 'ridge-vent') {
        expect(current).toMatchObject({ hostedBy: { surfaceId: 'ridge:main' } })
        expect(current).not.toHaveProperty('slots')
        expect(current).not.toHaveProperty('materialPreset')
      } else expect(current).toMatchObject({ materialPreset: 'preset-white' })
      expect(scene.familyVersions).not.toHaveProperty(v.type)
    }
    expect(scene.familyVersions).toHaveProperty('roof-vent', 1)
    expect(JSON.stringify(normalizeScene(scene, strict).scene)).toBe(JSON.stringify(scene))
    expect(normalizeScene(input, strict).scene).toEqual(scene)
    const reversed = { ...input, nodes: Object.fromEntries(Object.entries(input.nodes).reverse()) }
    expect(normalizeScene(reversed, strict).scene).toEqual(scene)
    const wrong = {
      ...scene,
      nodes: {
        ...scene.nodes,
        rvent_one: { ...(scene.nodes.rvent_one as object), typeId: 'element-type_box-vent' },
      },
    }
    expect(() => normalizeScene(wrong, strict)).toThrow()
  })
}

test('named native types are reused and occupied ids are never overwritten', () => {
  const input = graph(previous)
  const type = ElementTypeNode.parse({
    id: 'element-type_handmade',
    bimClass: 'air-terminal',
    shapeSource: { kind: 'native', recipeId: 'eyebrow-vent' },
  })
  const other = ElementTypeNode.parse({
    id: 'element-type_box-vent',
    bimClass: 'column',
    shapeSource: { kind: 'none' },
  })
  for (const n of [type, other]) {
    input.nodes[n.id] = n
    input.rootNodeIds.push(n.id)
  }
  const scene = normalizeScene(input, strict).scene
  expect(scene.nodes[other.id]).toEqual(other)
  expect(scene.nodes.bvent_one).toMatchObject({ typeId: 'element-type_box-vent-1' })
  expect(scene.nodes.bvent_two).toMatchObject({ typeId: 'element-type_box-vent-1' })
  expect(scene.nodes['eyebrow-vent_one']).toMatchObject({ typeId: type.id })
  expect(scene.rootNodeIds).not.toContain('element-type_eyebrow-vent')
  expect(normalizeScene(scene, strict).scene).toEqual(scene)
})
test('retired keys require a checkpoint even on an empty graph and future values fail closed', () => {
  for (const [family, max] of Object.entries(RETIRED_VENT_VERSIONS)) {
    const input = {
      nodes: {},
      rootNodeIds: [],
      familyVersions: { ...FAMILY_VERSIONS, [family]: max },
    }
    expect(familyVersionsCurrent(input.familyVersions)).toBe(false)
    const scene = normalizeScene(input, strict).scene
    expect(scene.familyVersions).toMatchObject({ 'roof-vent': 1 })
    expect(scene.familyVersions).not.toHaveProperty(family)
    expect(familyVersionsCurrent(scene.familyVersions)).toBe(true)
    expect(() =>
      normalizeScene({ ...input, familyVersions: { [family]: max + 1 } }, strict),
    ).toThrow()
  }
  expect(() => normalizeScene(graph(FAMILY_VERSIONS), strict)).toThrow()
  expect(() => normalizeIncomingNode(variants[0])).toThrow()
})

test('deleting and undoing a ridge attachment restores its scalar surface angle', () => {
  const data = normalizeScene(graph(previous), strict).scene
  const doc = new SceneDocument({
    ...data,
    nodes: data.nodes as Record<string, AnyNode>,
    collections: {},
    materials: {},
    installedPlugins: [],
  })
  const original = doc.snapshot()
  const ridge = variants.find((v) => v.type === 'ridge-vent')!
  doc.transact({ origin: 'local', history: 'record' }, (tx) => tx.deleteNode(ridge.id))
  doc.history.undo()
  expect(doc.snapshot()).toEqual(original)
  doc.history.redo()
  expect(doc.get(ridge.id)).toBeUndefined()
})
