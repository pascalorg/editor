import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  createSceneApi,
  DuctFittingNode,
  DuctSegmentNode,
  type ExtentHandle,
  getPipeTrapPorts,
  LevelNode,
  nodeRegistry,
  PipeFittingNode,
  PipeSegmentNode,
  PipeTrapNode,
  type PlacedDefinition,
  registerNode,
  SiteNode,
  TUNING,
  useLiveNodeOverrides,
  useLiveTransforms,
  useScene,
} from '@pascal-app/core'
import {
  createPlacementFamilyGesture,
  placeNode,
  ROTATE_HANDLE_DRAG_LABEL,
  useEditor,
  useInteractionScope,
  usePlacementPreview,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { type Mesh, Quaternion, Vector3 } from 'three'
import {
  createAngleDrag,
  createExtentDrag,
} from '../../../editor/src/components/editor/handles/descriptor-drag'
import { ductFittingDefinition } from '../duct-fitting/definition'
import { getDuctFittingPorts } from '../duct-fitting/ports'
import { ductSegmentDefinition } from '../duct-segment/definition'
import { buildDuctSegmentGeometry } from '../duct-segment/geometry'
import { pipeFittingDefinition } from '../pipe-fitting/definition'
import { getPipeFittingPorts } from '../pipe-fitting/ports'
import { pipeSegmentDefinition } from '../pipe-segment/definition'
import { pipeTrapDefinition } from '../pipe-trap/definition'
import { linkedPortFixture } from './linked-ports'

const site = SiteNode.parse({ id: 'site_fit_fam' })
const building = BuildingNode.parse({ id: 'building_fit_fam', parentId: site.id })
const level = LevelNode.parse({ id: 'level_fit_fam', parentId: building.id })
const VIEWS = ['2d', '3d'] as const

let restore: () => void
let previous: {
  editor: ReturnType<typeof useEditor.getState>
  viewer: ReturnType<typeof useViewer.getState>
  scene: ReturnType<typeof useScene.getState>
}

beforeEach(() => {
  previous = {
    editor: useEditor.getState(),
    viewer: useViewer.getState(),
    scene: useScene.getState(),
  }
  restore = nodeRegistry._snapshot()
  nodeRegistry._reset()
  registerNode(ductFittingDefinition)
  registerNode(ductSegmentDefinition)
  registerNode(pipeFittingDefinition)
  registerNode(pipeSegmentDefinition)
  registerNode(pipeTrapDefinition)
  useScene.getState().setScene(
    {
      [site.id]: { ...site, children: [building.id] },
      [building.id]: { ...building, children: [level.id] },
      [level.id]: level,
    } as never,
    [site.id],
  )
  useScene.temporal.getState().clear()
  useInteractionScope.getState().end()
  useViewer.getState().setSelection({ buildingId: building.id, levelId: level.id, selectedIds: [] })
  const modes = useEditor.getState().snappingModeByContext
  useEditor.setState({
    mode: 'select',
    tool: null,
    gridSnapStep: 0.5,
    rotationAxis: 'y',
    snappingModeByContext: {
      ...Object.fromEntries(Object.keys(modes).map((k) => [k, 'grid'])),
      rotation: 'angles',
    },
  } as never)
})

afterEach(() => {
  useScene.document.transient.clearAll()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
  usePlacementPreview.getState().clear()
  useInteractionScope.getState().end()
  restore()
  useEditor.setState(previous.editor)
  useViewer.setState(previous.viewer)
  useScene.setState(previous.scene)
})

const now = <T extends AnyNode>(id: string) => useScene.getState().nodes[id as AnyNodeId] as T
const steps = () => useScene.temporal.getState().pastStates.length

function seed(nodes: AnyNode[]) {
  useScene
    .getState()
    .createNodes(
      nodes.map((node) => ({ node, parentId: (node.parentId ?? level.id) as AnyNodeId })),
    )
  useScene.setState({ nodes: linkedPortFixture(useScene.getState().nodes) })
  useScene.temporal.getState().clear()
}

test('duct-fitting and pipe-fitting use shared placement family and canonical handles with no bespoke tools', () => {
  expect(ductFittingDefinition.placement).toHaveProperty('goesOn')
  expect(pipeFittingDefinition.placement).toHaveProperty('goesOn')
  expect(ductFittingDefinition.tool).toBeUndefined()
  expect(pipeFittingDefinition.tool).toBeUndefined()
  expect(ductFittingDefinition.affordanceTools).toBeUndefined()
  expect(pipeFittingDefinition.affordanceTools).toBeUndefined()
  expect(typeof ductFittingDefinition.handles).toBe('function')
  expect(typeof pipeFittingDefinition.handles).toBe('function')
})

describe.each(VIEWS)(
  'fitting placement, port connect, inline insert, move, Alt detach, turn, cancel, and undo in %s',
  (view) => {
    test.each(['duct-fitting', 'pipe-fitting'] as const)(
      '%s connects to a run port, turns about its declared axis, and undoes in one step',
      (kind) => {
        const def = nodeRegistry.get(kind)!
        const isDuct = kind === 'duct-fitting'
        const run = isDuct
          ? DuctSegmentNode.parse({
              ...ductSegmentDefinition.defaults(),
              id: 'duct-segment_mate',
              parentId: level.id,
              shape: 'round',
              diameter: 10 * 0.0254,
              system: 'return',
              path: [
                [0, 1.5, 0],
                [3, 1.5, 0],
              ],
            })
          : PipeSegmentNode.parse({
              ...pipeSegmentDefinition.defaults(),
              id: 'pipe-segment_mate',
              parentId: level.id,
              diameter: 3 * 0.0254,
              system: 'vent',
              path: [
                [0, 1.5, 0],
                [3, 1.5, 0],
              ],
            })
        seed([run])

        const draft = isDuct
          ? DuctFittingNode.parse({
              ...ductFittingDefinition.defaults(),
              parentId: level.id,
              fittingType: 'elbow',
            })
          : PipeFittingNode.parse({
              ...pipeFittingDefinition.defaults(),
              parentId: level.id,
              fittingType: 'elbow',
            })

        // Turn 45° about X (non-Y axis) while mating onto the run end port.
        const xTurn = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), TUNING.turn.key)
        const gesture = createPlacementFamilyGesture({
          node: draft,
          definition: def.placement as PlacedDefinition,
          moving: false,
        })
        const running = gesture.start()
        running.preview({
          point: [3, view === '3d' ? 1.5 : 0, 0],
          parentId: level.id,
          view,
          gridStep: 0.5,
          rotationDelta: [xTurn.x, xTurn.y, xTurn.z, xTurn.w],
        })
        const proposed = gesture.proposal()!
        expect(proposed.valid).toBe(true)
        const ports = isDuct
          ? getDuctFittingPorts(proposed.node as DuctFittingNode)
          : getPipeFittingPorts(proposed.node as PipeFittingNode)
        // Inlet collar lands right on the run end [3, 1.5, 0] and inherits diameter + system.
        expect(new Vector3(...ports[0]!.position).distanceTo(new Vector3(3, 1.5, 0))).toBeLessThan(
          1e-4,
        )
        expect((proposed.node as DuctFittingNode | PipeFittingNode).system).toBe(
          isDuct ? 'return' : 'vent',
        )
        // X-axis rotation took effect.
        expect(
          Math.abs((proposed.node as DuctFittingNode | PipeFittingNode).rotation[0]),
        ).toBeGreaterThan(0.5)

        running.commit()
        expect(steps()).toBe(1)
        const placed = Object.values(useScene.getState().nodes).find((n) => n.type === kind)
        expect(placed).toBeDefined()
        expect(placed!.links.some((l) => l.target === run.id)).toBe(true)

        useScene.temporal.getState().undo()
        expect(
          Object.values(useScene.getState().nodes).find((n) => n.type === kind),
        ).toBeUndefined()
      },
    )

    test('a duct coupling goes on past the run it joins, on the side the run is open', () => {
      const run = DuctSegmentNode.parse({
        ...ductSegmentDefinition.defaults(),
        id: 'duct-segment_open',
        parentId: level.id,
        path: [
          [1, 1, 0],
          [4, 1, 0],
        ],
      })
      seed([run])
      const gesture = createPlacementFamilyGesture({
        node: DuctFittingNode.parse({
          ...ductFittingDefinition.defaults(),
          parentId: level.id,
          fittingType: 'coupling',
        }),
        definition: ductFittingDefinition.placement as PlacedDefinition,
        moving: false,
      })
      gesture.start().preview({
        point: [0.9, view === '3d' ? 0.95 : 0, 0.08],
        parentId: level.id,
        view,
        gridStep: 0.5,
      })
      const [inlet, outlet] = getDuctFittingPorts(gesture.proposal()!.node as DuctFittingNode)
      expect(new Vector3(...inlet!.position).distanceTo(new Vector3(1, 1, 0))).toBeLessThan(1e-4)
      expect(outlet!.position[0]).toBeLessThan(1)
    })

    test('pipe-fitting inserts inline into a pipe run in one undo step, and Escape cancels cleanly', () => {
      const run = PipeSegmentNode.parse({
        ...pipeSegmentDefinition.defaults(),
        id: 'pipe-segment_inline',
        parentId: level.id,
        path: [
          [0, 1, 0],
          [4, 1, 0],
        ],
      })
      seed([run])
      const coupling = PipeFittingNode.parse({
        ...pipeFittingDefinition.defaults(),
        parentId: level.id,
        fittingType: 'coupling',
      })

      // Cancel leaves scene untouched.
      const cancelGesture = createPlacementFamilyGesture({
        node: coupling,
        definition: pipeFittingDefinition.placement as PlacedDefinition,
        moving: false,
      })
      const cancelled = cancelGesture.start()
      cancelled.preview({
        point: [2, view === '3d' ? 1 : 0, 0],
        parentId: level.id,
        view,
        gridStep: 0.5,
      })
      expect(cancelGesture.proposal()?.valid).toBe(true)
      cancelled.cancel()
      expect(steps()).toBe(0)
      expect(
        Object.values(useScene.getState().nodes).filter((n) => n.type === 'pipe-segment'),
      ).toHaveLength(1)

      // Commit splits the pipe into two segments + coupling in one undo step.
      const commitGesture = createPlacementFamilyGesture({
        node: coupling,
        definition: pipeFittingDefinition.placement as PlacedDefinition,
        moving: false,
      })
      const running = commitGesture.start()
      running.preview({
        point: [2, view === '3d' ? 1 : 0, 0],
        parentId: level.id,
        view,
        gridStep: 0.5,
      })
      running.commit()
      expect(steps()).toBe(1)
      const segments = Object.values(useScene.getState().nodes).filter(
        (n) => n.type === 'pipe-segment',
      )
      const fittings = Object.values(useScene.getState().nodes).filter(
        (n) => n.type === 'pipe-fitting',
      )
      expect(segments).toHaveLength(2)
      expect(fittings).toHaveLength(1)

      useScene.temporal.getState().undo()
      expect(
        Object.values(useScene.getState().nodes).filter((n) => n.type === 'pipe-segment'),
      ).toHaveLength(1)
      expect(
        Object.values(useScene.getState().nodes).filter((n) => n.type === 'pipe-fitting'),
      ).toHaveLength(0)
    })

    test.each(['duct-fitting', 'pipe-fitting'] as const)(
      'moving %s carries a connected run, Alt detaches, and undo is one step',
      (kind) => {
        const isDuct = kind === 'duct-fitting'
        const fitting = isDuct
          ? DuctFittingNode.parse({
              ...ductFittingDefinition.defaults(),
              id: 'duct-fitting_move',
              parentId: level.id,
              fittingType: 'coupling',
              position: [0, 1, 0],
            })
          : PipeFittingNode.parse({
              ...pipeFittingDefinition.defaults(),
              id: 'pipe-fitting_move',
              parentId: level.id,
              fittingType: 'coupling',
              position: [0, 1, 0],
            })
        const outlet = (
          isDuct
            ? getDuctFittingPorts(fitting as DuctFittingNode)
            : getPipeFittingPorts(fitting as PipeFittingNode)
        ).find((p) => p.id === 'outlet')!
        const collar: [number, number, number] = [...outlet.position]
        const run = isDuct
          ? DuctSegmentNode.parse({
              ...ductSegmentDefinition.defaults(),
              id: 'duct-segment_follow',
              parentId: level.id,
              path: [collar, [collar[0] + 2, collar[1], collar[2]]],
            })
          : PipeSegmentNode.parse({
              ...pipeSegmentDefinition.defaults(),
              id: 'pipe-segment_follow',
              parentId: level.id,
              diameter: (fitting as PipeFittingNode).diameter,
              path: [collar, [collar[0] + 2, collar[1], collar[2]]],
            })
        seed([fitting, run])

        const def = nodeRegistry.get(kind)!
        const gesture = createPlacementFamilyGesture({
          node: now(fitting.id),
          definition: def.placement as PlacedDefinition,
          moving: true,
        })
        const running = gesture.start()
        running.preview({
          point: [0.5, 1, 0],
          parentId: level.id,
          view,
          gridStep: 0.5,
        })
        running.commit()
        expect(now<DuctFittingNode | PipeFittingNode>(fitting.id).position).toEqual([0.5, 1, 0])
        expect(now<DuctSegmentNode | PipeSegmentNode>(run.id).path[0]![0]).toBeCloseTo(
          collar[0] + 0.5,
          4,
        )
        expect(steps()).toBe(1)

        useScene.temporal.getState().undo()
        expect(now<DuctFittingNode | PipeFittingNode>(fitting.id).position).toEqual([0, 1, 0])
        expect(now<DuctSegmentNode | PipeSegmentNode>(run.id).path[0]).toEqual(collar)

        // Alt detaches the fitting from its connected run.
        const detachGesture = createPlacementFamilyGesture({
          node: now(fitting.id),
          definition: def.placement as PlacedDefinition,
          moving: true,
        })
        const detachRun = detachGesture.start()
        detachRun.preview({
          point: [0.5, 1, 0],
          parentId: level.id,
          view,
          gridStep: 0.5,
          alt: true,
        })
        detachRun.commit()
        expect(now<DuctFittingNode | PipeFittingNode>(fitting.id).position).toEqual([0.5, 1, 0])
        expect(now<DuctSegmentNode | PipeSegmentNode>(run.id).path[0]).toEqual(collar)
        expect(steps()).toBe(1)
      },
    )
  },
)

