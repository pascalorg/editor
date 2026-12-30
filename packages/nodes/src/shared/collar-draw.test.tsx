import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createSceneApi,
  DuctSegmentNode,
  DuctTerminalNode,
  emitter,
  LevelNode,
  type PipeFittingNode,
  PipeSegmentNode,
  PipeTrapNode,
  registerNode,
  useScene,
} from '@pascal-app/core'
import {
  type EditorGridEvent,
  PlacementFamilyTool,
  RegistryToolProvider,
  useDrawingFamilyPreview,
  useEditor,
  useInteractionScope,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { Html } from '@react-three/drei'
import { useThree } from '@react-three/fiber'
import { act, create } from '@react-three/test-renderer'
import type { ReactElement, ReactNode } from 'react'
import { click as press } from '../__tests__/press-click'
import { ductFittingDefinition } from '../duct-fitting/definition'
import { activateDuctCollarContinuation } from '../duct-segment/continuation'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { ductTerminalDefinition } from '../duct-terminal/definition'
import { pipeFittingDefinition } from '../pipe-fitting/definition'
import { activatePipeCollarContinuation } from '../pipe-segment/continuation'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { pipeGrade } from '../pipe-segment/slope'
import { pipeTrapDefinition } from '../pipe-trap/definition'

type Vec3 = readonly [number, number, number]

const building = BuildingNode.parse({})
const level = LevelNode.parse({ parentId: building.id })
const trap = PipeTrapNode.parse({
  parentId: level.id,
  position: [0, 0.5, 0],
  diameter: 1.5 * 0.0254,
  pipeMaterial: 'abs',
})
const diffuser = DuctTerminalNode.parse({
  parentId: level.id,
  position: [4, 2.7, 0],
  mount: 'ceiling',
  terminalType: 'diffuser',
})
const trapPort = (id: 'inlet' | 'outlet') =>
  pipeTrapDefinition.ports!(trap).find((p) => p.id === id)!

const labels: unknown[] = []
const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (node && typeof node === 'object') {
    const element = node as { props?: { children?: unknown }; children?: unknown }
    return textOf(element.props?.children ?? element.children)
  }
  return ''
}
const shown = () => labels.map(textOf).join(' | ')

// A plan view at 100 px per metre, so a pointer on a collar snaps to it.
const plan = (x: number, z: number): EditorGridEvent => ({
  position: [x, 0, z],
  localPosition: [x, 0, z],
  screenProjection: { pointer: [x * 100, z * 100], localToScreen: [100, 0, 0, 100, 0, 0] },
  nativeEvent: {} as EditorGridEvent['nativeEvent'],
})
const move = (x: number, z: number) =>
  act(async () => {
    emitter.emit('grid:move', plan(x, z))
    await new Promise(requestAnimationFrame)
  })
const click = (x: number, z: number) => act(async () => press('grid:click', plan(x, z)))
const setRunDefaults = (kind: 'pipe-segment' | 'duct-segment', patch: Record<string, unknown>) =>
  act(async () => {
    const editor = useEditor.getState()
    editor.setToolDefaults(kind, { ...editor.toolDefaults[kind], ...patch })
  })
const runDefaults = (kind: 'pipe-segment' | 'duct-segment') =>
  useEditor.getState().toolDefaults[kind] ?? {}
const pipes = () =>
  Object.values(useScene.getState().nodes).filter(
    (node): node is PipeSegmentNode => node.type === 'pipe-segment',
  )
const fittings = () =>
  Object.values(useScene.getState().nodes).filter(
    (node): node is PipeFittingNode => node.type === 'pipe-fitting',
  )
const ducts = () =>
  Object.values(useScene.getState().nodes).filter(
    (node): node is DuctSegmentNode => node.type === 'duct-segment',
  )
const expectPoint = (actual: Vec3 | undefined, expected: Vec3) => {
  expect(actual).toBeDefined()
  for (let i = 0; i < 3; i++) expect(actual![i]).toBeCloseTo(expected[i]!, 6)
}

function Viewport() {
  const gl = useThree((state) => state.gl)
  gl.domElement.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 100 * 0.0254, height: 100 * 0.0254 }) as DOMRect
  return null
}
const mountTool = (tool: ReactElement) =>
  create(
    <RegistryToolProvider
      value={{
        activeLevelId: level.id,
        isCameraDragging: () => false,
        sceneApi: createSceneApi(useScene),
        selectNode: () => {},
        unit: 'metric',
      }}
    >
      <Viewport />
      {tool}
    </RegistryToolProvider>,
  )

