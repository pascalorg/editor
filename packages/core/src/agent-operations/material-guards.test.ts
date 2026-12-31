import { describe, expect, test } from 'bun:test'
import { z } from 'zod'
import { AGENT_TOOL_CONTRACTS, isAgentRefusal } from '../agent-tools'
import { isSoftSlot, materialClassOf } from '../lib/material-class'
import { MATERIAL_CATALOG } from '../material-library'
import { type AnyNode, ItemNode, SceneMaterial } from '../schema'
import { AGENT_OPERATIONS } from './index'
import { classMismatchIssues, scalarOverMapIssues } from './material-checks'
import type { AgentContext, SceneNodes } from './types'

// Both guards as a host runs them: the contract parses the input first, so a scalar the caller
// left out reaches the operation as absent, not as the schema's default.

const URL = 'https://cdn.example.com/deck-color.webp'
const ROUGH = 'https://cdn.example.com/deck-roughness.webp'
const METAL = 'https://cdn.example.com/deck-metalness.webp'

const sofa = (slots: Record<string, string> = {}) =>
  ItemNode.parse({
    id: 'item_sofa',
    name: 'Lobby sofa',
    parentId: 'level_1',
    asset: {
      id: 'sofa',
      name: 'Sofa',
      category: 'furniture',
      thumbnail: '',
      src: 'asset://sofa.glb',
      dimensions: [2, 1, 1],
    },
    slots,
  })

const material = (id: string, name: string, value: unknown, extra: object = {}) =>
  SceneMaterial.parse({ id, name, material: value, ...extra })

const COFFER = material('mat_coffer', 'Coffered ceiling, brass', {
  texture: { url: 'https://cdn.example.com/coffer.webp' },
})
const BRASS = material('mat_brass', 'Satin brass', {
  properties: { color: '#b08d57', metalness: 1, roughness: 0.35 },
})

function run(tool: 'paint' | 'update_node', nodes: SceneNodes, input: unknown, materials = {}) {
  const contract = AGENT_TOOL_CONTRACTS.find((candidate) => candidate.name === tool)!
  const parsed = z.object(contract.input).parse(input)
  return AGENT_OPERATIONS[tool](
    nodes,
    parsed as never,
    {
      activeLevelId: null,
      materials,
    } as AgentContext,
  )
}

function refusal(call: () => unknown) {
  try {
    call()
  } catch (error) {
    if (isAgentRefusal(error)) return error
    throw error
  }
  throw new Error('not refused')
}

const paintSofa = (material: unknown, extra: object = {}) =>
  run('paint', { item_sofa: sofa() }, { targets: ['item_sofa'], role: 'arm', material, ...extra })

const kept = (outcome: ReturnType<typeof run>) =>
  (outcome.result.createdMaterial as SceneMaterial).material.properties

describe('a scalar beside its map', () => {
  test('left out, it is 1; without a map it keeps the schema default', () => {
    expect(
      kept(paintSofa({ texture: { url: URL, roughnessMap: ROUGH, metalnessMap: METAL } })),
    ).toMatchObject({ roughness: 1, metalness: 1 })
    expect(
      kept(
        paintSofa({ properties: { color: '#ffffff' }, texture: { url: URL, roughnessMap: ROUGH } }),
      ),
    ).toMatchObject({ roughness: 1, metalness: 0 })
    expect(
      kept(paintSofa({ properties: { color: '#aabbcc' }, texture: { url: URL } })),
    ).toMatchObject({
      roughness: 0.5,
      metalness: 0,
    })
  })

  test('below 1 it is refused, and goes through once acknowledged', () => {
    const scaled = {
      properties: { color: '#ffffff', roughness: 0.18 },
      texture: { url: URL, roughnessMap: ROUGH },
    }
    const error = refusal(() => paintSofa(scaled))
    expect(error.code).toBe('material_scalar_over_map')
    expect(error.details).toEqual({ scalars: { roughness: 0.18 } })
    expect(kept(paintSofa(scaled, { acknowledge: ['material_scalar_over_map'] }))).toMatchObject({
      roughness: 0.18,
    })
    expect(
      kept(paintSofa({ properties: { color: '#ffffff', roughness: 0.18 }, texture: { url: URL } })),
    ).toMatchObject({ roughness: 0.18 })
  })
})

describe('soft slots', () => {
  test.each([
    ['seat_cushion', '', true],
    ['ThrowBlanket', '', true],
    ['velvet-01', '', true],
    ['Upholstery', '', true],
    ['seat', 'Lounge armchair', true],
    ['seat', 'Teak bench', false],
    ['cushion_frame', '', false],
    ['seat_leg_brass', 'Sofa', false],
    ['legs', 'Sofa', false],
    ['velvet_rope_post', '', false],
    ['back', 'Sofa', false],
  ])('%s on "%s": %p', (slot, piece, soft) => {
    expect(isSoftSlot(slot, piece)).toBe(soft)
  })
})