test('canonical fitting handles move along axes, refuse blocked joints, rotate 45°/free, and resize profiles', () => {
  const duct = DuctFittingNode.parse({
    ...ductFittingDefinition.defaults(),
    id: 'duct-fitting_hdl',
    parentId: level.id,
    fittingType: 'coupling',
    shape: 'rect',
    position: [0, 1, 0],
  })
  const pipe = PipeFittingNode.parse({
    ...pipeFittingDefinition.defaults(),
    id: 'pipe-fitting_hdl',
    parentId: level.id,
    fittingType: 'coupling',
    position: [4, 1, 0],
  })
  seed([duct, pipe])
  const sceneApi = createSceneApi(useScene)

  // Duct +X extent move handle steps on grid during an active handle-drag scope.
  useViewer.getState().setSelection({ selectedIds: [duct.id as AnyNodeId] })
  useInteractionScope.getState().begin({ kind: 'handle-drag', nodeId: duct.id, handle: 'move' })
  const ductHandlesList = ductFittingDefinition.handles!(duct, sceneApi)
  const plusX = ductHandlesList.find(
    (h) => h.kind === 'extent' && h.field === 'position.x.pos',
  ) as ExtentHandle<AnyNode>
  expect(plusX).toBeDefined()
  const moveDrag = createExtentDrag({
    descriptor: plusX,
    initialNode: now(duct.id),
    nodeId: duct.id as AnyNodeId,
    sceneApi,
    modifiers: { altKey: false, shiftKey: false },
  })
  moveDrag.move(0.37, { altKey: false, shiftKey: false })
  moveDrag.commit?.({})
  expect(now<DuctFittingNode>(duct.id).position).toEqual([0.5, 1, 0])

  // Pipe Y rotate handle steps 45° in angle snap mode and free with Alt.
  useViewer.getState().setSelection({ selectedIds: [pipe.id as AnyNodeId] })
  useInteractionScope
    .getState()
    .begin({ kind: 'handle-drag', nodeId: pipe.id, handle: ROTATE_HANDLE_DRAG_LABEL })
  const pipeHandlesList = pipeFittingDefinition.handles!(pipe, sceneApi)
  const rotY = pipeHandlesList.find(
    (h) => h.kind === 'angle' && h.field === 'rotation.y',
  ) as AngleHandle<AnyNode>
  expect(rotY).toBeDefined()
  const rotDrag = createAngleDrag({
    descriptor: rotY,
    initialNode: now(pipe.id),
    nodeId: pipe.id as AnyNodeId,
    sceneApi,
  })
  const snappedRot = rotDrag.move((50 * Math.PI) / 180, { altKey: false, shiftKey: false })!
  expect((snappedRot as Partial<PipeFittingNode>).rotation![1]).toBeCloseTo(Math.PI / 4, 5)
  const freeRot = rotDrag.move((50 * Math.PI) / 180, { altKey: true, shiftKey: false })!
  expect((freeRot as Partial<PipeFittingNode>).rotation![1]).toBeCloseTo((50 * Math.PI) / 180, 5)

  // Pipe diameter resize handle steps in 0.25 in increments.
  useInteractionScope.getState().begin({ kind: 'handle-drag', nodeId: pipe.id, handle: 'resize' })
  const diamHandle = pipeHandlesList.find(
    (h) => h.kind === 'extent' && h.field === 'diameter',
  ) as ExtentHandle<AnyNode>
  expect(diamHandle).toBeDefined()
  const diamDrag = createExtentDrag({
    descriptor: diamHandle,
    initialNode: now(pipe.id),
    nodeId: pipe.id as AnyNodeId,
    sceneApi,
    modifiers: { altKey: false, shiftKey: false },
  })
  const nextDiam = diamDrag.move(pipe.diameter + 0.026, { altKey: false, shiftKey: false })!
  expect((nextDiam as Partial<PipeFittingNode>).diameter).toBeCloseTo(3 * 0.0254, 5)

  // Duct fitting placed freely on floor via placeNode sits cleanly above floor.
  const freeDraft = DuctFittingNode.parse({
    ...ductFittingDefinition.defaults(),
    parentId: level.id,
    fittingType: 'damper',
  })
  const placed = placeNode(
    freeDraft,
    ductFittingDefinition.placement as PlacedDefinition,
    { point: [0, 0, 0], parentId: level.id, view: '3d', gridStep: 0.5 },
    useScene.getState().nodes,
  )
  expect(placed.valid).toBe(true)
  expect((placed.node as DuctFittingNode).position[1]).toBeGreaterThan(0)
})

