import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  type AnyNode,
  BuildingNode,
  clearSceneHistory,
  createSceneApi,
  type DownspoutNode,
  downspoutLink,
  downspoutMount,
  GutterNode,
  LevelNode,
  nodeRegistry,
  outletLink,
  type ParamListItem,
  placementHitHost,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  useLiveNodeOverrides,
  useScene,
} from '@pascal-app/core'
import { createPlacementFamilyGesture } from '@pascal-app/editor'
import { downspoutDefinition } from '../downspout/definition'
import { gutterDefinition } from '../gutter/definition'

const building = BuildingNode.parse({ id: 'building_drain' })
const level = LevelNode.parse({ id: 'level_drain', parentId: building.id })
let restore: () => void
beforeEach(() => {
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  registerNode(gutterDefinition)
  registerNode(downspoutDefinition)
  const roof = RoofNode.parse({ id: 'roof_drain', parentId: level.id })
  const segment = RoofSegmentNode.parse({
    id: 'rseg_drain',
    parentId: roof.id,
    width: 8,
    depth: 6,
    pitch: 30,
    wallHeight: 3,
  })
  useScene
    .getState()
    .setScene(Object.fromEntries([building, level].map((n) => [n.id, n])), [building.id])
  useScene
    .getState()
    .createNodes([roof, segment].map((node) => ({ node, parentId: node.parentId! })))
  useScene.getState().invalidateHydration()
  clearSceneHistory()
})
afterEach(() => restore())

const segment = () => useScene.getState().nodes['rseg_drain' as never] as AnyNode
const at = (x: number) => ({
  host: segment(),
  feature: 'slope:front',
  point: [x, 3.5, 2.5] as [number, number, number],
  parentId: level.id,
  gridStep: 0,
  view: '3d' as const,
})

function place(kind: 'gutter' | 'downspout', x: number, commit = true) {
  const definition = kind === 'gutter' ? gutterDefinition : downspoutDefinition
  const node = definition.schema.parse(definition.defaults())
  const controller = createPlacementFamilyGesture({ node, definition: definition.placement! })
  const gesture = controller.start()
  gesture.preview(at(x))
  const proposal = controller.proposal()!
  const runs = useScene.document.byKind('gutter')
  const overridden = runs.length ? useLiveNodeOverrides.getState().get(runs[0]!.id) : undefined
  if (commit) gesture.commit()
  else gesture.cancel()
  return { proposal, overridden, selection: commit ? controller.selection() : [] }
}
const gutter = () => useScene.document.byKind('gutter')[0] as GutterNode
const downspouts = () => useScene.document.byKind('downspout') as DownspoutNode[]

test('a downspout on a bare run drills its outlet in the same single undo, without preview writes', () => {
  place('gutter', 0)
  clearSceneHistory()
  const before = structuredClone(gutter())
  let writes = 0
  const stop = useScene.subscribe(() => writes++)
  const preview = place('downspout', 0.5, false)
  stop()
  expect(writes).toBe(0)
  expect(preview.proposal.valid).toBe(true)
  expect(gutter()).toEqual(before)
  // The ghost drops from the outlet the plan drills, published only as a transient override.
  expect(preview.overridden?.outlets).toEqual([
    expect.objectContaining({
      id: downspoutMount(preview.proposal.node as DownspoutNode).outletId,
    }),
  ])

  const { proposal, selection } = place('downspout', 0.5)
  const [downspout] = downspouts()
  expect(downspout).toMatchObject({
    links: [downspoutLink(before.id, downspoutMount(proposal.node as DownspoutNode).outletId!)],
    lengthMode: 'to-ground',
    parentId: 'rseg_drain',
  })
  expect(downspout).not.toHaveProperty('position')
  expect(downspout).not.toHaveProperty('surfaceBinding')
  expect(selection).toEqual([downspout!.id])
  const outlet = gutter().outlets.find((o) => o.id === downspoutMount(downspout!).outletId)!
  expect(outlet.offset).toBeCloseTo(0.5, 1)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(downspouts()).toHaveLength(0)
  expect(gutter()).toEqual(before)
})

