import { beforeEach, describe, expect, test } from 'bun:test'
import {
  AnyNode,
  BuildingNode,
  generateId,
  LevelNode,
  MeasurementNode,
  type MeasurementPoint,
  placementEditChanges,
  SiteNode,
  useScene,
} from '@pascal-app/core'
import {
  changeMeasurement,
  createMeasurementNode,
  emptyMeasurement,
  type MeasurementDraft,
  measurementAnchors,
  measurementPayload,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { measurementPreviewState } from './preview'
import { measurementRecipe } from './recipe'

const point = (x: number, y: number, z: number): [number, number, number] => [x, y, z]

let site: ReturnType<typeof SiteNode.parse>
let building: ReturnType<typeof BuildingNode.parse>
let level: ReturnType<typeof LevelNode.parse>

let draft: MeasurementDraft
beforeEach(() => {
  draft = emptyMeasurement('distance')
  level = LevelNode.parse({ level: 0, children: [] })
  building = BuildingNode.parse({ children: [level.id] })
  site = SiteNode.parse({ children: [building.id] })
  level = LevelNode.parse({ ...level, parentId: building.id })
  building = BuildingNode.parse({ ...building, parentId: site.id })

  useScene.setState({
    nodes: {
      [site.id]: site,
      [building.id]: building,
      [level.id]: level,
    },
    rootNodeIds: [site.id],
    collections: {},
    dirtyNodes: new Set(),
  } as never)
  useScene.temporal.getState().clear()
  useScene.temporal.getState().resume()
  useViewer.setState({
    selection: {
      buildingId: building.id,
      levelId: level.id,
      zoneId: null,
      selectedIds: [],
    },
  })
})

type View = '2d' | '3d'
function change(view: View, action: Parameters<typeof changeMeasurement>[2]) {
  const previous = draft
  draft = changeMeasurement(draft, view, action)
  return draft !== previous && !draft.error
}

function add(
  view: View,
  point: MeasurementPoint,
  anchor?: NonNullable<MeasurementDraft['hover']>['anchor'],
  normal?: MeasurementPoint,
) {
  return change(view, {
    type: 'add',
    point,
    anchor,
    normal,
    levelId: useViewer.getState().selection.levelId!,
  })
}

function finish(view: View, action: 'escape' | 'finish' | 'history') {
  const reply = measurementRecipe({
    action,
    view,
    parentId: level.id,
    options: { kind: draft.kind },
    nodes: useScene.getState().nodes,
    id: () => generateId('measurement'),
    draft: { need: 'surface', anchors: measurementAnchors(draft), state: draft },
    hover: null,
    guide: null,
  })
  if (!reply.accepted || !reply.next?.state) return false
  if (reply.edit) useScene.getState().applyNodeChanges(placementEditChanges(reply.edit))
  draft = reply.next.state
  return true
}

function save() {
  const payload = measurementPayload(draft)
  if (!payload) return null
  const node = createMeasurementNode(payload, useScene.getState().nodes, level.id)
  useScene.getState().createNode(node, level.id)
  return node.id
}

describe('measurement draft ownership', () => {
  test('the first view owns the plane and a held point cannot be taken over by the other view', () => {
    expect(add('2d', point(0, 0, 0))).toBe(true)
    expect(draft.owner).toBe('2d')
    expect(change('2d', { type: 'grip', index: 0, insert: false })).toBe(true)
    expect(add('3d', point(1, 0, 0))).toBe(false)
    expect(draft.points).toEqual([point(0, 0, 0)])
    expect(change('3d', { type: 'release' })).toBe(false)
    expect(change('2d', { type: 'release' })).toBe(true)
    expect(add('3d', point(1, 0, 0))).toBe(true)
    expect(draft.owner).toBe('2d')
  })

  test('does not claim an owner for pointer previews', () => {
    const preview = measurementPreviewState({
      draft: { need: 'surface', state: draft, anchors: [] },
      view: '3d',
      guide: null,
      hover: { point: point(1, 2, 3), normal: point(0, 1, 0), targetNodeId: 'wall_1' },
    })
    expect(preview!.owner).toBeNull()
    expect(preview!.hoverOwner).toBe('3d')
  })

  test('does not reinterpret an active draft after the selected level changes', () => {
    expect(add('3d', point(0, 0, 0))).toBe(true)
    expect(draft.levelId).toBe(level.id)

    const otherLevel = LevelNode.parse({ level: 1, parentId: building.id, children: [] })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [otherLevel.id]: otherLevel,
        [building.id]: { ...building, children: [level.id, otherLevel.id] },
      },
    }))
    useViewer.getState().setSelection({ levelId: otherLevel.id })

    expect(add('3d', point(1, 0, 0))).toBe(false)
    expect(draft.error).toBe('The active level changed. Start a new measurement.')
    expect(save()).toBeNull()
    expect(
      Object.values(useScene.getState().nodes).some((node) => node.type === 'measurement'),
    ).toBe(false)
  })
})