describe('turning by an arc', () => {
  const turned = (node: AnyNode, field: string, degrees: number, altKey = false) => {
    useInteractionScope
      .getState()
      .begin({ kind: 'handle-drag', nodeId: node.id, handle: ROTATE_HANDLE_DRAG_LABEL })
    const sceneApi = createSceneApi(useScene)
    const handles = nodeRegistry.get(node.type)!.handles as (
      node: AnyNode,
      scene: typeof sceneApi,
    ) => AngleHandle<AnyNode>[]
    const drag = createAngleDrag({
      descriptor: handles(node, sceneApi).find((handle) => handle.field === field)!,
      initialNode: node,
      nodeId: node.id as AnyNodeId,
      sceneApi,
    })
    const patch = drag.move((degrees * Math.PI) / 180, { altKey, shiftKey: false })!
    return { patch, drag }
  }

  test.each(['duct', 'pipe'] as const)('a %s fitting takes its joined run along', (name) => {
    const isDuct = name === 'duct'
    const fitting = (isDuct ? DuctFittingNode : PipeFittingNode).parse({
      ...(isDuct ? ductFittingDefinition : pipeFittingDefinition).defaults(),
      id: `${name}-fitting_arc`,
      parentId: level.id,
      fittingType: 'elbow',
      position: [0, 1, 0],
    }) as DuctFittingNode | PipeFittingNode
    const ports = (node: AnyNode) =>
      isDuct
        ? getDuctFittingPorts(node as DuctFittingNode)
        : getPipeFittingPorts(node as PipeFittingNode)
    const outlet = (node: AnyNode) => ports(node).find((port) => port.id === 'outlet')!
    const from = outlet(fitting)
    const run = (isDuct ? DuctSegmentNode : PipeSegmentNode).parse({
      ...(isDuct ? ductSegmentDefinition : pipeSegmentDefinition).defaults(),
      id: `${name}-segment_arc`,
      parentId: level.id,
      diameter: fitting.diameter,
      path: [from.position, from.position.map((at, i) => at + 2 * from.direction[i]!)],
    }) as DuctSegmentNode | PipeSegmentNode
    seed([fitting, run])
    const { drag } = turned(now(fitting.id), 'rotation.y', 50)
    expect(now(fitting.id)).toMatchObject({ rotation: [0, 0, 0] })
    drag.commit!({})
    const end = now<DuctSegmentNode>(run.id).path[0]!
    const collar = outlet(now(fitting.id)).position
    expect(now<DuctFittingNode>(fitting.id).rotation[1]).toBeCloseTo(Math.PI / 4, 5)
    expect(new Vector3(...end).distanceTo(new Vector3(...collar))).toBeLessThan(1e-4)
    expect(now(run.id).links.length).toBeGreaterThan(0)
    expect(steps()).toBe(1)
  })

  test('a rectangular duct rolls with the pointer, by eighths of a turn', () => {
    const duct = DuctSegmentNode.parse({
      ...ductSegmentDefinition.defaults(),
      id: 'duct-segment_roll',
      parentId: level.id,
      shape: 'rect',
      path: [
        [0, 1, 0],
        [2, 1, 0],
      ],
    })
    seed([duct])
    const corners = (node: DuctSegmentNode, turn = 0) => {
      const seen = new Set<string>()
      const built = buildDuctSegmentGeometry(node)
      built.updateMatrixWorld(true)
      built.traverse((object) => {
        const points = (object as Mesh).geometry?.getAttribute('position')
        for (let i = 0; i < (points?.count ?? 0); i++) {
          const at = new Vector3().fromBufferAttribute(points!, i).applyMatrix4(object.matrixWorld)
          at.sub(new Vector3(0, 1, 0)).applyAxisAngle(new Vector3(1, 0, 0), turn)
          seen.add([at.y, at.z].map((n) => (Math.round(n * 1e3) / 1e3 + 0).toFixed(3)).join())
        }
      })
      return [...seen].sort()
    }
    const { patch } = turned(now(duct.id), 'roll', 40)
    expect(Math.abs((patch as DuctSegmentNode).roll)).toBeCloseTo(Math.PI / 4, 5)
    expect(corners({ ...duct, ...patch } as DuctSegmentNode)).toEqual(corners(duct, Math.PI / 4))
  })
})