const globals = [
  'window',
  'document',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
] as const
let savedGlobals: (PropertyDescriptor | undefined)[] = []
let savedScope: ReturnType<typeof useInteractionScope.getState>
let htmlLabels: ReturnType<typeof spyOn>
let savedViewer: ReturnType<typeof useViewer.getState>
beforeEach(() => {
  savedViewer = useViewer.getState()
  useViewer.getState().setSelection({ levelId: level.id, buildingId: building.id })
  savedGlobals = globals.map((name) => Object.getOwnPropertyDescriptor(globalThis, name))
  // Key listeners attach to window; labels portal into document.body.
  for (const [name, value] of [
    ['window', new EventTarget()],
    ['requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)],
    ['cancelAnimationFrame', clearTimeout],
    ['document', { body: { nodeType: 1, style: {} } }],
    ['IS_REACT_ACT_ENVIRONMENT', true],
  ] as const)
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  savedScope = useInteractionScope.getState()
  labels.length = 0
  htmlLabels = spyOn(
    Html as unknown as { render: (props: { children?: ReactNode }) => ReactNode },
    'render',
  ).mockImplementation((props) => {
    labels.push(props.children)
    return null
  })
  for (const definition of [
    pipeSegmentDefinition,
    pipeFittingDefinition,
    pipeTrapDefinition,
    ductSegmentDefinition,
    ductFittingDefinition,
    ductTerminalDefinition,
  ])
    registerNode(definition as never)
  useScene.setState({
    nodes: {
      [building.id]: { ...building, children: [level.id] },
      [level.id]: { ...level, children: [trap.id, diffuser.id] },
      [trap.id]: trap,
      [diffuser.id]: diffuser,
    } as Record<AnyNodeId, AnyNode>,
    rootNodeIds: [building.id],
    dirtyNodes: new Set(),
    readOnly: false,
  })
  useEditor.setState({
    mode: 'build',
    toolDefaults: {},
    magneticSnap: true,
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, wall: 'lines' },
  })
})
afterEach(() => {
  useViewer.setState(savedViewer, true)
  htmlLabels.mockRestore()
  useInteractionScope.setState(savedScope, true)
  globals.forEach((name, index) => {
    const saved = savedGlobals[index]
    if (saved) Object.defineProperty(globalThis, name, saved)
    else Reflect.deleteProperty(globalThis, name)
  })
})

const run = {
  parentId: level.id,
  path: [
    [0, 0, 2],
    [2, 0, 2],
  ],
}
const duct = DuctSegmentNode.parse({ ...run, shape: 'round', diameter: 0.2032 })
const pipe = PipeSegmentNode.parse({ ...run, diameter: 0.0762 })
const outlet = PipeTrapNode.parse({ parentId: level.id, position: [1.83744, -0.04064, 2] })
const register = DuctTerminalNode.parse({
  parentId: level.id,
  mount: 'wall',
  position: [2, 0, 2.12],
})

for (const layout of ['2d', 'split'] as const)
  for (const [tool, target, port, inches, from, cursor, feedback] of [
    ['pipe-segment', pipe, 'end', 3, [2, 4], [2, 0, 2.08382], 'Matching system and size: waste'],
    ['pipe-segment', outlet, 'outlet', 4, [4, 2], [2.22352, 0, 2], 'Reducer needed: 4″ / 2″'],
    ['duct-segment', duct, 'end', 8, [2, 4], [2, 0, 2.254], 'Matching system and size: supply'],
    ['duct-segment', duct, 'end', 6, [4, 2], [2.508, 0, 2], 'Reducer needed: 6″ / 8″'],
    [
      'duct-segment',
      DuctSegmentNode.parse({ ...run, shape: 'rect' }),
      'end',
      6,
      [4, 2],
      [2.758294307823114, 0, 2],
      '14 × 8 in rect → Ø6 in',
    ],
    ['duct-segment', register, 'collar', 8, [2, 0], [2, 0, 1.619], 'Reducer needed: 8″ / 6″'],
  ] as const)
    test(`${layout} plan keeps the ${inches}″ ${tool} snap on the ${target.type} ${port} with ${feedback}`, async () => {
      useScene.getState().createNode(target, level.id)
      useEditor.getState().setViewMode(layout)
      useEditor.getState().setSnappingMode('wall', 'angles')
      useEditor.setState({ tool })
      useEditor.getState().setToolDefaults(tool, {
        routingMode: 'horizontal',
        elevation: 0,
        diameter: inches * 0.0254,
        shape: 'round',
      })
      const renderer = await mountTool(<PlacementFamilyTool />)
      try {
        expect(useDrawingFamilyPreview.getState().preview).toBeNull()
        await click(from[0], from[1])
        labels.length = 0
        await move(2, 2)
        const preview = useDrawingFamilyPreview.getState().preview!
        expectPoint(preview.cursor!, cursor)
        expect(preview.guide).toMatchObject({
          mode: 'snap',
          port: { nodeId: target.id, id: port },
          snap: { x: 200, y: 200 },
        })
        expect(shown()).toContain(feedback)
        expect(renderer.scene.findAllByProps({ color: '#22c55e' }).length).toBeGreaterThan(0)
      } finally {
        await renderer.unmount()
      }
    })

