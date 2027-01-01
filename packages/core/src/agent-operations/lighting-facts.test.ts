import { describe, expect, test } from 'bun:test'
import { LAMP_OPTICS, type LampOptic, lampIntensityAt, lampOpticOf } from '../lib/lamp-optics'
import { type AnyNode, ZoneNode } from '../schema'
import { BULB, DOWNLIGHT, lamp, litStorey } from './__fixtures__/lighting-cases'
import { readLighting } from './lamp-readings'
import { lightingIssues } from './lighting-checks'
import { lightingConcerns } from './lighting-facts'
import type { SceneNodes } from './types'

const nodesOf = (...more: AnyNode[]) => litStorey(...more).nodes as SceneNodes
const roomOf = (nodes: SceneNodes, name: string) =>
  readLighting(nodes).rooms.find(({ room }) => room.name === name)!

describe('the words that choose a lamp’s beam', () => {
  test('every word listed for an optic gives that optic', () => {
    for (const optic of Object.keys(LAMP_OPTICS) as LampOptic[])
      for (const word of LAMP_OPTICS[optic].words)
        expect([word, lampOpticOf({ name: `Room ${word}` })]).toEqual([word, optic])
  })

  test('a lamp with none of them keeps its own', () => {
    for (const name of ['Bare bulb', 'Ceiling light', 'Globe', 'Track spot', 'Stripe light'])
      expect(lampOpticOf({ name })).toBeUndefined()
  })

  test('the beam told is the beam drawn, to a few degrees', () => {
    expect(lampIntensityAt('recessed_downlight', 0)).toBe(1)
    expect(lampIntensityAt('recessed_downlight', 40)).toBe(0)
    expect(lampIntensityAt('wall_washer_sconce', 90)).toBe(0)
    expect(lampIntensityAt('wall_washer_sconce', 180)).toBeGreaterThan(0.8)
    expect(lampIntensityAt('crystal_chandelier', 80)).toBeLessThan(0.2)
  })
})

describe('what a room’s lamps reach', () => {
  test('a bare bulb reaches everything; a downlight a disc of floor alone', () => {
    const nodes = nodesOf(BULB, DOWNLIGHT)
    expect(roomOf(nodes, 'Lounge').reached).toEqual({ floor: 1, walls: 1, ceiling: 1 })
    const gallery = roomOf(nodes, 'Gallery').reached
    expect(gallery.floor).toBeGreaterThan(0.2)
    expect(gallery.floor).toBeLessThan(0.45)
    expect(gallery).toMatchObject({ walls: 0, ceiling: 0 })
  })

  test('a wide lamp beside the downlight ends the narrow-beam finding', () => {
    const wide = lamp('item_wide', 'Globe', [8, 2, 2])
    expect(lightingConcerns(roomOf(nodesOf(DOWNLIGHT, wide), 'Gallery'))).toEqual(['recolored'])
  })

  test('a lamp’s range and its authored spot limit it', () => {
    const near = lamp('item_near', 'Bulb', [3, 2, 3], { distance: 1 })
    expect(roomOf(nodesOf(near), 'Lounge').reached).toEqual({ floor: 0, walls: 0, ceiling: 0 })
    const up = lamp('item_up', 'Bulb', [3, 0.5, 3], {
      spot: { direction: [0, 1, 0], angle: 100, softness: 0 },
    })
    const reached = roomOf(nodesOf(up), 'Lounge').reached
    expect(reached.floor).toBe(0)
    expect(reached.ceiling).toBeGreaterThan(0.6)
  })

  test('a lamp at 2700 K already is not told as recoloured; a blue one is', () => {
    const warm = lamp('item_warm', 'Pendant', [3, 2, 3], { color: '#ffb16e' })
    const blue = lamp('item_blue', 'Pendant', [3, 2, 3], { color: '#3355ff' })
    const recolored = (nodes: SceneNodes) => roomOf(nodes, 'Lounge').lamps[0]!.recolored
    expect(recolored(nodesOf(warm))).toBe(false)
    expect(recolored(nodesOf(blue))).toBe(true)
  })

  test('a hidden lamp lights nothing, and one past the walls belongs to no room', () => {
    const hidden = lamp('item_hidden', 'Bulb', [3, 2, 3], {}, { visible: false })
    const garden = lamp('item_garden', 'Bulb', [3, 2, 20])
    const { rooms, outside } = readLighting(nodesOf(hidden, garden))
    expect(rooms.flatMap(({ lamps }) => lamps)).toEqual([])
    expect(outside.map(({ nodeId }) => nodeId)).toEqual(['item_garden'])
  })
})

