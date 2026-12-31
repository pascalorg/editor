import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  clearSceneHistory,
  createSceneApi,
  type ExtentHandle,
  emitter,
  LevelNode,
  registerNode,
  SiteNode,
  sceneRegistry,
  spatialGridManager,
  subscribeSceneCommits,
  useLiveNodeOverrides,
  useScene,
  WallNode,
} from '@pascal-app/core'
import { useEditor, usePlacementPreview, usePlacementTyping } from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { act } from '@react-three/test-renderer'
import type { ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createExtentDrag } from '../../../../editor/src/components/editor/handles/descriptor-drag'
import { PlacementReason3DLayer } from '../../../../editor/src/components/editor/placement-reason-3d-layer'
import { FloorplanPlacementPreviewLayer } from '../../../../editor/src/components/editor-2d/renderers/floorplan-placement-preview-layer'
import { startFloorplanGesture } from '../../../../editor/src/lib/floorplan-gesture'
import { renderCurrentMarkup } from '../../../../editor/src/test-utils/render-current-markup'
import { installMountedScene, mount, paintFrame, settle } from '../../__tests__/harness'
import { wallDefinition } from '../../wall/definition'
import { cabinetDefinition, cabinetModuleDefinition } from '../definition'
import { isCabinetRun } from '../definition.render'
import { cabinetModuleFloorplanMoveTarget } from '../floorplan-move'
import useCabinetPlacementStatus from '../placement-status'
import useCabinetPlacementType from '../placement-type'
import { addCornerRun } from '../run-ops'
import { CabinetModuleNode, CabinetNode } from '../schema'
import {
  type CabinetCompartment,
  normalizeCabinetStack,
  resizeCabinetCompartmentStack,
} from '../stack'
import CabinetAnimationSystem from '../system'
import CabinetTool from '../tool'

let htmlChildren: ReactNode[] = []

installMountedScene({
  html: (props) => {
    htmlChildren.push(props.children)
    return null
  },
  nodes: [wallDefinition, cabinetDefinition, cabinetModuleDefinition],
})

const SITE_ID = 'site_kitchen-tasks' as AnyNodeId
const BUILDING_ID = 'building_kitchen-tasks'
const LEVEL_ID = 'level_kitchen-tasks'

function dispatchKey(key: string) {
  window.dispatchEvent(
    Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), {
      key,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
    }),
  )
}

function makeBaseScene(extraNodes: AnyNode[] = []) {
  const site = SiteNode.parse({ id: SITE_ID, children: [BUILDING_ID] })
  const building = BuildingNode.parse({ id: BUILDING_ID, parentId: SITE_ID, children: [LEVEL_ID] })
  const levelChildren = extraNodes
    .filter((node) => node.parentId === LEVEL_ID)
    .map((node) => node.id as AnyNodeId)
  const level = LevelNode.parse({
    id: LEVEL_ID,
    parentId: BUILDING_ID,
    children: levelChildren,
  })
  const nodes: Record<string, AnyNode> = {
    [site.id]: site,
    [building.id]: building,
    [level.id]: level,
  }
  for (const node of extraNodes) {
    nodes[node.id] = node
  }
  useScene.setState({
    nodes,
    rootNodeIds: [SITE_ID],
    dirtyNodes: new Set(),
    readOnly: false,
  })
  spatialGridManager.clear()
  for (const node of extraNodes) {
    if (node.type === 'wall' || node.type === 'cabinet') {
      spatialGridManager.handleNodeCreated(node, LEVEL_ID)
    }
  }
  useScene.temporal.getState().clear()
}

function makeGridEvent(x: number, z: number, altKey = false, timeStamp = 10) {
  return {
    position: [x, 0, z] as [number, number, number],
    localPosition: [x, 0, z] as [number, number, number],
    nativeEvent: { altKey, timeStamp, detail: 1, button: 0, stopPropagation() {} },
    stopPropagation() {},
  }
}

function makeWallEvent(wall: WallNode, localX: number, timeStamp = 20, altKey = false) {
  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const len = Math.hypot(dx, dz)
  const dirX = dx / len
  const dirZ = dz / len
  // Front face (+z in wall-local frame) points along (-dirZ, 0, dirX) in plan.
  const worldX = wall.start[0] + dirX * localX
  const worldZ = wall.start[1] + dirZ * localX
  return {
    node: wall,
    position: [worldX, 0.5, worldZ] as [number, number, number],
    localPosition: [localX, 0.5, wall.thickness! / 2] as [number, number, number],
    normal: [0, 0, 1] as [number, number, number],
    nativeEvent: { altKey, timeStamp, detail: 1, button: 0, stopPropagation() {} },
    stopPropagation() {},
  }
}