test('a pipe run from a fixed collar leaves along its axis, then takes the chosen grade', async () => {
  const [x, y, z] = trapPort('outlet').position
  useEditor.setState({ tool: 'pipe-segment' })
  useEditor.getState().setToolDefaults('pipe-segment', {
    system: 'waste',
    fall: 'sloped',
    gradePercent: 2,
  })
  const renderer = await mountTool(<PlacementFamilyTool />)
  try {
    await move(x, z)
    await click(x, z)
    // The horizontal outlet is level, so the run adopts that.
    expect(runDefaults('pipe-segment')).toMatchObject({ fall: 'level', gradePercent: 0 })

    await setRunDefaults('pipe-segment', { fall: 'sloped', gradePercent: 2 })
    labels.length = 0
    await move(x + 1, z + 0.4)
    await click(x + 1, z + 0.4)
    expect(pipes()).toHaveLength(0)
    expect(shown()).toContain(
      'The connection elevation conflicts with the chosen grade. Adjust the grade or target elevation.',
    )
    expect(shown()).not.toContain('Fitting clearance')

    await setRunDefaults('pipe-segment', { fall: 'level' })
    await click(x + 1, z + 0.4)
    const [first] = pipes()
    expectPoint(first?.path[0], [x, y, z])
    expectPoint(first?.path.at(-1), [x + 1, y, z])

    await setRunDefaults('pipe-segment', { fall: 'sloped', gradePercent: 2 })
    await move(x + 3, z)
    await click(x + 3, z)
    const second = pipes()[1]
    expectPoint(second?.path[0], [x + 1, y, z])
    expect(pipeGrade(second!.path[0]!, second!.path.at(-1)!)).toBeCloseTo(0.02, 9)
    // A 2% fall turns far less than any bend, so only the open end is capped.
    expect(fittings().map((fitting) => fitting.fittingType)).toEqual(['end-cap'])
  } finally {
    await renderer.unmount()
  }
})

test('a riser drawn from a vertical pipe collar continues on the plan route', async () => {
  const inlet = trapPort('inlet')
  const [x, y, z] = inlet.position
  activatePipeCollarContinuation(trap, inlet)
  expect(runDefaults('pipe-segment')).toMatchObject({ routingMode: 'vertical' })
  const renderer = await mountTool(<PlacementFamilyTool />)
  try {
    await click(x + 0.5, z)
    expect(pipes()).toHaveLength(1)
    expectPoint(pipes()[0]?.path.at(-1), [x, y + 1, z])
    expect(runDefaults('pipe-segment').routingMode).toBe('horizontal')

    await move(x + 1.5, z)
    await click(x + 1.5, z)
    const [riser, across] = pipes()
    expectPoint(riser?.path[0], [x, y, z])
    expectPoint(across?.path.at(-1), [x + 1.5, y + 1, z])
    expect(pipeGrade(across!.path[0]!, across!.path.at(-1)!)).toBeCloseTo(0, 9)

    await setRunDefaults('pipe-segment', { routingMode: 'vertical', targetElevation: y + 2 })
    await click(x + 2, z)
    expect(pipes()).toHaveLength(3)
    expectPoint(pipes()[2]?.path.at(-1), [x + 1.5, y + 2, z])
    expect(runDefaults('pipe-segment').routingMode).toBe('vertical')
  } finally {
    await renderer.unmount()
  }
})

test('a riser drawn from a vertical duct collar continues on the horizontal route', async () => {
  const collar = ductTerminalDefinition.ports!(diffuser)[0]!
  const [x, y, z] = collar.position
  activateDuctCollarContinuation(diffuser, collar)
  expect(runDefaults('duct-segment')).toMatchObject({ routingMode: 'vertical' })
  const renderer = await mountTool(<PlacementFamilyTool />)
  try {
    await click(x + 0.5, z)
    expect(ducts()).toHaveLength(1)
    expectPoint(ducts()[0]?.path.at(-1), [x, y + 1, z])
    expect(runDefaults('duct-segment').routingMode).toBe('horizontal')

    await move(x + 1.5, z)
    await click(x + 1.5, z)
    const [riser, across] = ducts()
    expectPoint(riser?.path[0], [x, y, z])
    expectPoint(across?.path.at(-1), [x + 1.5, y + 1, z])

    await setRunDefaults('duct-segment', { routingMode: 'vertical', targetElevation: y + 2 })
    await click(x + 2, z)
    expect(ducts()).toHaveLength(3)
    expectPoint(ducts()[2]?.path.at(-1), [x + 1.5, y + 2, z])
    expect(runDefaults('duct-segment').routingMode).toBe('vertical')
  } finally {
    await renderer.unmount()
  }
})

test('with snapping off a run still starts on the collar pointed at, and only on that', async () => {
  const [x, y, z] = trapPort('outlet').position
  useEditor.setState({
    tool: 'pipe-segment',
    snappingModeByContext: { ...useEditor.getState().snappingModeByContext, wall: 'off' },
  })
  const renderer = await mountTool(<PlacementFamilyTool />)
  try {
    await click(x + 0.03, z)
    await click(x + 1, z)
    expectPoint(pipes()[0]?.path[0], [x, y, z])
    await act(async () => emitter.emit('tool:cancel'))
    await click(x + 0.08, z + 0.5)
    await click(x + 1, z + 0.5)
    expect(pipes().at(-1)?.path[0]?.[0]).toBeCloseTo(x + 0.08)
  } finally {
    await renderer.unmount()
  }
})
