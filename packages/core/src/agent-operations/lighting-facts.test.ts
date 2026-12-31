import { describe, expect, test } from 'bun:test'
import { type AnyNode, ZoneNode } from '../schema'
import { BULB, DOWNLIGHT, lamp, litStorey } from './__fixtures__/lighting-cases'
import { readLighting } from './lamp-readings'
import { lightingIssues } from './lighting-checks'
import { lightingConcerns } from './lighting-facts'
import type { SceneNodes } from './types'

const nodesOf = (...more: AnyNode[]) => litStorey(...more).nodes as SceneNodes
const roomOf = (nodes: SceneNodes, name: string) =>
  readLighting(nodes).rooms.find(({ room }) => room.name === name)!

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
    expect(lightingConcerns(roomOf(nodesOf(DOWNLIGHT, wide), 'Gallery'))).toEqual([])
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
  const byType = (nodes: SceneNodes) =>
    Object.fromEntries(lightingIssues(nodes).map((issue) => [issue.type, issue]))

  test('a hall with no lamp warns; lamps make the rest notes, never blockers', () => {
    const issues = byType(nodesOf(BULB, DOWNLIGHT))
    expect(issues.hall_no_active_light).toMatchObject({
      severity: 'warning',
      nodeIds: ['zone_hall'],
    })
    expect(issues.room_narrow_beams).toMatchObject({ severity: 'info', nodeIds: ['zone_gallery'] })
    expect(issues.street_lights_off).toBeUndefined()
  })

  test('switched lights left off are counted, with their ids', () => {
    const post = (id: string, lightOn: boolean) =>
      ({ object: 'node', id, type: 'demo:post', parentId: 'site_a', lightOn }) as unknown as AnyNode
    const issue = byType(nodesOf(post('post_a', true), post('post_b', false))).street_lights_off
    expect(issue).toMatchObject({ nodeIds: ['post_b'], details: { off: 1, on: 1 } })
  })
})