test('moving a pipe fitting where a trap blocks its joined run is refused, and Alt detaches', () => {
  const fitting = PipeFittingNode.parse({
    ...pipeFittingDefinition.defaults(),
    id: 'pipe-fitting_trapped',
    parentId: level.id,
    fittingType: 'coupling',
    position: [0, 1, 0],
    rotation: [0, Math.PI / 2, 0],
  })
  const mouth = getPipeFittingPorts(fitting).find((port) => port.direction[2] < -0.9)!
  const elbow = PipeFittingNode.parse({
    ...pipeFittingDefinition.defaults(),
    id: 'pipe-fitting_corner',
    parentId: level.id,
    position: [0, 1, -4],
  })
  const [side, front] = [0, 2].map(
    (axis) =>
      getPipeFittingPorts(elbow).find((port) => Math.abs(port.direction[axis]!) > 0.9)!.position,
  )
  const run = PipeSegmentNode.parse({
    ...pipeSegmentDefinition.defaults(),
    id: 'pipe-segment_trapped',
    parentId: level.id,
    diameter: fitting.diameter,
    path: [front!, mouth.position],
  })
  const at = (position: [number, number, number]) =>
    PipeTrapNode.parse({
      ...pipeTrapDefinition.defaults(),
      id: 'pipe-trap_lock',
      parentId: level.id,
      position,
    })
  const outlet = getPipeTrapPorts(at([0, 0, 0])).find((port) => port.id === 'outlet')!.position
  const trap = at(side!.map((value, axis) => value - outlet[axis]!) as [number, number, number])
  seed([fitting, elbow, run, trap])

  const gesture = createPlacementFamilyGesture({
    node: now(fitting.id),
    definition: pipeFittingDefinition.placement as PlacedDefinition,
    moving: true,
  })
  const running = gesture.start()
  running.preview({
    point: [0.5, 1, 0],
    parentId: level.id,
    view: '3d',
    gridStep: 0.5,
  })
  expect(gesture.proposal()?.valid).toBe(false)
  running.commit()
  expect(now<PipeFittingNode>(fitting.id).position).toEqual([0, 1, 0])
  expect(steps()).toBe(0)

  // Alt detaches and allows moving freely.
  const detach = createPlacementFamilyGesture({
    node: now(fitting.id),
    definition: pipeFittingDefinition.placement as PlacedDefinition,
    moving: true,
  })
  const detachRun = detach.start()
  detachRun.preview({
    point: [0.5, 1, 0],
    parentId: level.id,
    view: '3d',
    gridStep: 0.5,
    alt: true,
  })
  expect(detach.proposal()?.valid).toBe(true)
  detachRun.commit()
  expect(now<PipeFittingNode>(fitting.id).position).toEqual([0.5, 1, 0])
  expect(steps()).toBe(1)
})
