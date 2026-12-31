import { afterEach, describe, expect, test } from 'bun:test'
import { DuctFittingNode, useScene } from '@pascal-app/core'
import useFenceCurveDraft from './use-fence-curve-draft'
import { useFloorplanDraftPreview } from './use-floorplan-draft-preview'

const { transient } = useScene.document

afterEach(() => {
  useFenceCurveDraft.getState().reset()
  useFloorplanDraftPreview.getState().reset()
  transient.clear('path')
})

describe('live draft preview stores', () => {
  test('dedupes polygon snapshots and owns an immutable point copy', () => {
    let changes = 0
    const unsubscribe = useFloorplanDraftPreview.subscribe(() => {
      changes += 1
    })
    const points: Array<[number, number]> = [
      [0, 0],
      [2, 0],
    ]
    useFloorplanDraftPreview.getState().setPolygonDraft('slab', points)
    useFloorplanDraftPreview.getState().setPolygonDraft('slab', points)
    points[0]![0] = 9

    expect(changes).toBe(1)
    expect(useFloorplanDraftPreview.getState().polygonDraftPoints).toEqual([
      [0, 0],
      [2, 0],
    ])
    unsubscribe()
  })

  test('dedupes curved-fence control points and cursor', () => {
    let changes = 0
    const unsubscribe = useFenceCurveDraft.subscribe(() => {
      changes += 1
    })
    const points: Array<[number, number]> = [
      [0, 0],
      [1, 1],
    ]
    useFenceCurveDraft.getState().setDraft(points, [2, 0])
    useFenceCurveDraft.getState().setDraft(points, [2, 0])
    points[0]![0] = 5

    expect(changes).toBe(1)
    expect(useFenceCurveDraft.getState()).toMatchObject({
      cursor: [2, 0],
      pointCount: 2,
      points: [
        [0, 0],
        [1, 1],
      ],
    })
    unsubscribe()
  })

  test('dedupes path drafts and owns immutable point, parameter, and related-node copies', () => {
    let changes = 0
    const unsubscribe = transient.subscribe(() => {
      changes += 1
    })
    const points: Array<[number, number, number]> = [[0, 1, 2]]
    const parameters = { diameter: 6 * 0.0254, shape: 'round' }
    const relatedNodes = [
      DuctFittingNode.parse({
        id: 'duct-fitting_live-draft-0',
        parentId: 'level_1',
        position: [1, 2, 3],
      }),
    ]
    const draft = { kind: 'duct-segment', points, cursor: [3, 4, 5], parameters, relatedNodes }
    for (let i = 0; i < 2; i++) transient.publish('path', { overrides: { path: draft } })
    points[0]![0] = 9
    parameters.diameter = 12 * 0.0254
    relatedNodes[0]!.position[0] = 9

    expect(changes).toBe(1)
    expect(transient.read('path')?.overrides?.path).toMatchObject({
      cursor: [3, 4, 5],
      kind: 'duct-segment',
      parameters: { diameter: 6 * 0.0254, shape: 'round' },
      points: [[0, 1, 2]],
      relatedNodes: [
        expect.objectContaining({
          id: 'duct-fitting_live-draft-0',
          position: [1, 2, 3],
          type: 'duct-fitting',
        }),
      ],
    })
    unsubscribe()
  })
})