test('a free outlet near the pointer is drained instead of drilling another; an occupied one is not', () => {
  place('gutter', 0)
  place('downspout', 0.5)
  const drilled = downspoutMount(downspouts()[0]!).outletId
  // The first downspout's outlet is taken: a second one beside it drills its own.
  place('downspout', 0.6)
  expect(gutter().outlets).toHaveLength(2)
  const first = downspouts()[0]!
  const before = structuredClone(gutter())
  expect(before.links).toContainEqual(outletLink(first.id, drilled!))
  useScene.getState().deleteNode(first.id)
  expect(gutter().outlets.map((o) => o.id)).not.toContain(drilled)
  expect(gutter().links).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(gutter()).toEqual(before)
  expect(downspouts()).toContainEqual(first)
  useScene.temporal.getState().redo()
  expect(gutter().outlets).toHaveLength(1)
  // A separately authored, free bore can be reused without moving it.
  useScene.getState().updateNode(before.id, { outlets: before.outlets })
  const outlets = structuredClone(gutter().outlets)
  place('downspout', 0.45)
  expect(gutter().outlets).toEqual(outlets)
  expect(downspouts().map((d) => downspoutMount(d).outletId)).toContain(drilled)
})

test('a downspout away from any gutter is refused with a reason', () => {
  const { proposal } = place('downspout', 3, false)
  expect(proposal.valid).toBe(false)
  expect(proposal.reason).toBe('Place a downspout on a gutter.')
  expect(downspouts()).toHaveLength(0)
})

const context = () => {
  const selected: string[] = []
  return {
    selected,
    value: {
      sceneApi: createSceneApi(useScene),
      subId: null,
      select: (id: string) => selected.push(id),
    },
  }
}

/** The row of the first outlet a gutter or a downspout shows. */
function outletRow(target: unknown, node: AnyNode, value: unknown) {
  const { groups } = target as {
    groups: (node: AnyNode, value: unknown) => { label: string; fields: { kind: string }[] }[]
  }
  const group = groups(node, value).find(({ label }) => label === 'Outlet')!
  return (group.fields[0] as unknown as { items: ParamListItem[] }).items[0]!
}

test('an outlet row goes to its downspout; one that drains nothing says so', () => {
  place('gutter', 0)
  place('downspout', 0.5)
  const target = gutterDefinition.parametrics!.target!
  const { selected, value } = context()
  outletRow(target, gutter(), value).onSelect!()
  expect(selected).toEqual([downspouts()[0]!.id])
  const bare = GutterNode.parse({ outlets: [{ id: 'outlet_free', offset: 0 }] })
  const free = outletRow(target, bare, value)
  expect(free.onSelect).toBeUndefined()
  expect(free.detail).toMatchObject({ message: 'No downspout' })
})

test('the downspout’s Offset row slides the outlet on the gutter, before it is written', () => {
  place('gutter', 0)
  place('downspout', 0.5)
  const [downspout] = downspouts()
  const own = downspoutDefinition.parametrics!.target!
  const { value } = context()
  const patch = { 'outlet.offset': -0.25 }
  expect(own.preview(downspout!, patch, value as never)).toBeNull()
  const [[id, shown] = []] = own.previewOverrides!(downspout!, patch, value as never)
  expect(id).toBe(gutter().id)
  expect(shown).toMatchObject({ outlets: [{ offset: -0.25 }] })
  expect(gutter().outlets[0]!.offset).toBeCloseTo(0.5, 1)
})