describe('measurement draft transitions', () => {
  test('makes distance ready on its second point', () => {
    add('3d', point(0, 0, 0))
    add('3d', point(3, 4, 0))

    expect(draft.stage).toBe('ready')
    expect(measurementPayload(draft)).toEqual({
      kind: 'distance',
      points: [point(0, 0, 0), point(3, 4, 0)],
    })
  })

  test('makes angle ready on its third point and closes a perimeter', () => {
    draft = emptyMeasurement('angle')
    add('3d', point(1, 0, 0))
    add('3d', point(0, 0, 0))
    add('3d', point(0, 0, 1))
    expect(measurementPayload(draft)).toEqual({
      kind: 'angle',
      points: [point(1, 0, 0), point(0, 0, 0), point(0, 0, 1)],
    })

    draft = emptyMeasurement('perimeter')
    add('2d', point(0, 0, 0))
    add('2d', point(2, 0, 0))
    add('2d', point(2, 0, 2))
    expect(change('2d', { type: 'close' })).toBe(true)
    expect(measurementPayload(draft)).toEqual({
      kind: 'perimeter',
      base: [point(0, 0, 0), point(2, 0, 0), point(2, 0, 2)],
    })
  })

  test('persists a semantic feature anchor alongside its fallback point', () => {
    const anchor = {
      kind: 'feature' as const,
      reference: {
        nodeId: 'wall_host',
        featureId: 'wall:centerline',
        parameters: { t: 0.25, height: 1 },
      },
      fallback: point(1, 1, 0),
    }
    add('3d', anchor.fallback, anchor)
    add('3d', point(2, 1, 0))

    expect(measurementPayload(draft)).toEqual({
      kind: 'distance',
      points: [anchor, point(2, 1, 0)],
    })
  })

  test('closes a planar area and rejects a non-planar base', () => {
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0))
    add('3d', point(2, 0, 0))
    add('3d', point(2, 0, 2))
    add('3d', point(0, 1, 2))

    expect(change('3d', { type: 'close' })).toBe(false)
    expect(draft.error).toBe('Measurement points must be on one plane.')

    change('3d', { type: 'back' })
    add('3d', point(0, 0, 2))
    expect(change('3d', { type: 'close' })).toBe(true)
    expect(measurementPayload(draft)).toEqual({
      kind: 'area',
      base: [point(0, 0, 0), point(2, 0, 0), point(2, 0, 2), point(0, 0, 2)],
    })
  })

  test('retains the first polygon plane through vertex edits until the draft is emptied', () => {
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0), undefined, point(0, 2, 0))
    add('3d', point(2, 0, 0), undefined, point(0, 0, 1))

    expect(draft.collectionPlane).toEqual({
      point: point(0, 0, 0),
      normal: point(0, 1, 0),
    })
    expect(change('3d', { type: 'grip', index: 0, insert: false })).toBe(true)
    expect(
      change('3d', {
        type: 'move',
        hit: {
          point: point(0, 0.2, 0),
          normal: point(0, 1, 0),
          targetNodeId: 'slab_1',
        },
      }),
    ).toBe(true)
    expect(change('3d', { type: 'release' })).toBe(true)
    expect(draft.points[0]).toEqual(point(0, 0, 0))
    expect(draft.collectionPlane).toEqual({
      point: point(0, 0, 0),
      normal: point(0, 1, 0),
    })
    expect(change('3d', { type: 'back' })).toBe(true)
    expect(draft.collectionPlane).toEqual({
      point: point(0, 0, 0),
      normal: point(0, 1, 0),
    })
    expect(change('3d', { type: 'back' })).toBe(true)
    expect(draft.collectionPlane).toBeNull()
  })

  test('projects every later polygon point and feature fallback onto the first surface plane', () => {
    const anchor = {
      kind: 'feature' as const,
      reference: {
        nodeId: 'slab_host',
        featureId: 'slab:boundary',
        parameters: { t: 0.25 },
      },
      fallback: point(2, 0.4, 0),
    }
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0), undefined, point(0, 1, 0))
    add('3d', anchor.fallback, anchor, point(1, 0, 0))
    add('3d', point(2, -0.7, 2), undefined, point(0, -1, 0))

    expect(draft.points).toEqual([point(0, 0, 0), point(2, 0, 0), point(2, 0, 2)])
    expect(draft.anchors[1]).toMatchObject({
      fallback: point(2, 0, 0),
    })
    expect(change('3d', { type: 'close' })).toBe(true)
    expect(draft.error).toBeNull()
  })

  test('closes a volume base before accepting explicit extrusion', () => {
    draft = emptyMeasurement('volume')
    add('2d', point(0, 0, 0))
    add('2d', point(2, 0, 0))
    add('2d', point(2, 0, 2))

    expect(change('2d', { type: 'close', preferred: point(0, 1, 0) })).toBe(true)
    expect(draft.stage).toBe('extruding')
    expect(measurementPayload(draft)).toBeNull()

    expect(change('2d', { type: 'height', height: 3 })).toBe(true)
    expect(change('2d', { type: 'finish' })).toBe(true)
    expect(measurementPayload(draft)).toEqual({
      kind: 'volume',
      base: [point(0, 0, 0), point(2, 0, 0), point(2, 0, 2)],
      extrusion: [0, 3, 0],
    })
  })

  test('Backspace removes the final base point and reopens extrusion', () => {
    draft = emptyMeasurement('volume')
    add('3d', point(0, 0, 0))
    add('3d', point(1, 0, 0))
    add('3d', point(1, 0, 1))
    change('3d', { type: 'close' })
    change('3d', { type: 'height', height: 2 })

    expect(change('3d', { type: 'back' })).toBe(true)
    expect(draft).toMatchObject({
      owner: '3d',
      stage: 'collecting',
      points: [point(0, 0, 0), point(1, 0, 0)],
      baseNormal: null,
      extrusionHeight: 0,
    })
  })

  test('reset clears the interaction but preserves the selected kind', () => {
    draft = emptyMeasurement('area')
    add('2d', point(0, 0, 0))
    expect(finish('2d', 'history')).toBe(true)

    expect(draft).toMatchObject({
      kind: 'area',
      owner: null,
      stage: 'collecting',
      points: [],
    })
  })

  test('finishes a valid polygon and stays ready for another measurement of the same kind', () => {
    draft = emptyMeasurement('area')
    add('2d', point(0, 0, 0))
    add('2d', point(2, 0, 0))
    add('2d', point(2, 0, 2))

    expect(finish('2d', 'finish')).toBe(true)
    expect(
      Object.values(useScene.getState().nodes).filter((node) => node.type === 'measurement'),
    ).toHaveLength(1)
    expect(draft).toMatchObject({
      kind: 'area',
      owner: null,
      stage: 'collecting',
      points: [],
    })
    expect(add('2d', point(4, 0, 4))).toBe(true)
  })

  test('Escape commits an area once three points have been placed', () => {
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0))
    add('3d', point(2, 0, 0))
    add('3d', point(2, 0, 2))

    expect(finish('3d', 'escape')).toBe(true)
    expect(
      Object.values(useScene.getState().nodes).filter((node) => node.type === 'measurement'),
    ).toHaveLength(1)
    expect(draft).toMatchObject({
      kind: 'area',
      owner: null,
      points: [],
    })
  })

  test('Escape preserves a three-point area when validation cannot finish it', () => {
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0))
    add('3d', point(1, 0, 0))
    add('3d', point(2, 0, 0))

    expect(finish('3d', 'escape')).toBe(true)
    expect(draft).toMatchObject({
      kind: 'area',
      owner: '3d',
      points: [point(0, 0, 0), point(1, 0, 0), point(2, 0, 0)],
    })
    expect(draft.error).not.toBeNull()
    expect(
      Object.values(useScene.getState().nodes).some((node) => node.type === 'measurement'),
    ).toBe(false)
  })

  test('Escape cancels an area with fewer than three placed points', () => {
    draft = emptyMeasurement('area')
    add('2d', point(0, 0, 0))
    add('2d', point(2, 0, 0))

    expect(finish('2d', 'escape')).toBe(true)
    expect(draft).toMatchObject({
      kind: 'area',
      owner: null,
      points: [],
      error: null,
    })
  })

  test('commits one parseable level child in one undoable scene write', () => {
    add('3d', point(0, 0, 0))
    add('3d', point(3, 4, 0))

    const pastCount = useScene.temporal.getState().pastStates.length
    const measurementId = save()
    expect(measurementId).toBeTruthy()
    expect(useScene.temporal.getState().pastStates.length).toBe(pastCount + 1)

    const committedLevel = useScene.getState().nodes[level.id]
    expect(committedLevel?.type).toBe('level')
    if (committedLevel?.type !== 'level' || !measurementId) return
    expect(committedLevel.children).toEqual([measurementId])

    const serialized = JSON.parse(JSON.stringify(useScene.getState().nodes[measurementId]))
    expect(MeasurementNode.parse(serialized).id).toBe(measurementId)
    expect(AnyNode.parse(serialized).type).toBe('measurement')

    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[measurementId]).toBeUndefined()
    const undoneLevel = useScene.getState().nodes[level.id]
    expect(undoneLevel?.type === 'level' ? undoneLevel.children : null).toEqual([])

    useScene.temporal.getState().redo()
    expect(useScene.getState().nodes[measurementId]?.type).toBe('measurement')
    const redoneLevel = useScene.getState().nodes[level.id]
    expect(redoneLevel?.type === 'level' ? redoneLevel.children : null).toEqual([measurementId])
  })
})