describe('a room drawn over others', () => {
  const zone = (name: string, x0: number, x1: number, z1: number) =>
    ZoneNode.parse({
      id: `zone_${name.toLowerCase()}`,
      parentId: 'level_a',
      name,
      spaceRole: 'room',
      polygon: [
        [x0, 0],
        [x1, 0],
        [x1, z1],
        [x0, z1],
      ],
    })

  test('the outline round an open plan is no room of its own', () => {
    const nodes = nodesOf(zone('Outline', 0, 12, 6), BULB)
    expect(readLighting(nodes).rooms.map(({ room }) => room.name)).toEqual([
      'Lounge',
      'Gallery',
      'Hall',
    ])
    expect(roomOf(nodes, 'Lounge').lamps).toHaveLength(1)
  })

  test('a room with a small one in it stays, and a lamp is the smaller one’s', () => {
    const nodes = nodesOf(zone('Alcove', 0, 4, 4), BULB)
    expect(roomOf(nodes, 'Alcove').lamps).toHaveLength(1)
    expect(roomOf(nodes, 'Lounge').lamps).toHaveLength(0)
  })
})

describe('the scene check', () => {
  test('renaming is advised only where the lamp’s own name has the word', () => {
    const message = (...lamps: AnyNode[]) =>
      lightingIssues(nodesOf(...lamps)).find(({ type }) => type === 'lamp_color_overridden')!
    const asset = (DOWNLIGHT as { asset: object }).asset
    const model = (id: string, extra: object) =>
      lamp(id, 'Globe', [3, 2, 3], {}, { asset: { ...asset, ...extra } })
    const tagged = model('item_tagged', { tags: ['downlight'] })
    const named = model('item_named', { name: 'Pendant 02' })
    expect(message(DOWNLIGHT).message).toContain('rename the lamp. ')
    expect(message(tagged, named).message).not.toContain('rename')
    const both = message(DOWNLIGHT, tagged, named)
    expect(both.message).toContain('for the 2 whose model has them')
    expect(both.details).toEqual({ lamps: 3, fromModel: 2 })
  })

  test('a name that outdoes the model’s words is told as the name, and the model is not forgotten', () => {
    const asset = (DOWNLIGHT as { asset: object }).asset
    const over = (id: string, name: string, model: string) =>
      lamp(id, name, [3, 2, 3], {}, { asset: { ...asset, name: model } })
    const drawn = (node: AnyNode) => roomOf(nodesOf(node), 'Lounge').lamps[0]!
    const sconce = over('item_sconce', 'Wall sconce', 'Recessed downlight')
    expect(drawn(sconce)).toMatchObject({
      optic: 'wall_washer_sconce',
      opticFrom: 'name',
      modelOptic: 'recessed_downlight',
    })
    // The model's own words win over the name's here, and they agree there.
    expect(drawn(over('item_a', 'Recessed light', 'Wall sconce')).opticFrom).toBe('model')
    expect(drawn(over('item_b', 'Wall sconce', 'Wall sconce')).opticFrom).toBe('model')
    expect(drawn(over('item_c', 'Wall sconce', 'Globe')).modelOptic).toBeUndefined()
    // Renamed, it would be a downlight: that is no way out.
    const issue = lightingIssues(nodesOf(sconce)).find(
      ({ type }) => type === 'lamp_color_overridden',
    )!
    expect(issue.message).not.toContain('rename')
    expect(issue.details).toEqual({ lamps: 1, fromModel: 1 })
  })

  const byType = (nodes: SceneNodes) =>
    Object.fromEntries(lightingIssues(nodes).map((issue) => [issue.type, issue]))

  test('a hall with no lamp warns; lamps make the rest notes, never blockers', () => {
    const issues = byType(nodesOf(BULB, DOWNLIGHT))
    expect(issues.hall_no_active_light).toMatchObject({
      severity: 'warning',
      nodeIds: ['zone_hall'],
    })
    expect(issues.room_narrow_beams).toMatchObject({ severity: 'info', nodeIds: ['zone_gallery'] })
    expect(issues.lamp_color_overridden).toMatchObject({
      severity: 'info',
      nodeIds: ['item_down'],
    })
    expect(issues.street_lights_off).toBeUndefined()
  })

  test('switched lights left off are counted, with their ids', () => {
    const post = (id: string, lightOn: boolean) =>
      ({ object: 'node', id, type: 'demo:post', parentId: 'site_a', lightOn }) as unknown as AnyNode
    const issue = byType(nodesOf(post('post_a', true), post('post_b', false))).street_lights_off
    expect(issue).toMatchObject({ nodeIds: ['post_b'], details: { off: 1, on: 1 } })
  })
})