/** A gutter run placed by hand, and a downspout pointed at a spot of it, in the run's own frame. */
function onRun(data: Partial<GutterNode>, [x, z]: [number, number], pointed?: AnyNode) {
  const run = GutterNode.parse({ name: 'Gutter', parentId: 'rseg_drain', length: 4, ...data })
  useScene.getState().createNode(run, 'rseg_drain' as never)
  const node = downspoutDefinition.schema.parse(downspoutDefinition.defaults())
  const controller = createPlacementFamilyGesture({
    node,
    definition: downspoutDefinition.placement!,
  })
  const gesture = controller.start()
  const cos = Math.cos(run.rotation)
  const sin = Math.sin(run.rotation)
  const local: [number, number, number] = [x, 0, z]
  const inSegment: [number, number, number] = [
    run.position[0] + x * cos + z * sin,
    run.position[1],
    run.position[2] - x * sin + z * cos,
  ]
  gesture.preview({
    host: pointed ?? run,
    ...(!pointed && { feature: 'run' }),
    point: pointed ? inSegment : local,
    parentId: level.id,
    gridStep: 0,
    view: '3d',
  })
  gesture.commit()
  const made = downspouts().at(-1)
  const mount = made && downspoutMount(made)
  const host = mount && (useScene.document.get(mount.gutterId as never) as GutterNode)
  return {
    run,
    host,
    offset: host?.outlets.find((outlet) => outlet.id === mount!.outletId)?.offset,
  }
}

test('a downspout lands on the run itself: past the eave, off it, round a curve, under glass', () => {
  // Drawn out past the roof's edge at x 4.
  const extended = onRun({ position: [3, 3, 3.3] }, [1.9, 0.05])
  expect(extended.host?.id).toBe(extended.run.id)
  expect(extended.offset).toBeCloseTo(1.9)
  // Moved a metre out from the eave.
  const displaced = onRun({ position: [-2, 2, 4.4] }, [-0.5, 0.05])
  expect(displaced.host?.id).toBe(displaced.run.id)
  expect(displaced.offset).toBeCloseTo(-0.5)
  // Along the arc, not along the straight eave under it.
  const arc = { centerX: 0, centerZ: -3, radius: 3 }
  const curved = onRun({ position: [0, 3, 0], arc }, [
    3 * Math.sin(0.5),
    -3 + 3 * Math.cos(0.5) + 0.05,
  ])
  expect(curved.host?.id).toBe(curved.run.id)
  expect(Math.abs(curved.offset!)).toBeCloseTo(1.5, 1)
  // A glazed plane has no eave lines to snap to.
  useScene.getState().updateNode('rseg_drain' as never, { roofSystem: 'glazed' } as never)
  const glazed = onRun({ position: [0, 3, -3.3], rotation: Math.PI }, [0.7, 0.05])
  expect(glazed.host?.id).toBe(glazed.run.id)
  expect(glazed.offset).toBeCloseTo(0.7)
})

test('of two runs one over the other, the one pointed at takes the downspout', () => {
  const upper = GutterNode.parse({
    id: 'gutter_upper',
    parentId: 'rseg_drain',
    position: [0, 3, 3.3],
    length: 4,
  })
  useScene.getState().createNode(upper, 'rseg_drain' as never)
  const lower = onRun({ position: [0.2, 2.6, 3.3] }, [0.4, 0.05])
  expect(lower.host?.id).toBe(lower.run.id)
  expect((useScene.document.get(upper.id) as GutterNode).outlets).toEqual([])
})

