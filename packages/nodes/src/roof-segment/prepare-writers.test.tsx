import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import * as core from '@pascal-app/core'
import * as editor from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { roofTarget } from '../roof/inspector'
import { roofSegmentDefinition } from './definition'
import { roofSegmentTarget } from './inspector'

const { BuildingNode, LevelNode, RoofNode, RoofSegmentNode, useScene } = core
let restore = () => {}
let restoreAdmission = () => {}
beforeEach(() => {
  const scene = useScene.getState(),
    viewer = useViewer.getState(),
    ui = editor.useEditor.getState()
  const history = useScene.temporal.getState()
  restore = () => {
    useScene.setState(scene, true)
    useViewer.setState(viewer, true)
    editor.useEditor.setState(ui, true)
    useScene.temporal.setState(history, true)
  }
  useViewer.setState({ unit: 'metric' })
})
afterEach(() => {
  restoreAdmission()
  restore()
})
const snapshot = () =>
  structuredClone({
    nodes: useScene.getState().nodes,
    materials: useScene.getState().materials,
    collections: useScene.getState().collections,
    selection: useViewer.getState().selection,
  })

function seed(layers = false) {
  const building = BuildingNode.parse({})
  const ground = LevelNode.parse({ parentId: building.id, level: 0, height: 3 })
  const host = LevelNode.parse({ parentId: building.id, level: 1, metadata: { role: 'roof' } })
  const roof = RoofNode.parse({ parentId: host.id, support: { kind: 'level' } })
  const chosen = core.ROOF_BUILD_UP_PRESETS[2]!
  const plane = RoofSegmentNode.parse({
    parentId: roof.id,
    roofType: 'gable',
    width: 4,
    depth: 2,
    ...(layers ? core.roofBuildUpPatch(chosen.buildUp) : {}),
  })
  const companion = RoofSegmentNode.parse({
    parentId: roof.id,
    roofType: 'gable',
    position: [6, 0, 0],
  })
  const vents = core.createDefaultRidgeVentsForSegment(plane)
  plane.children = vents.map((vent) => vent.id)
  roof.children = [plane.id, companion.id]
  host.children = [roof.id]
  building.children = [ground.id, host.id]
  useScene.setState({
    nodes: Object.fromEntries(
      [building, ground, host, roof, plane, companion, ...vents].map((node) => [node.id, node]),
    ),
    rootNodeIds: [building.id],
    materials: {},
    collections: {},
    dirtyNodes: new Set(),
    readOnly: false,
  })
  useScene.temporal.getState().resume()
  core.clearSceneHistory()
  useViewer
    .getState()
    .setSelection({ buildingId: building.id, levelId: host.id, selectedIds: [plane.id] })
  // OLD-policy consumer test, not a simulated geometric policy oracle: only the existing
  // public admission outcome is controlled. Every UI callback and accepted writer stays native.
  const realSeat = core.seatRoofs
  const gate = { refuse: true, observations: [] as ReturnType<typeof snapshot>[] }
  const spy = spyOn(core, 'seatRoofs').mockImplementation((nodes, changes) => {
    gate.observations.push(snapshot())
    return gate.refuse
      ? { kind: 'refuse', code: 'storey_above', storeyAboveId: 'level_controlled' }
      : realSeat(nodes, changes)
  })
  restoreAdmission = () => spy.mockRestore()
  return { roof, plane, companion, vents, chosen, gate }
}
function rejected(before: ReturnType<typeof snapshot>, f: ReturnType<typeof seed>) {
  expect(f.gate.observations.length).toBeGreaterThan(0)
  for (const observation of f.gate.observations) expect(observation).toEqual(before)
  expect(snapshot()).toEqual(before)
  expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  expect(useScene.temporal.getState().futureStates).toHaveLength(0)
  f.gate.refuse = false
}
function undoTo(before: ReturnType<typeof snapshot>) {
  expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  useScene.temporal.getState().undo()
  expect(snapshot()).toEqual(before)
}
const context = () => ({ sceneApi: core.createSceneApi(useScene), view: {}, setView: () => {} })
const stored = <N extends core.AnyNode>(node: N) => useScene.getState().nodes[node.id] as N
const conical = (plane: core.RoofSegmentNode) =>
  roofSegmentTarget.commit!(stored(plane), { roofType: 'conical' }, context())