function makeStraightRunOnBackWall({
  constrained,
  moduleWidth = 0.5,
}: {
  constrained: boolean
  moduleWidth?: number
}) {
  const backWall = WallNode.parse({
    id: 'wall_kitchen-back',
    parentId: LEVEL_ID,
    start: [0, 0],
    end: [4, 0],
    thickness: 0.2,
    height: 2.8,
  })
  const runId = 'cabinet_kitchen-run' as AnyNodeId
  const modAId = 'cabinet-module_kitchen-a' as AnyNodeId
  const modBId = 'cabinet-module_kitchen-b' as AnyNodeId
  const modA = CabinetModuleNode.parse({
    id: modAId,
    parentId: runId,
    position: [-moduleWidth / 2, 0.1, 0],
    width: moduleWidth,
    depth: 0.6,
    carcassHeight: 0.72,
    plinthHeight: 0.1,
    showPlinth: false,
    withCountertop: false,
  })
  const modB = CabinetModuleNode.parse({
    id: modBId,
    parentId: runId,
    position: [moduleWidth / 2, 0.1, 0],
    width: moduleWidth,
    depth: 0.6,
    carcassHeight: 0.72,
    plinthHeight: 0.1,
    showPlinth: false,
    withCountertop: false,
  })
  // Back wall spans x=[0,4], z=0, thickness=0.2 => front face at z=0.1.
  // Run center at x=2, z=0.4 (depth=0.6 => back at z=0.1).
  const run = CabinetNode.parse({
    id: runId,
    parentId: LEVEL_ID,
    position: [2, 0, 0.4],
    rotation: 0,
    width: moduleWidth * 2,
    depth: 0.6,
    carcassHeight: 0.72,
    plinthHeight: 0.1,
    children: [modAId, modBId],
  })
  const extra: AnyNode[] = [backWall, run, modA, modB]
  if (constrained) {
    // Tight side walls touching the left (x=1.5) and right (x=2.5) ends of the run.
    extra.push(
      WallNode.parse({
        id: 'wall_kitchen-left',
        parentId: LEVEL_ID,
        start: [2 - moduleWidth - 0.1, 0],
        end: [2 - moduleWidth - 0.1, 2],
        thickness: 0.2,
        height: 2.8,
      }),
      WallNode.parse({
        id: 'wall_kitchen-right',
        parentId: LEVEL_ID,
        start: [2 + moduleWidth + 0.1, 0],
        end: [2 + moduleWidth + 0.1, 2],
        thickness: 0.2,
        height: 2.8,
      }),
    )
  }
  return { backWall, run, modA, modB, extra }
}

const hover = (x: number, z: number, alt = false) =>
  act(async () => {
    emitter.emit('grid:move', makeGridEvent(x, z, alt, nextStamp++) as never)
    paintFrame()
  })
const click = (x: number, z: number, alt = false) =>
  act(async () => void emitter.emit('grid:click', makeGridEvent(x, z, alt, nextStamp++) as never))
let nextStamp = 1000

function resetStores() {
  htmlChildren = []
  usePlacementPreview.getState().clear()
  usePlacementTyping.getState().clear()
  useLiveNodeOverrides.getState().clearAll()
  useCabinetPlacementStatus.getState().setBlocked(false)
  useCabinetPlacementType.getState().setType('cabinet')
  useEditor.setState({
    mode: 'build',
    tool: 'cabinet',
    toolDefaults: {},
  })
  useEditor.getState().setContinuation('cabinet', 'single')
  useEditor.getState().setSnappingMode('item', 'grid')
  useViewer.setState({
    selection: { buildingId: BUILDING_ID, levelId: LEVEL_ID, zoneId: null, selectedIds: [] },
  })
}