test('the gutter and its downspout show the same outlet row; edits clamp and detach once', () => {
  place('gutter', 0)
  place('downspout', 0.5)
  const [downspout] = downspouts()
  const run = gutter()
  const target = gutterDefinition.parametrics!.target!
  const { value } = context()
  const rows = target.groups(run, value as never).filter((group) => group.label === 'Outlet')
  expect(rows.map(({ fields }) => fields.map(({ kind }) => kind))).toEqual([
    ['list', 'number', 'number'],
  ])
  const outletKey = String(rows[0]!.fields[1]!.key)
  expect(target.value(run, outletKey, value as never)).toBeCloseTo(0.5, 1)
  const own = downspoutDefinition.parametrics!.target!
  expect(own.value(downspout!, 'outlet.offset', value as never)).toBeCloseTo(0.5, 1)
  // Past the end the outlet stops inside the cap, and a hand-placed outlet is no longer generated.
  useScene.getState().updateNode(run.id, {
    outlets: run.outlets.map((o) => ({ ...o, generatedBy: 'default-downspout' as const })),
  })
  clearSceneHistory()
  own.commit(downspout!, { 'outlet.offset': 5 }, value as never)
  const moved = gutter().outlets[0]!
  expect(moved.offset).toBeCloseTo(run.length / 2 - 0.1)
  expect(moved.generatedBy).toBeUndefined()
  expect(target.value(gutter(), outletKey, value as never)).toBeCloseTo(moved.offset)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
})

test('Add downspout drills a spread-out outlet and ✕ removes outlet and downspout in one undo', () => {
  place('gutter', 0)
  const target = gutterDefinition.parametrics!.target!
  const { selected, value } = context()
  const add = target.actions!(gutter(), value as never).find((a) => a.label === 'Add downspout')!
  add.onClick(gutter())
  add.onClick(gutter())
  expect(downspouts()).toHaveLength(2)
  expect(selected).toEqual(downspouts().map((d) => d.id))
  const offsets = gutter().outlets.map((o) => o.offset)
  expect(new Set(offsets).size).toBe(2)
  clearSceneHistory()
  outletRow(target, gutter(), value).onRemove!()
  expect(gutter().outlets).toHaveLength(1)
  expect(downspouts()).toHaveLength(1)
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(downspouts()).toHaveLength(2)
  // The downspout's own row removes it with its outlet as well.
  const [first] = downspouts()
  const own = downspoutDefinition.parametrics!.target!
  outletRow(own, first!, value).onRemove!()
  expect(selected.at(-1)).toBe(gutter().id)
  expect(downspouts().map((d) => d.id)).not.toContain(first!.id)
  expect(gutter().outlets.map((o) => o.id)).not.toContain(downspoutMount(first!).outletId)
})

test('anything else pointed at the gutter goes on its roof', () => {
  place('gutter', 0)
  const nodes = useScene.getState().nodes
  const hit = placementHitHost(gutter(), [0.5, 2.9, 3.2], nodes, false)
  expect(hit.host.id).toBe('rseg_drain')
})

test.each(['copy', 'preset'])(
  'a downspout put on a run as a %s drains it as a new one does',
  (as) => {
    place('gutter', 0)
    place('downspout', 0.5)
    const source = downspouts()[0]!
    const { id: _id, links: _links, parentId: _parentId, ...fields } = source
    const draft = downspoutDefinition.schema.parse({
      ...(as === 'copy' ? fields : downspoutDefinition.defaults()),
      parentId: as === 'copy' ? 'rseg_drain' : level.id,
      standoff: 0.2,
      metadata: { isNew: true },
    }) as DownspoutNode
    useScene.getState().createNode(draft, draft.parentId as never)
    const controller = createPlacementFamilyGesture({
      node: draft,
      definition: downspoutDefinition.placement!,
      moving: true,
    })
    const gesture = controller.start()
    gesture.preview(at(-0.5))
    gesture.commit()
    const put = useScene.getState().nodes[controller.committedId() as never] as DownspoutNode
    expect(
      downspouts()
        .map(({ id }) => id)
        .sort(),
    ).toEqual([source.id, put.id].sort())
    const { gutterId, outletId } = downspoutMount(put)
    expect(put).toMatchObject({ parentId: 'rseg_drain', standoff: 0.2 })
    expect(gutterId).toBe(gutter().id)
    expect(gutter().outlets.find(({ id }) => id === outletId)?.offset).toBeCloseTo(-0.5, 1)
    expect(gutter().links).toEqual([
      outletLink(source.id, downspoutMount(source).outletId!),
      outletLink(put.id, outletId!),
    ])
  },
)
