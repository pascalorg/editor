import { describe, expect, test } from 'bun:test'
import { type AnyNode, type AnyNodeId, LevelNode, type SceneApi, SlabNode } from '@pascal-app/core'
import { slabDefinition } from '../definition'
import { slabInspectorPatch, slabParametrics } from '../parametrics'

function createSceneApi(nodes: Record<string, AnyNode>) {
  const updates: Array<{ id: string; patch: Partial<AnyNode> }> = []
  const sceneApi = {
    nodes: () => nodes,
    get: (id: AnyNodeId) => nodes[id],
    update: (id: AnyNodeId, patch: Partial<AnyNode>) => {
      updates.push({ id, patch })
      if (nodes[id]) nodes[id] = { ...nodes[id], ...patch } as AnyNode
    },
  } as unknown as SceneApi
  return { sceneApi, updates }
}

describe('sloped slab parametrics and uniform handles', () => {
  test('exposes Slope group and rotation actions on manual non-recessed slabs and omits on plate/recessed slabs', () => {
    const level = LevelNode.parse({ id: 'level_slope_ui', children: [] })
    const sloped = SlabNode.parse({
      id: 'slab_slope_ui',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.1,
      thickness: 0.15,
      slope: { direction: 0, pitch: 5 },
    })
    const recessed = SlabNode.parse({
      id: 'slab_recessed_ui',
      parentId: level.id,
      polygon: sloped.polygon,
      elevation: -0.1,
      thickness: 0.1,
      recessed: true,
    })
    const plate = SlabNode.parse({
      id: 'slab_plate_ui',
      parentId: level.id,
      polygon: sloped.polygon,
      plateRole: 'base',
    })
    const { sceneApi } = createSceneApi({
      [level.id]: level,
      [sloped.id]: sloped,
      [recessed.id]: recessed,
      [plate.id]: plate,
    })
    const ctx = {
      sceneApi,
      select: () => {},
      display: { unit: 'metric' as const },
    }

    const slopedGroups = slabParametrics.target!.groups(sloped, ctx)
    const slopeGroup = slopedGroups.find((g) => g.label === 'Slope')
    expect(slopeGroup).toBeDefined()
    expect(slopeGroup!.fields.map((f) => f.key)).toEqual([
      'slopePitch',
      'slopeDirection',
      'slopePreset',
    ])
    expect(slabParametrics.target!.value(sloped, 'slopePitch', ctx)).toBe(5)
    expect(slabParametrics.target!.value(sloped, 'slopeDirection', ctx)).toBe(0)

    const actions = slabParametrics.target!.actions!(sloped, ctx)
    const rotate = actions.find(
      (a) => typeof a.label === 'object' && a.label.id === 'node.slab.panel.rotate90',
    )
    const flip = actions.find(
      (a) => typeof a.label === 'object' && a.label.id === 'node.slab.panel.flipSlope',
    )
    expect(rotate).toBeDefined()
    expect(flip).toBeDefined()

    expect(
      slabParametrics.target!.groups(recessed, ctx).find((g) => g.label === 'Slope'),
    ).toBeUndefined()
    expect(
      slabParametrics.target!.groups(plate, ctx).find((g) => g.label === 'Slope'),
    ).toBeUndefined()
  })

  test('applies pitch, direction, preset, and rotation updates cleanly', () => {
    const level = LevelNode.parse({ id: 'level_slope_patch', height: 4, children: [] })
    const slab = SlabNode.parse({
      id: 'slab_slope_patch',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.1,
      thickness: 0.15,
    })
    const nodes: Record<string, AnyNode> = { [level.id]: level, [slab.id]: slab }
    const { sceneApi, updates } = createSceneApi(nodes)
    const ctx = { sceneApi, select: () => {}, display: { unit: 'metric' as const } }

    const pitchPatch = slabInspectorPatch(slab, { slopePitch: 10 }, nodes)
    expect(pitchPatch?.slope?.pitch).toBeCloseTo(10, 4)

    const sloped = { ...slab, slope: pitchPatch!.slope }
    nodes[slab.id] = sloped
    const dirPatch = slabInspectorPatch(sloped, { slopeDirection: 90 }, nodes)
    expect(dirPatch?.slope?.direction).toBeCloseTo(90, 4)

    const rotated = { ...sloped, slope: dirPatch!.slope }
    nodes[slab.id] = rotated
    const presetPatch = slabInspectorPatch(rotated, { slopePreset: 0 }, nodes)
    expect(presetPatch).toEqual({ slope: undefined })

    const actions = slabParametrics.target!.actions!(rotated, ctx)
    actions
      .find((a) => typeof a.label === 'object' && a.label.id === 'node.slab.panel.rotate90')!
      .onClick(rotated)
    expect(updates.at(-1)?.patch).toMatchObject({ slope: { direction: 180 } })

    const updated = nodes[slab.id] as SlabNode
    actions
      .find((a) => typeof a.label === 'object' && a.label.id === 'node.slab.panel.flipSlope')!
      .onClick(updated)
    expect(updates.at(-1)?.patch).toMatchObject({ slope: { direction: 0 } })
  })

  test('places polygon corner and midpoint handles along the sloped surface plane', () => {
    const level = LevelNode.parse({ id: 'level_slope_handles', children: [] })
    const ramp = SlabNode.parse({
      id: 'slab_slope_handles',
      parentId: level.id,
      polygon: [
        [0, 0],
        [4, 0],
        [4, 2],
        [0, 2],
      ],
      elevation: 0.2,
      thickness: 0.1,
      slope: { direction: 0, pitch: 45 }, // y(x, z) = 0.2 + x
    })
    const { sceneApi } = createSceneApi({ [level.id]: level, [ramp.id]: ramp })
    const handles =
      typeof slabDefinition.handles === 'function'
        ? slabDefinition.handles(ramp, sceneApi)
        : (slabDefinition.handles ?? [])

    const lowCorner = handles.find((h) => h.kind === 'point' && h.field === 'polygon.0')
    const highCorner = handles.find((h) => h.kind === 'point' && h.field === 'polygon.1')
    expect(lowCorner?.placement.position(ramp, sceneApi)[1]).toBeCloseTo(0.2, 4)
    expect(highCorner?.placement.position(ramp, sceneApi)[1]).toBeCloseTo(4.2, 4)

    const topEdgeAdd = handles.find(
      (h) => h.kind === 'point' && h.role === 'add' && h.becomes === 'polygon.1',
    )
    expect(topEdgeAdd?.placement.position(ramp, sceneApi)[1]).toBeCloseTo(2.2, 4)
  })
})