describe('cabinet kitchen tasks (2D and 3D)', () => {
  beforeEach(() => {
    registerNode(wallDefinition as never)
    registerNode(cabinetDefinition as never)
    registerNode(cabinetModuleDefinition as never)
    resetStores()
  })

  afterEach(() => {
    usePlacementPreview.getState().clear()
    usePlacementTyping.getState().clear()
    useLiveNodeOverrides.getState().clearAll()
    useScene.temporal.getState().clear()
  })

  test('two people move two modules of one run at once: both moves are kept', async () => {
    const { modA, modB, extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    const sceneApi = createSceneApi(useScene)
    const target = (node: CabinetModuleNode, scene = sceneApi) =>
      cabinetModuleFloorplanMoveTarget({
        node,
        nodes: useScene.getState().nodes,
        sceneApi: scene,
      })!
    const to = (x: number) => ({
      planPoint: [x, 0.4] as [number, number],
      modifiers: { shiftKey: false, altKey: false, ctrlKey: false, metaKey: false },
    })
    const x = (id: string) =>
      (useScene.document.get(id as AnyNodeId) as CabinetModuleNode).position[0]
    const [a, b] = [x(modA.id), x(modB.id)]
    const mine = startFloorplanGesture((scene) => target(modA, scene), modA.id)
    mine.apply(to(1.25))
    const theirs = target(modB)
    theirs.apply(to(2.75))
    theirs.commit!()
    const put = x(modB.id)
    mine.commit!()
    expect(mine.refused).toBe(false)
    expect(put).toBeGreaterThan(b)
    expect(x(modB.id)).toBe(put)
    expect(x(modA.id)).toBeLessThan(a)
  })

  test('single placement commits a run and its first module in one undo step', async () => {
    makeBaseScene()
    const renderer = await mount(
      <>
        <CabinetTool />
        <PlacementReason3DLayer />
      </>,
    )
    try {
      await act(async () => {
        emitter.emit('grid:move', makeGridEvent(2, 2, false, 10) as never)
      })
      await settle(renderer)
      expect(usePlacementPreview.getState().valid).toBe(true)
      expect(usePlacementPreview.getState().node?.type).toBe('cabinet')

      await act(async () => {
        emitter.emit('grid:click', makeGridEvent(2, 2, false, 11) as never)
      })
      await settle(renderer)

      const nodes = useScene.getState().nodes
      const runs = Object.values(nodes).filter((n) => n.type === 'cabinet')
      const modules = Object.values(nodes).filter((n) => n.type === 'cabinet-module')
      expect(runs).toHaveLength(1)
      expect(modules).toHaveLength(1)
      expect(modules[0]!.parentId).toBe(runs[0]!.id)
      expect(useViewer.getState().selection.selectedIds).toEqual([modules[0]!.id])
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      expect(usePlacementPreview.getState().node).toBeNull()

      useScene.temporal.getState().undo()
      expect(
        Object.values(useScene.getState().nodes).filter(
          (n) => n.type === 'cabinet' || n.type === 'cabinet-module',
        ),
      ).toEqual([])
    } finally {
      await renderer.unmount()
    }
  })

  test('I key toggles island placement with finished back and seating overhang', async () => {
    makeBaseScene()
    const renderer = await mount(<CabinetTool />)
    try {
      await act(async () => {
        dispatchKey('i')
      })
      expect(useCabinetPlacementType.getState().type).toBe('island')

      await act(async () => {
        emitter.emit('grid:move', makeGridEvent(2, 2, false, 10) as never)
        emitter.emit('grid:click', makeGridEvent(2, 2, false, 11) as never)
      })
      await settle(renderer)

      const run = Object.values(useScene.getState().nodes).find((n) => n.type === 'cabinet') as
        | CabinetNode
        | undefined
      expect(run?.withFinishedBack).toBe(true)
      expect(run?.countertopBackOverhang).toBeCloseTo(0.3)

      await act(async () => {
        dispatchKey('i')
      })
      expect(useCabinetPlacementType.getState().type).toBe('cabinet')
    } finally {
      await renderer.unmount()
    }
  })

  test('blocked gap insertion shows red ghost and "No space in this run" in 2D and once in 3D', async () => {
    const { backWall, extra } = makeStraightRunOnBackWall({ constrained: true })
    makeBaseScene(extra)
    useEditor.getState().setSnappingMode('item', 'lines')
    const renderer = await mount(
      <>
        <CabinetTool />
        <PlacementReason3DLayer />
      </>,
    )
    try {
      // Hover the seam at x=2 along the back wall (2D grid:move path).
      await act(async () => {
        emitter.emit('grid:move', makeGridEvent(2, 0.4, false, 10) as never)
      })
      await settle(renderer)

      expect(usePlacementPreview.getState().valid).toBe(false)
      expect(usePlacementPreview.getState().reason).toBe('No space in this run')
      expect(usePlacementPreview.getState().reasonAt).not.toBeNull()

      const markup2d = renderCurrentMarkup(
        <svg>
          <FloorplanPlacementPreviewLayer />
        </svg>,
      )
      expect(markup2d).toContain('data-invalid="true"')
      expect(markup2d).toContain('data-floorplan-placement-reason')
      expect(markup2d).toContain('No space in this run')

      // 3D wall:move path (fresh mount) produces the exact same single shared refusal pill (no duplicate).
      await renderer.unmount()
      resetStores()
      makeBaseScene(extra)
      useEditor.getState().setSnappingMode('item', 'lines')
      const renderer3d = await mount(
        <>
          <CabinetTool />
          <PlacementReason3DLayer />
        </>,
      )
      try {
        await act(async () => {
          emitter.emit('wall:move', makeWallEvent(backWall, 2, 30) as never)
        })
        await settle(renderer3d)
        const rendered3dHtml = htmlChildren
          .map((child) => renderToStaticMarkup(<>{child}</>))
          .join('\n')
        expect(rendered3dHtml).toContain('No space in this run')
        expect(rendered3dHtml).not.toContain('No space in this run to insert this cabinet')
        expect(rendered3dHtml.match(/No space in this run/g)?.length ?? 0).toBe(1)
      } finally {
        await renderer3d.unmount()
      }
    } catch (error) {
      await renderer.unmount()
      throw error
    }
  })

  test('valid gap insertion previews shifted sibling and commits in one undo step', async () => {
    const { run, modA, modB, extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    useEditor.getState().setSnappingMode('item', 'lines')
    const renderer = await mount(<CabinetTool />)
    try {
      await act(async () => {
        emitter.emit('grid:move', makeGridEvent(2, 0.4, false, 10) as never)
      })
      await settle(renderer)
      expect(usePlacementPreview.getState().valid).toBe(true)
      expect(usePlacementPreview.getState().reason).toBeNull()
      expect(usePlacementPreview.getState().contextNodes).toHaveLength(3)

      await act(async () => {
        emitter.emit('grid:click', makeGridEvent(2, 0.4, false, 11) as never)
      })
      await settle(renderer)

      const updatedRun = useScene.getState().nodes[run.id] as CabinetNode
      expect(updatedRun.children).toHaveLength(3)
      expect(updatedRun.width).toBeCloseTo(1.5, 4)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)

      const sorted = updatedRun.children.map(
        (id) => useScene.getState().nodes[id] as CabinetModuleNode,
      )
      expect(sorted[0]!.id).toBe(modA.id)
      expect(sorted[2]!.id).toBe(modB.id)
      expect(sorted[1]!.position[0]).toBeGreaterThan(sorted[0]!.position[0])
      expect(sorted[1]!.position[0]).toBeLessThan(sorted[2]!.position[0])

      useScene.temporal.getState().undo()
      const restoredRun = useScene.getState().nodes[run.id] as CabinetNode
      expect(restoredRun.children).toEqual([modA.id, modB.id])
      expect(restoredRun.width).toBeCloseTo(1.0, 4)
    } finally {
      await renderer.unmount()
    }
  })

  test('a gap opens in the run itself while hovering, never in the document', async () => {
    const { run, modA, modB, extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    useEditor.getState().setSnappingMode('item', 'lines')
    const renderer = await mount(<CabinetTool />)
    const shown = (id: string) => useLiveNodeOverrides.getState().get(id as AnyNodeId)
    try {
      const before = useScene.getState().nodes
      await hover(2, 0.4)
      await settle(renderer)
      expect(useScene.getState().nodes).toBe(before)
      const [a, b] = [shown(modA.id), shown(modB.id)] as { position?: number[] }[]
      const xs = [a?.position?.[0] ?? modA.position[0], b?.position?.[0] ?? modB.position[0]]
      expect(xs[1]! - xs[0]!).toBeCloseTo(1, 4)

      // Away from the run, off the canvas and out of the tool, the neighbours stand where they are.
      await hover(-3, 5)
      expect([shown(modA.id), shown(modB.id), shown(run.id)]).toEqual([
        undefined,
        undefined,
        undefined,
      ])
      await hover(2, 0.4)
      await act(async () => void emitter.emit('grid:leave', {} as never))
      expect(shown(modB.id)).toBeUndefined()
      expect(usePlacementPreview.getState().node).toBeNull()
      await hover(2, 0.4)
      await act(async () => useEditor.getState().setMode('select'))
      expect(shown(modB.id)).toBeUndefined()
      expect(useScene.getState().nodes).toBe(before)
    } finally {
      await renderer.unmount()
    }
  })

  test('at the end of a run it joins in its depth; Alt places it apart', async () => {
    const { run, modB, extra } = makeStraightRunOnBackWall({ constrained: false })
    const deep = extra.map((node) =>
      node.type === 'cabinet-module' ? { ...node, depth: 0.7 } : node,
    ) as AnyNode[]
    makeBaseScene(deep)
    useEditor.getState().setSnappingMode('item', 'lines')
    const renderer = await mount(<CabinetTool />)
    try {
      await hover(2.8, 0.42)
      expect(useCabinetPlacementStatus.getState().target).toBe(
        'Join Kitchen run · right side · Depth matched',
      )
      await hover(2.8, 0.42, true)
      expect(useCabinetPlacementStatus.getState().target).toBeNull()
      expect((usePlacementPreview.getState().node as CabinetNode).position).toEqual([2.8, 0, 0.42])
      await hover(2.8, 0.42)
      await click(2.8, 0.42)
      const live = useScene.getState().nodes
      const children = (live[run.id] as CabinetNode).children
      expect(children).toHaveLength(3)
      const added = live[children[2]!] as CabinetModuleNode
      expect(added.position[0]).toBeCloseTo(modB.position[0] + 0.5, 4)
      expect(added.depth).toBeCloseTo(0.7, 5)
      expect(useViewer.getState().selection.selectedIds).toEqual([added.id])
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })

  test('a neighbour taken away since the hover is planned around, not written back', async () => {
    const { run, modA, modB, extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    useEditor.getState().setSnappingMode('item', 'lines')
    const renderer = await mount(<CabinetTool />)
    try {
      await hover(2, 0.4)
      await act(async () =>
        useScene.getState().updateNode(modB.id, { width: 0.9, position: [0.45, 0.1, 0] }),
      )
      await click(2, 0.4)
      expect((useScene.getState().nodes[run.id] as CabinetNode).children).toHaveLength(2)
      await click(2, 0.4)
      const live = useScene.getState().nodes
      expect((live[modB.id] as CabinetModuleNode).width).toBeCloseTo(0.9, 5)
      const parts = (live[run.id] as CabinetNode).children.map(
        (id) => live[id] as CabinetModuleNode,
      )
      expect(parts).toHaveLength(3)
      for (const [index, part] of parts.slice(1).entries())
        expect(part.position[0] - part.width / 2).toBeGreaterThanOrEqual(
          parts[index]!.position[0] + parts[index]!.width / 2 - 1e-4,
        )
      expect(parts[0]!.id).toBe(modA.id)

      await renderer.unmount()
      resetStores()
      makeBaseScene(extra)
      useEditor.getState().setSnappingMode('item', 'lines')
      const again = await mount(<CabinetTool />)
      await hover(2, 0.4)
      await act(async () => useScene.getState().deleteNodes([run.id]))
      useScene.temporal.getState().clear()
      await click(2, 0.4)
      expect(useScene.getState().nodes[run.id]).toBeUndefined()
      // No run is left to join: nothing is written, and it is shown against the wall instead.
      expect(Object.values(useScene.getState().nodes).some((n) => n.type === 'cabinet')).toBe(false)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      expect(usePlacementPreview.getState().valid).toBe(true)
      await click(2, 0.4)
      expect(
        Object.values(useScene.getState().nodes).filter((n) => n.type === 'cabinet'),
      ).toHaveLength(1)
      await again.unmount()
    } finally {
      await renderer.unmount()
    }
  })

  for (const action of ['move', 'undo', 'delete', 'move both neighbors'])
    test(`the worktop refreshes again on the very next frame: ${action}`, async () => {
      const run = (x: number) =>
        CabinetNode.parse({ parentId: LEVEL_ID, position: [x, 0, 0.4], width: 1 })
      const a = run(1.5)
      const b = run(2.5)
      const left = run(0.5)
      const row = action === 'move both neighbors' ? [left, a, b] : [a, b]
      makeBaseScene(row)
      const renderer = await mount(<CabinetAnimationSystem sceneApi={createSceneApi(useScene)} />)
      const registered = sceneRegistry.byType.cabinet!
      for (const node of row) registered.add(node.id)
      const revision = () => useScene.getState().nodes[a.id]!.metadata.cabinetAdjacencyRevision
      const frame = () => settle(renderer, 1)
      try {
        await frame()
        useScene.getState().updateNode(b.id, { position: [action === 'undo' ? 5 : 2.51, 0, 0.4] })
        await frame()
        expect(revision()).toBe(1)
        const dirty = useScene.getState().dirtyNodes
        dirty.clear()
        if (action === 'undo') useScene.temporal.getState().undo()
        else if (action === 'delete') useScene.getState().deleteNode(b.id)
        else {
          useScene.getState().updateNode(b.id, { position: [5, 0, 0.4] })
          if (action === 'move both neighbors')
            useScene.getState().updateNode(left.id, { position: [-3, 0, 0.4] })
        }
        await frame()
        expect(revision()).toBe(2)
        expect(useScene.getState().dirtyNodes.has(a.id)).toBe(true)
        useScene.getState().dirtyNodes.clear()
        await frame()
        expect(revision()).toBe(2)
        expect(useScene.getState().dirtyNodes.has(a.id)).toBe(false)
      } finally {
        for (const node of row) registered.delete(node.id)
        await renderer.unmount()
      }
    })

  test('a straight and corner beside a counter publish one edit each, including on undo', async () => {
    const { run, extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    useEditor.getState().setContinuation('cabinet', 'continuous')
    const renderer = await mount(
      <>
        <CabinetTool />
        <CabinetAnimationSystem sceneApi={createSceneApi(useScene)} />
      </>,
    )
    let writes = 0
    const stop = subscribeSceneCommits(() => writes++)
    const registered = sceneRegistry.byType.cabinet!
    const tick = async () => {
      for (const node of Object.values(useScene.getState().nodes))
        if (isCabinetRun(node)) registered.add(node.id)
      await settle(renderer)
    }
    try {
      await tick()
      await hover(2.75, 0.4)
      await click(2.75, 0.4)
      await hover(3.5, 0.4)
      await click(3.5, 0.4)
      await tick()
      expect(writes).toBe(1)
      await hover(4.1, 2.6)
      await click(4.1, 2.6)
      expect(useScene.temporal.getState().pastStates).toHaveLength(2)
      await tick()
      expect(writes).toBe(2)
      await act(async () => emitter.emit('tool:cancel'))
      for (const n of [1, 0]) {
        await act(async () => useScene.temporal.getState().undo())
        const count = writes
        await tick()
        expect(writes).toBe(count)
        expect(useScene.temporal.getState().pastStates).toHaveLength(n)
      }
      expect(useScene.getState().nodes[run.id]).toEqual(run)
    } finally {
      stop()
      registered.clear()
      await renderer.unmount()
    }
  })

  test('the worktop watcher leaves one undo for an insertion beside another run', async () => {
    const { run, extra } = makeStraightRunOnBackWall({ constrained: false })
    const other = CabinetNode.parse({ parentId: LEVEL_ID, position: [2, 0, 1.5] })
    makeBaseScene([...extra, other])
    useEditor.getState().setSnappingMode('item', 'lines')
    const renderer = await mount(
      <>
        <CabinetTool />
        <CabinetAnimationSystem sceneApi={createSceneApi(useScene)} />
      </>,
    )
    const registered = sceneRegistry.byType.cabinet!
    registered.add(run.id)
    registered.add(other.id)
    const writes: string[][] = []
    const unsubscribe = subscribeSceneCommits(({ changedNodeIds }) =>
      writes.push([...(changedNodeIds ?? [])]),
    )
    try {
      await settle(renderer)
      await hover(2.8, 0.42)
      await click(2.8, 0.42)
      const children = () => (useScene.getState().nodes[run.id] as CabinetNode).children
      expect(children()).toHaveLength(3)
      const saved = useScene.getState().nodes
      await settle(renderer)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      expect(writes).toHaveLength(1)
      expect(writes[0]).toContain(other.id)
      expect(saved[other.id]!.metadata.cabinetAdjacencyRevision).toBe(1)
      expect(useScene.getState().nodes[other.id]).toEqual(saved[other.id])
      await act(async () => useScene.temporal.getState().undo())
      await settle(renderer)
      expect(children()).toEqual(run.children)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      await act(async () => useScene.temporal.getState().redo())
      expect(children()).toHaveLength(3)
    } finally {
      unsubscribe()
      registered.delete(run.id)
      registered.delete(other.id)
      await renderer.unmount()
    }
  })

  test('a new run beside another re-cuts its worktop in the same undo step', async () => {
    const { run, extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    useEditor.getState().setSnappingMode('item', 'off')
    const renderer = await mount(<CabinetTool />)
    const revision = () =>
      (useScene.getState().nodes[run.id]!.metadata as { cabinetAdjacencyRevision?: number })
        .cabinetAdjacencyRevision
    try {
      await hover(2, 1.4)
      await click(2, 1.4)
      expect(revision()).toBe(1)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      useScene.temporal.getState().undo()
      expect(revision()).toBeUndefined()
    } finally {
      await renderer.unmount()
    }
  })

  test('over another cabinet it is refused, and Alt puts it there all the same', async () => {
    const { extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    useEditor.getState().setSnappingMode('item', 'off')
    const renderer = await mount(<CabinetTool />)
    try {
      await hover(2.1, 0.5)
      expect(usePlacementPreview.getState().reason).toBe('Placement blocked: overlaps an item')
      await click(2.1, 0.5)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      await click(2.1, 0.5, true)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })

  test('against a wall: typed distance and offset, Enter places it there in one step', async () => {
    const { backWall } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene([backWall])
    const renderer = await mount(<CabinetTool />)
    try {
      await act(async () => void emitter.emit('wall:move', makeWallEvent(backWall, 2) as never))
      for (const key of '1.2') await act(async () => dispatchKey(key))
      expect(usePlacementTyping.getState().isActive).toBe(true)
      expect((usePlacementPreview.getState().node as CabinetNode).position[0]).toBeCloseTo(
        1.2 + 0.25,
        4,
      )
      await act(async () => dispatchKey('Tab'))
      for (const key of '0.3') await act(async () => dispatchKey(key))
      // The pointer does not take it back while it is typed.
      await hover(3, 3)
      await act(async () => dispatchKey('Enter'))
      const run = Object.values(useScene.getState().nodes).find((n) => n.type === 'cabinet')
      expect(run!.position[0]).toBeCloseTo(1.45, 4)
      expect(run!.position[2]).toBeCloseTo(0.1 + 0.3 + 0.3, 4)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })

  test('against a wall: a typed distance keeps the unit it was typed in when the units change', async () => {
    const { backWall } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene([backWall])
    const renderer = await mount(<CabinetTool />)
    try {
      await act(async () => void emitter.emit('wall:move', makeWallEvent(backWall, 2) as never))
      for (const key of '1.2') await act(async () => dispatchKey(key))
      await act(async () => useViewer.setState({ unit: 'imperial' }))
      await act(async () => dispatchKey('Enter'))
      const run = Object.values(useScene.getState().nodes).find((n) => n.type === 'cabinet')
      expect(run!.position[0]).toBeCloseTo(1.45, 4)
    } finally {
      useViewer.setState({ unit: 'metric' })
      await renderer.unmount()
    }
  })

  test('Tab picks a size, Enter sets it, and the click places that size', async () => {
    makeBaseScene()
    const renderer = await mount(<CabinetTool />)
    try {
      await hover(2, 2)
      await act(async () => dispatchKey('Tab'))
      expect(usePlacementPreview.getState().activeDimensionId).toBe('cabinet-width')
      for (const key of '0.8') await act(async () => dispatchKey(key))
      await act(async () => dispatchKey('Enter'))
      expect((usePlacementPreview.getState().node as CabinetNode).width).toBeCloseTo(0.8, 5)
      await hover(2.5, 2)
      await click(2.5, 2)
      const module = Object.values(useScene.getState().nodes).find(
        (n) => n.type === 'cabinet-module',
      ) as CabinetModuleNode
      expect(module.width).toBeCloseTo(0.8, 5)
    } finally {
      await renderer.unmount()
    }
  })

  test('R and T turn it by an eighth where it stands free', async () => {
    makeBaseScene()
    const renderer = await mount(<CabinetTool />)
    try {
      await hover(2, 2)
      await act(async () => dispatchKey('r'))
      expect((usePlacementPreview.getState().node as CabinetNode).rotation).toBeCloseTo(Math.PI / 4)
      await act(async () => dispatchKey('t'))
      await act(async () => dispatchKey('t'))
      await click(2, 2)
      const run = Object.values(useScene.getState().nodes).find((n) => n.type === 'cabinet')
      expect((run as CabinetNode).rotation).toBeCloseTo(-Math.PI / 4)
    } finally {
      await renderer.unmount()
    }
  })

  test('continuous run stretches, commits leg 1, previews an L turn, and clears on cancel', async () => {
    makeBaseScene()
    useEditor.getState().setContinuation('cabinet', 'continuous')
    const renderer = await mount(<CabinetTool />)
    try {
      // Click anchor at (1, 1).
      await act(async () => {
        emitter.emit('grid:move', makeGridEvent(1, 1, false, 10) as never)
        emitter.emit('grid:click', makeGridEvent(1, 1, false, 11) as never)
      })
      await settle(renderer)

      // Stretch forward along +X to (2.5, 1) and commit leg 1.
      await act(async () => {
        emitter.emit('grid:move', makeGridEvent(2.5, 1, false, 20) as never)
      })
      await settle(renderer)
      expect(usePlacementPreview.getState().contextNodes.length).toBeGreaterThanOrEqual(2)
      const { node, contextNodes } = usePlacementPreview.getState()

      await act(async () => {
        emitter.emit('grid:click', makeGridEvent(2.5, 1, false, 21) as never)
      })
      await settle(renderer)

      for (const n of [node!, ...contextNodes]) expect(useScene.getState().nodes[n.id]).toEqual(n)
      const runs = Object.values(useScene.getState().nodes).filter((n) => n.type === 'cabinet')
      expect(runs).toHaveLength(1)
      expect((runs[0] as CabinetNode).children.length).toBeGreaterThanOrEqual(2)

      // Pull laterally to preview an L-turn continuation.
      await act(async () => {
        emitter.emit('grid:move', makeGridEvent(2.5, 2.5, false, 30) as never)
      })
      await settle(renderer)
      const turnPreview = usePlacementPreview.getState().node as CabinetNode | null
      expect(turnPreview).not.toBeNull()
      expect(Math.abs(turnPreview!.rotation)).toBeCloseTo(Math.PI / 2, 4)

      // Cancel clears draft without committing leg 2.
      await act(async () => {
        emitter.emit('tool:cancel')
      })
      await settle(renderer)
      expect(usePlacementPreview.getState().node).toBeNull()
      expect(
        Object.values(useScene.getState().nodes).filter((n) => n.type === 'cabinet'),
      ).toHaveLength(1)
    } finally {
      await renderer.unmount()
    }
  })

  test('each leg of a continuous run is saved, and is one step to undo', async () => {
    makeBaseScene()
    useEditor.getState().setContinuation('cabinet', 'continuous')
    clearSceneHistory()
    const saved = new Set<string>()
    const unsubscribe = subscribeSceneCommits(({ changedNodeIds }) => {
      for (const id of changedNodeIds ?? []) saved.add(id)
    })
    const cabinets = () =>
      Object.values(useScene.getState().nodes).filter(({ type }) => type.startsWith('cabinet'))
    const steps = () => useScene.temporal.getState().pastStates.length
    const renderer = await mount(<CabinetTool />)
    const click = async (x: number, z: number, time: number) => {
      await act(async () => emitter.emit('grid:move', makeGridEvent(x, z, false, time) as never))
      await settle(renderer)
      const before = steps()
      const { node, contextNodes } = usePlacementPreview.getState()
      await act(async () =>
        emitter.emit('grid:click', makeGridEvent(x, z, false, time + 1) as never),
      )
      await settle(renderer)
      if (steps() > before)
        for (const n of [node!, ...contextNodes]) expect(useScene.getState().nodes[n.id]).toEqual(n)
    }
    try {
      await click(1, 1, 10)
      expect(steps()).toBe(0)
      await click(2.5, 1, 20)
      const first = cabinets()
      expect(steps()).toBe(1)
      await click(2.5, 3, 30)
      expect(cabinets().filter(({ type }) => type === 'cabinet').length).toBeGreaterThan(1)
      expect(steps()).toBe(2)
      for (const { id } of cabinets()) expect(saved.has(id)).toBe(true)
      await act(async () => emitter.emit('tool:cancel'))
      await act(async () => useScene.temporal.getState().undo())
      expect(cabinets().map(({ id }) => id)).toEqual(first.map(({ id }) => id))
      await act(async () => useScene.temporal.getState().undo())
      expect(cabinets()).toEqual([])
    } finally {
      unsubscribe()
      await renderer.unmount()
    }
  })

  test('width extent handle reflows sibling normally and resizes alone with Alt', () => {
    const { modA, modB, extra } = makeStraightRunOnBackWall({ constrained: false })
    makeBaseScene(extra)
    const sceneApi = createSceneApi(useScene)
    const handles = (
      cabinetModuleDefinition.handles as (
        node: CabinetModuleNode,
        api: ReturnType<typeof createSceneApi>,
      ) => ExtentHandle<CabinetModuleNode>[]
    )(modA, sceneApi)
    const rightHandle = handles.find((h) => h.axis === 'x' && h.anchor === 'min')!
    expect(rightHandle).toBeDefined()

    // Normal drag grows modA from 0.5 -> 0.7 and pushes modB right by 0.2.
    const normalBinding = createExtentDrag({
      descriptor: rightHandle as ExtentHandle<AnyNode>,
      initialNode: modA as AnyNode,
      nodeId: modA.id as AnyNodeId,
      sceneApi,
      modifiers: { altKey: false },
    })
    const normalPatch = normalBinding.patch(0.7, { altKey: false })
    normalBinding.commit?.(normalPatch)
    const modAAfter = useScene.getState().nodes[modA.id] as CabinetModuleNode
    const modBAfter = useScene.getState().nodes[modB.id] as CabinetModuleNode
    expect(modAAfter.width).toBeCloseTo(0.7, 4)
    expect(modBAfter.position[0]).toBeCloseTo(modB.position[0] + 0.2, 4)

    // Alt-free drag grows modA alone without moving modB.
    const modBPosBeforeAlt = modBAfter.position[0]
    const altBinding = createExtentDrag({
      descriptor: rightHandle as ExtentHandle<AnyNode>,
      initialNode: modAAfter as AnyNode,
      nodeId: modA.id as AnyNodeId,
      sceneApi,
      modifiers: { altKey: true },
    })
    const altPatch = altBinding.patch(0.85, { altKey: true })
    altBinding.commit?.(altPatch)
    expect((useScene.getState().nodes[modA.id] as CabinetModuleNode).width).toBeCloseTo(0.85, 4)
    expect((useScene.getState().nodes[modB.id] as CabinetModuleNode).position[0]).toBeCloseTo(
      modBPosBeforeAlt,
      4,
    )
  })

  test('2D module move in a rotated run writes run-local coordinates', () => {
    const run = CabinetNode.parse({
      id: 'cabinet_rotated-2d',
      parentId: LEVEL_ID,
      position: [1, 0, 2],
      rotation: Math.PI / 2,
      children: ['cabinet-module_rotated-2d'],
    })
    const mod = CabinetModuleNode.parse({
      id: 'cabinet-module_rotated-2d',
      parentId: run.id,
      position: [0, 0.1, 0],
      width: 0.6,
      depth: 0.6,
    })
    makeBaseScene([run, mod])
    const session = cabinetModuleFloorplanMoveTarget({
      node: mod,
      nodes: useScene.getState().nodes,
      sceneApi: createSceneApi(useScene),
    })
    // Moving along plan -Z by 0.5 corresponds to +X in a +90deg rotated run frame.
    session.apply({
      planPoint: [1, 1.5],
      modifiers: { shiftKey: false, altKey: true, ctrlKey: false, metaKey: false },
    })
    expect(session.canCommit!()).toBe(true)
    session.commit!()

    const moved = useScene.getState().nodes[mod.id] as CabinetModuleNode
    expect(moved.position[0]).toBeCloseTo(0.5, 4)
    expect(moved.position[2]).toBeCloseTo(0, 4)
  })

  test('deletion cascades empty run and unlinks removed L-corner legs', () => {
    const run = CabinetNode.parse({
      id: 'cabinet_del-run',
      parentId: LEVEL_ID,
      position: [0, 0, 0],
      children: ['cabinet-module_del-mod'],
    })
    const mod = CabinetModuleNode.parse({
      id: 'cabinet-module_del-mod',
      parentId: run.id,
      position: [0, 0.1, 0],
      width: 0.9,
      depth: 0.6,
    })
    makeBaseScene([run, mod])
    const sceneApi = createSceneApi(useScene)
    addCornerRun({ module: mod, run, sceneApi, side: 'right' })

    const legIds = (
      (
        useScene.getState().nodes[mod.id]?.metadata as {
          cabinetCornerSourceLink?: { linkedRunIds?: AnyNodeId[] }
        }
      )?.cabinetCornerSourceLink?.linkedRunIds ?? []
    ).slice()
    expect(legIds.length).toBeGreaterThan(0)
    const externalLeg = legIds.find((id) => useScene.getState().nodes[id]?.parentId !== run.id)
    const targetLeg = externalLeg ?? legIds[0]!
    useScene.getState().deleteNode(targetLeg)
    const remainingLinks =
      (
        useScene.getState().nodes[mod.id]?.metadata as {
          cabinetCornerSourceLink?: { linkedRunIds?: AnyNodeId[] }
        }
      )?.cabinetCornerSourceLink?.linkedRunIds ?? []
    expect(remainingLinks).not.toContain(targetLeg)

    // Delete remaining legs, then the sole module — empty run cascades away.
    for (const id of remainingLinks) {
      useScene.getState().deleteNode(id)
    }
    useScene.getState().deleteNode(mod.id)
    expect(useScene.getState().nodes[mod.id]).toBeUndefined()
    expect(useScene.getState().nodes[run.id]).toBeUndefined()
  })

  test('compartment height resize preserves carcass height and sibling minimums', () => {
    const stack: CabinetCompartment[] = [
      { id: 'c0', type: 'drawer', height: 0.24, drawerCount: 1 },
      { id: 'c1', type: 'shelf', height: 0.24, shelfCount: 1 },
      { id: 'c2', type: 'door', height: 0.24, doorType: 'double', shelfCount: 1 },
    ]
    const resized = resizeCabinetCompartmentStack(
      { width: 0.6, carcassHeight: 0.72, stack },
      0,
      0.4,
    )
    const normalized = normalizeCabinetStack({ width: 0.6, carcassHeight: 0.72, stack: resized })
    const total = normalized.reduce((sum, row) => sum + (row.height ?? 0), 0)
    expect(normalized[0]!.height).toBeCloseTo(0.4, 5)
    expect(total).toBeCloseTo(0.72, 5)
    expect(normalized[1]!.height!).toBeGreaterThanOrEqual(0.1)
    expect(normalized[2]!.height!).toBeGreaterThanOrEqual(0.1)
  })
})