describe('measurement draft vertex editing', () => {
  test('enforces owner, index, and transition guards during a drag', () => {
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0))
    add('3d', point(2, 0, 0))
    add('3d', point(2, 0, 2))

    expect(change('3d', { type: 'grip', index: 8, insert: false })).toBe(false)
    expect(change('3d', { type: 'grip', index: 1, insert: false })).toBe(true)
    expect(change('2d', { type: 'grip', index: 1, insert: false })).toBe(false)
    expect(draft.vertexDrag).toEqual({
      owner: '3d',
      index: 1,
      originalPoint: point(2, 0, 0),
      originalAnchor: null,
      inserted: false,
    })
    expect(add('3d', point(3, 0, 3))).toBe(false)
    expect(change('3d', { type: 'close' })).toBe(false)
    expect(change('3d', { type: 'back' })).toBe(false)
  })

  test('previews an indexed move without scene history and restores it on cancel', () => {
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0))
    add('3d', point(2, 0, 0))
    add('3d', point(2, 0, 2))
    const pastCount = useScene.temporal.getState().pastStates.length

    expect(change('3d', { type: 'grip', index: 1, insert: false })).toBe(true)
    expect(
      change('3d', {
        type: 'move',
        hit: {
          point: point(3, 0, 0),
          normal: point(0, 1, 0),
          targetNodeId: 'slab_1',
        },
        guide: {
          axis: 'x',
          from: point(0, 0, 0),
          to: point(3, 0, 0),
          snapped: true,
          proximity: true,
        },
      }),
    ).toBe(true)
    expect(draft).toMatchObject({
      points: [point(0, 0, 0), point(3, 0, 0), point(2, 0, 2)],
      hoverOwner: '3d',
      axisGuide: { axis: 'x', proximity: true, snapped: true },
    })
    expect(useScene.temporal.getState().pastStates.length).toBe(pastCount)

    expect(change('3d', { type: 'cancel' })).toBe(true)
    expect(draft).toMatchObject({
      points: [point(0, 0, 0), point(2, 0, 0), point(2, 0, 2)],
      vertexDrag: null,
      hover: null,
      axisGuide: null,
    })
    expect(useScene.temporal.getState().pastStates.length).toBe(pastCount)
  })

  test('retains a finished move and still commits the polygon in one undo step', () => {
    draft = emptyMeasurement('area')
    add('2d', point(0, 0, 0))
    add('2d', point(2, 0, 0))
    add('2d', point(2, 0, 2))
    const pastCount = useScene.temporal.getState().pastStates.length

    expect(change('2d', { type: 'grip', index: 1, insert: false })).toBe(true)
    expect(
      change('2d', {
        type: 'move',
        hit: {
          point: point(3, 0, 0),
          normal: point(0, 1, 0),
          targetNodeId: 'wall_1',
        },
      }),
    ).toBe(true)
    expect(change('2d', { type: 'release' })).toBe(true)
    expect(draft).toMatchObject({
      points: [point(0, 0, 0), point(3, 0, 0), point(2, 0, 2)],
      vertexDrag: null,
      hover: null,
    })

    expect(change('2d', { type: 'close', preferred: point(0, 1, 0) })).toBe(true)
    expect(save()).toBeTruthy()
    expect(useScene.temporal.getState().pastStates.length).toBe(pastCount + 1)
  })

  test('inserts a midpoint transiently and removes it again on cancel', () => {
    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0))
    add('3d', point(4, 0, 0))
    add('3d', point(4, 0, 4))
    const pastCount = useScene.temporal.getState().pastStates.length

    expect(change('3d', { type: 'grip', index: 0, insert: true })).toBe(true)
    expect(draft).toMatchObject({
      points: [point(0, 0, 0), point(2, 0, 0), point(4, 0, 0), point(4, 0, 4)],
      vertexDrag: {
        owner: '3d',
        index: 1,
        originalPoint: point(2, 0, 0),
        inserted: true,
      },
    })
    expect(useScene.temporal.getState().pastStates.length).toBe(pastCount)

    expect(change('3d', { type: 'cancel' })).toBe(true)
    expect(draft).toMatchObject({
      points: [point(0, 0, 0), point(4, 0, 0), point(4, 0, 4)],
      vertexDrag: null,
    })
    expect(useScene.temporal.getState().pastStates.length).toBe(pastCount)
  })

  test('keeps a dragged midpoint insertion and commits it with the polygon', () => {
    draft = emptyMeasurement('area')
    add('2d', point(0, 0, 0))
    add('2d', point(4, 0, 0))
    add('2d', point(4, 0, 4))

    expect(change('2d', { type: 'grip', index: 2, insert: true })).toBe(true)
    expect(
      change('2d', {
        type: 'move',
        hit: {
          point: point(1, 0, 2),
          normal: point(0, 1, 0),
          targetNodeId: 'slab_1',
        },
      }),
    ).toBe(true)
    expect(change('2d', { type: 'release' })).toBe(true)
    expect(draft.points).toEqual([point(0, 0, 0), point(4, 0, 0), point(4, 0, 4), point(1, 0, 2)])

    expect(change('2d', { type: 'close', preferred: point(0, 1, 0) })).toBe(true)
    const measurementId = save()
    const measurement = measurementId ? useScene.getState().nodes[measurementId] : null
    expect(measurement?.type).toBe('measurement')
    if (measurement?.type !== 'measurement' || measurement.measurement.kind !== 'area') return
    expect(measurement.measurement.base).toHaveLength(4)
  })

  test('rejects midpoint insertion for distances and incomplete polygons', () => {
    add('3d', point(0, 0, 0))
    expect(change('3d', { type: 'grip', index: 0, insert: true })).toBe(false)

    draft = emptyMeasurement('area')
    add('3d', point(0, 0, 0))
    add('3d', point(2, 0, 0))
    expect(change('3d', { type: 'grip', index: 0, insert: true })).toBe(false)
  })
})
