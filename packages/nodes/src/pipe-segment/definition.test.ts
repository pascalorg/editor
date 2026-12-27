import { describe, expect, test } from 'bun:test'
import { createSceneApi, useScene } from '@pascal-app/core'
import { pipeSegmentDefinition } from './definition'
import { PipeSegmentNode } from './schema'

describe('pipe segment defaults', () => {
  test('declares surface-aware, history-cancellable drafting behavior', () => {
    expect(pipeSegmentDefinition.drafting).toEqual({
      surfaceQuery: true,
      cancelOnHistoryJump: true,
    })
  })

  test('rests a level pipe on top of the support grid', () => {
    const pipe = pipeSegmentDefinition.defaults()
    const radius = pipe.diameter / 2

    expect(pipe.path[0]?.[1]).toBeCloseTo(radius)
    expect(pipe.path[1]?.[1]).toBeCloseTo(radius)
  })

  test('shows click-only continuation action handles beyond selected endpoints', () => {
    const pipe = PipeSegmentNode.parse({
      ...pipeSegmentDefinition.defaults(),
      path: [
        [0, 0.0254, 0],
        [2, 0.0254, 0],
      ],
    })
    const sceneApi = createSceneApi(useScene)
    const descriptors =
      typeof pipeSegmentDefinition.handles === 'function'
        ? pipeSegmentDefinition.handles(pipe, sceneApi)
        : (pipeSegmentDefinition.handles ?? [])
    const actions = descriptors.filter((d) => d.kind === 'action')

    expect(actions).toHaveLength(3)
    const points = actions.map((h) => h.placement.position(pipe, sceneApi))
    expect(points[0]?.[0]).toBeCloseTo(-0.28)
    expect(points[0]?.[2]).toBeCloseTo(0)
    expect(points[1]?.[0]).toBeCloseTo(2.28)
    expect(points[1]?.[2]).toBeCloseTo(0)
  })
})