describe('the class of a material', () => {
  const classOf = (name: string, value: unknown, extra: object = {}) =>
    materialClassOf('scene:mat_x', { mat_x: material('mat_x', name, value, extra) })
  const mapped = { texture: { url: URL } }

  test('is what it says it is, then its name, the material it copies, its preset', () => {
    expect(classOf('Bronze coffered ceiling', mapped, { class: 'textile' })).toBe('textile')
    expect(classOf('Bronze coffered ceiling', mapped)).toBe('ceiling')
    expect(classOf('Façade panel', mapped)).toBe('cladding')
    expect(classOf('Bouclé, brass thread', mapped)).toBe('textile')
    expect(classOf('Brushed brass', mapped)).toBe('metal')
    expect(classOf('Lobby finish', { preset: 'marble' })).toBe('stone')
    const oak = MATERIAL_CATALOG.find(
      (entry) => entry.category === 'wood' && entry.preset?.maps.albedoMap,
    )!
    expect(classOf('Finish 12', { texture: { url: oak.preset!.maps.albedoMap } })).toBe('wood')
  })

  test('is unknown when only a colour name says it, so nothing is held against it', () => {
    expect(classOf('Slate blue', { properties: { color: '#6a5acd' } })).toBeUndefined()
    expect(classOf('Material 12', mapped)).toBeUndefined()
    expect(materialClassOf('scene:mat_missing', {})).toBeUndefined()
    expect(materialClassOf('library:mtl_abc', {})).toBeUndefined()
  })
})

describe('a hard finish on a soft slot', () => {
  const materials = { mat_coffer: COFFER, mat_brass: BRASS }
  const paint = (role: string, ref: unknown, extra: object = {}, held = sofa()) =>
    run(
      'paint',
      { item_sofa: held },
      { targets: ['item_sofa'], role, material: ref, ...extra },
      materials,
    )

  test('paint refuses it, naming fabrics, and leaves the hard parts alone', () => {
    const error = refusal(() => paint('seat_cushion', 'scene:mat_coffer'))
    expect(error.code).toBe('material_class_mismatch')
    expect(error.message).toContain('library:fabric-')
    expect(error.details).toMatchObject({ slot: 'seat_cushion', class: 'ceiling' })
    expect(refusal(() => paint('upholstery', 'scene:mat_brass')).details.class).toBe('metal')
    expect(paint('legs', 'scene:mat_brass').result.ok).toBe(true)
    expect(paint('seat_cushion', 'library:fabric-velvet').result.ok).toBe(true)
  })

  test('acknowledged, or named a textile by its maker, it goes through', () => {
    expect(
      paint('seat_cushion', 'scene:mat_coffer', { acknowledge: ['material_class_mismatch'] }).result
        .ok,
    ).toBe(true)
    const outcome = paint(
      'seat_cushion',
      { texture: { url: URL } },
      { materialName: 'Coffer weave', materialClass: 'textile' },
    )
    expect(outcome.result.createdMaterial).toMatchObject({ class: 'textile' })
  })

  test('update_node refuses it too, but never a slot the node already holds', () => {
    const update = (slots: Record<string, string>, held = sofa()) =>
      run('update_node', { item_sofa: held }, { id: 'item_sofa', data: { slots } }, materials)
    expect(refusal(() => update({ seat_cushion: 'scene:mat_coffer' })).code).toBe(
      'material_class_mismatch',
    )
    const old = sofa({ seat_cushion: 'scene:mat_coffer' })
    expect(
      update({ seat_cushion: 'scene:mat_coffer', legs: 'scene:mat_brass' }, old).result.ok,
    ).toBe(true)
  })
})

describe('the scene checks', () => {
  const nodes = (slots: Record<string, string>) =>
    ({ item_sofa: sofa(slots) }) as Record<string, AnyNode>

  test('name the materials that scale their maps, once each', () => {
    const deck = material('mat_deck', 'Teak deck', {
      properties: { color: '#ffffff', roughness: 0.6 },
      texture: { url: URL, roughnessMap: ROUGH },
    })
    const issues = scalarOverMapIssues(nodes({ arm: 'scene:mat_deck', back: 'scene:mat_deck' }), {
      mat_deck: deck,
      mat_unused: { ...deck, id: 'mat_unused' },
    })
    expect(issues).toHaveLength(1)
    expect(issues[0]!.details).toEqual({ materialId: 'mat_deck', roughness: 0.6, nodes: 1 })
  })

  test('leave a tinted copy with the scalar its library material was calibrated with', () => {
    const entry = MATERIAL_CATALOG.find(
      ({ preset }) =>
        preset?.maps.albedoMap && preset.maps.roughnessMap && preset.mapProperties.roughness < 1,
    )!
    const { maps, mapProperties } = entry.preset!
    const copy = (roughness: number) => ({
      mat_copy: material('mat_copy', 'Copy', {
        properties: { color: '#ddccbb', roughness },
        texture: { url: maps.albedoMap, roughnessMap: maps.roughnessMap },
      }),
    })
    const used = nodes({ arm: 'scene:mat_copy' })
    expect(scalarOverMapIssues(used, copy(mapProperties.roughness))).toEqual([])
    expect(scalarOverMapIssues(used, copy(mapProperties.roughness / 2))).toHaveLength(1)
  })

  test('count the soft slots a hard finish covers, and pass its brass legs', () => {
    const materials = { mat_coffer: COFFER, mat_brass: BRASS }
    const issues = classMismatchIssues(
      nodes({
        seat_cushion: 'scene:mat_coffer',
        throw: 'scene:mat_coffer',
        legs: 'scene:mat_brass',
        back_frame: 'scene:mat_brass',
      }),
      materials,
    )
    expect(issues).toHaveLength(1)
    expect(issues[0]!.details).toEqual({ material: 'scene:mat_coffer', class: 'ceiling', slots: 2 })
    expect(classMismatchIssues(nodes({ throw: 'scene:mat_coffer' }))).toEqual([])
  })
})
