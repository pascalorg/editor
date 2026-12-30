import { describe, expect, test } from 'bun:test'
import { emitter, type GridEvent, type NodeEvent, ShelfNode } from '@pascal-app/core'
import { Object3D } from 'three'
import { isForcePlacementEvent } from '../cabinet/continuous-placement'
import {
  resolveCabinetGridPositionInFrame,
  resolveCabinetLevelPlanFrame,
} from '../cabinet/placement-snap'
import { cabinetClicks } from '../cabinet/tool'

const nativeEvent = {} as GridEvent['nativeEvent']

describe('floor placement helpers', () => {
  test('a missing level uses the node hit in world coordinates', () => {
    const node = ShelfNode.parse({ position: [0, 0, 0] })
    const event: NodeEvent = {
      node,
      position: [0.13, 0, 0.37],
      localPosition: [42, 0, 42],
      object: new Object3D(),
      stopPropagation: () => {},
      nativeEvent,
    }

    expect(
      resolveCabinetGridPositionInFrame({
        raw: event.position,
        step: 0.25,
        yaw: 0,
        dimensions: [0, 0, 0],
        frame: resolveCabinetLevelPlanFrame('missing-level', {}),
      }),
    ).toEqual([0.25, 0, 0.25])
  })

  test('snaps against the world grid before converting into a translated level frame', () => {
    const level = new Object3D()
    level.position.set(0.2, 0, 0.15)

    const event = {
      position: [0.32, 0, 0.32],
      localPosition: [0.12, 0, 0.17],
      nativeEvent,
    } as unknown as GridEvent

    expect(
      resolveCabinetGridPositionInFrame({
        raw: event.localPosition,
        step: 0.5,
        yaw: 0,
        dimensions: [0, 0, 0],
        frame: { position: [level.position.x, level.position.z], rotationY: 0 },
      }),
    ).toEqual([0.3, 0, 0.35])
  })

  test('recognizes Alt as force placement', () => {
    const event = {
      nativeEvent: { altKey: true },
    } as unknown as GridEvent

    expect(isForcePlacementEvent(event)).toBe(true)
    expect(
      isForcePlacementEvent({
        ...event,
        nativeEvent: { altKey: false } as GridEvent['nativeEvent'],
      }),
    ).toBe(false)
  })

  test('routes generic node clicks and double-clicks without enumerating node kinds', () => {
    const node = ShelfNode.parse({ position: [0, 0, 0] })
    const event: NodeEvent = {
      node,
      position: [0, 0, 0],
      localPosition: [0, 0, 0],
      object: new Object3D(),
      stopPropagation: () => {},
      nativeEvent,
    }
    let clicks = 0
    let doubleClicks = 0
    const events = cabinetClicks(
      () => {
        clicks += 1
      },
      () => {
        doubleClicks += 1
      },
    )

    for (const [name, hear] of Object.entries(events)) emitter.on(name as never, hear as never)
    emitter.emit('node:click', event)
    emitter.emit('node:double-click', event)
    for (const [name, hear] of Object.entries(events)) emitter.off(name as never, hear as never)
    emitter.emit('node:click', event)
    emitter.emit('node:double-click', event)

    expect(clicks).toBe(1)
    expect(doubleClicks).toBe(1)
  })
})