function applyAll(plane: core.RoofSegmentNode) {
  const [action] = roofSegmentTarget.actions!(stored(plane), context()).filter(
    ({ label }) => typeof label === 'object' && label.id.endsWith('applyToAllPlanesOfThis'),
  )
  expect(action).toBeDefined()
  action!.onClick(stored(plane))
}

test('the conical choice admits shape and vent deletion together, or neither', () => {
  const f = seed()
  expect(f.vents.length).toBeGreaterThan(0)
  const before = snapshot()
  conical(f.plane)
  rejected(before, f)
  conical(f.plane)
  expect(useScene.getState().nodes[f.plane.id]).toMatchObject({
    roofType: 'conical',
    depth: 4,
    conicalFullCircle: true,
  })
  for (const vent of f.vents) expect(useScene.getState().nodes[vent.id]).toBeUndefined()
  undoTo(before)
})
test('applying layers to all planes does not partially publish a refused roof batch', () => {
  const f = seed(true)
  expect(f.companion.buildUp).toBeUndefined()
  const before = snapshot()
  applyAll(f.plane)
  rejected(before, f)
  applyAll(f.plane)
  for (const plane of [f.plane, f.companion])
    expect(useScene.getState().nodes[plane.id]).toMatchObject(
      core.roofBuildUpPatch(f.chosen.buildUp),
    )
  undoTo(before)
})
test('a multi-selection preset prepares its whole batch before history or publication', () => {
  const f = seed()
  const controls = editor.getNodePanelModel(roofSegmentDefinition)!.multiControls!({
    selection: [f.plane, f.companion],
    nodes: useScene.getState().nodes,
  })
  const preset = controls.find((control) => 'options' in control && control.section === 'Layers')!
  expect(preset).toBeDefined()
  if (!('options' in preset)) throw new Error('Native layers choice missing')
  const before = snapshot()
  preset.onChange(f.chosen.id)
  rejected(before, f)
  preset.onChange(f.chosen.id)
  for (const plane of [f.plane, f.companion])
    expect(useScene.getState().nodes[plane.id]).toMatchObject(
      core.roofBuildUpPatch(f.chosen.buildUp),
    )
  undoTo(before)
})
test('a whole-roof inspector field admits all planes before changing any', () => {
  const f = seed()
  useViewer.getState().setSelection({ selectedIds: [f.roof.id] })
  const change = () => roofTarget.commit!(stored(f.roof), { gableOverhang: 0.4 }, context())
  const before = snapshot()
  change()
  rejected(before, f)
  change()
  for (const plane of [f.plane, f.companion])
    expect(useScene.getState().nodes[plane.id]).toMatchObject({ gableOverhang: 0.4 })
  undoTo(before)
})
test('a released width arrow admits its plane before it writes', () => {
  const f = seed()
  const handles = roofSegmentDefinition.handles!
  const scene = core.createSceneApi(useScene)
  const [arrow] = (typeof handles === 'function' ? handles(f.plane, scene) : handles).filter(
    (handle) => handle.kind === 'extent' && handle.axis === 'x',
  )
  if (arrow?.kind !== 'extent') throw new Error('Width arrow missing')
  const before = snapshot()
  arrow.commit!(f.plane, { width: 5 }, scene)
  rejected(before, f)
  arrow.commit!(f.plane, { width: 5 }, scene)
  expect(stored(f.plane)).toMatchObject({ width: 5 })
  undoTo(before)
})
test('a refused edit says why', () => {
  const f = seed()
  editor.useFloorplanMode.setState({ notice: null })
  conical(f.plane)
  expect(editor.useFloorplanMode.getState().notice?.message).toContain('storey above')
})
