import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeId,
  BuildingNode,
  CabinetModuleNode,
  type CabinetModuleNode as CabinetModuleNodeType,
  CabinetNode,
  type CabinetNode as CabinetNodeType,
  ClassElementNode,
  type CollectionId,
  ColumnNode,
  configureArtifactStore,
  DoorNode,
  ElementTypeNode,
  type GeometryArtifactManifest,
  getArtifactStore,
  ItemNode,
  initializeWallLayout,
  isNativeRoof,
  isNativeWall,
  isNativeWindow,
  LevelNode,
  linksOf,
  MeasurementNode,
  nodeRegistry,
  PipeSegmentNode,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  SceneMaterial,
  type SceneMaterialId,
  SlabNode,
  StructuralGridNode,
  setPortLink,
  useScene,
  WallNode,
  WindowNode,
  ZoneNode,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { z } from 'zod'
import { cutSelectionToEditorClipboard } from '../components/editor/group-actions'
import useFloorplanMode from '../store/use-floorplan-mode'
import {
  bringBuildArtifacts,
  clipboardSourceIds,
  copySelectedNodesToEditorClipboard,
  duplicateNodesToLevel,
  getEditorClipboardSnapshot,
  pasteEditorClipboardToLevel,
  pasteSystemEditorClipboardToLevel,
} from './scene-clipboard'

const sourceLevelId = 'level_clipboard-source' as LevelNode['id']
const targetLevelId = 'level_clipboard-target' as LevelNode['id']
const runId = 'cabinet_clipboard-run' as CabinetNodeType['id']
const leftModuleId = 'cabinet-module_clipboard-left' as CabinetModuleNodeType['id']
const rightModuleId = 'cabinet-module_clipboard-right' as CabinetModuleNodeType['id']

function makeLevel(id: AnyNodeId, children: AnyNodeId[] = []): AnyNode {
  return {
    id,
    type: 'level',
    object: 'node',
    visible: true,
    name: '',
    metadata: {},
    position: [0, 0, 0],
    rotation: 0,
    parentId: null,
    level: 0,
    children,
  } as unknown as AnyNode
}

function seedCabinetRun() {
  const sourceLevel = makeLevel(sourceLevelId, [runId])
  const targetLevel = makeLevel(targetLevelId)
  const run = CabinetNode.parse({
    id: runId,
    parentId: sourceLevelId,
    position: [1, 0, 2],
    rotation: 0,
    children: [leftModuleId, rightModuleId],
    withCountertop: true,
    showPlinth: true,
  })
  const leftModule = CabinetModuleNode.parse({
    id: leftModuleId,
    parentId: runId,
    position: [-0.45, 0.1, 0],
    width: 0.9,
    showPlinth: false,
    withCountertop: false,
  })
  const rightModule = CabinetModuleNode.parse({
    id: rightModuleId,
    parentId: runId,
    position: [0.45, 0.1, 0],
    width: 0.9,
    showPlinth: false,
    withCountertop: false,
  })

  // A cabinet stands in its run, as its kind declares.
  registerNode({
    kind: 'cabinet-module',
    schemaVersion: 1,
    category: 'furnish',
    schema: CabinetModuleNode,
    capabilities: {
      duplicable: { subtree: true },
      movable: {
        parentFrame: {
          resolveParent: (node: AnyNode, nodes: Record<string, AnyNode>) =>
            nodes[node.parentId ?? ''] ?? null,
        },
      },
    },
    defaults: () => ({}),
  } as never)

  useScene.setState({
    nodes: {
      [sourceLevel.id]: sourceLevel,
      [targetLevel.id]: targetLevel,
      [run.id]: run as AnyNode,
      [leftModule.id]: leftModule as AnyNode,
      [rightModule.id]: rightModule as AnyNode,
    },
    materials: {},
    rootNodeIds: [sourceLevel.id, targetLevel.id],
  } as never)
  useViewer.getState().setSelection({
    levelId: sourceLevelId,
    selectedIds: [],
  })
}

function isPastedCabinetRun(node: AnyNode): node is CabinetNodeType {
  return node.type === 'cabinet' && node.id !== runId
}

function pastedCabinetRun() {
  return Object.values(useScene.getState().nodes).find(isPastedCabinetRun)
}

const tierCost = {
  storedTriangles: 12,
  drawnTriangles: 12,
  drawGroups: 1,
  storedBytes: 1024,
  geometryBytes: 768,
}

function copyScriptedWindow(
  projectId: string | null = 'project_clipboard-source',
  lods?: GeometryArtifactManifest['lods'],
) {
  let text = ''
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: async () => text,
      writeText: async (value: string) => {
        text = value
      },
    },
  })
  const node = WindowNode.parse({
    id: 'window_clipboard-scripted',
    parentId: sourceLevelId,
    source: {
      kind: 'script',
      script: 'a'.repeat(64),
      artifact: 'b'.repeat(64),
      manifest: { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, triangles: 12, lods },
    },
  })
  useScene.setState((state) => ({
    nodes: {
      ...state.nodes,
      [node.id]: node,
      [sourceLevelId]: makeLevel(sourceLevelId, [node.id]),
    },
  }))
  useViewer.getState().setProjectId(projectId)
  expect(copySelectedNodesToEditorClipboard([node.id])).toBe(true)
  useViewer.getState().setProjectId('project_clipboard-target')
  return node
}

describe('scene clipboard', () => {
  let restoreRegistry: () => void
  beforeEach(() => {
    restoreRegistry = nodeRegistry._snapshot()
    seedCabinetRun()
    useScene.temporal.getState().clear()
  })
  afterEach(() => restoreRegistry())

  test('portable copies of typed furniture share their shape even when a destination ID is taken', () => {
    const definition = ElementTypeNode.parse({
      id: 'element-type_chair',
      name: 'Chair',
      bimClass: 'furniture',
      shapeSource: {
        kind: 'mesh',
        plainGeometry: {
          bounds: [0, 0, 0, 1, 0, 1],
          geometryHash: 'chair',
          parts: [
            {
              partId: 'seat',
              materialSlot: 'finish',
              positions: [0, 0, 0, 0, 0, 1, 1, 0, 0],
              indices: [0, 1, 2],
              normals: [0, 1, 0, 0, 1, 0, 0, 1, 0],
            },
          ],
          materialSlots: [
            { slotId: 'finish', default: { color: '#b69473', metalness: 0.08, roughness: 0.62 } },
          ],
        },
      },
    })
    const chairs = ['furniture_blue', 'furniture_red'].map((id) =>
      ClassElementNode.parse({
        id,
        type: 'furniture',
        typeId: definition.id,
        parentId: sourceLevelId,
        containedIn: sourceLevelId,
      }),
    )
    useScene.setState({
      nodes: {
        [sourceLevelId]: makeLevel(
          sourceLevelId,
          chairs.map((n) => n.id),
        ),
        [definition.id]: definition,
        ...Object.fromEntries(chairs.map((n) => [n.id, n])),
      },
      rootNodeIds: [sourceLevelId, definition.id],
    })
    expect(copySelectedNodesToEditorClipboard(chairs.map((n) => n.id))).toBe(true)
    const other = { ...definition, name: 'Different type' }
    useScene.setState({
      nodes: { [targetLevelId]: makeLevel(targetLevelId), [other.id]: other },
      rootNodeIds: [targetLevelId, other.id],
    })
    const result = pasteEditorClipboardToLevel(targetLevelId)!
    expect(result.pastedIds).toHaveLength(2)
    const { nodes, rootNodeIds } = useScene.getState()
    const types = result.pastedIds.map((id) => (nodes[id] as (typeof chairs)[number]).typeId!)
    expect(types[0]).toBe(types[1])
    expect(nodes[other.id]?.name).toBe('Different type')
    expect(nodes[types[0]!]?.name).toBe('Chair')
    expect(rootNodeIds).toContain(types[0]!)
    expect(useViewer.getState().selection.selectedIds).toEqual(result.pastedIds)
    expect(nodes[types[0]!]).toMatchObject({ shapeSource: definition.shapeSource })
  })

  test('copying a run still works with a cycle above it', () => {
    const { nodes } = useScene.getState()
    let reads = 0
    const level = {
      ...nodes[sourceLevelId]!,
      get parentId() {
        if (++reads > 100) throw new Error('Unbounded clipboard parent walk')
        return sourceLevelId
      },
    }
    // Normal edits reject cycles. Supply the already-loaded snapshot at the clipboard boundary.
    const snapshot = { ...useScene.getState(), nodes: { ...nodes, [sourceLevelId]: level } }
    const read = spyOn(useScene, 'getState').mockReturnValue(snapshot)
    try {
      expect(copySelectedNodesToEditorClipboard([runId])).toBe(true)
    } finally {
      read.mockRestore()
    }
  })

  test('leaves derived room surfaces out of a group copy while retaining authored slabs', () => {
    const derived = SlabNode.parse({
      parentId: sourceLevelId,
      boundary: 'auto',
      autoFromWalls: true,
      plateRole: 'base',
      polygon: [
        [0, 0],
        [4, 0],
        [4, 3],
        [0, 3],
      ],
    })
    const manual = SlabNode.parse({
      parentId: sourceLevelId,
      polygon: [
        [5, 0],
        [7, 0],
        [7, 2],
        [5, 2],
      ],
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [derived.id]: derived,
        [manual.id]: manual,
      },
    }))
    expect(copySelectedNodesToEditorClipboard([runId, derived.id, manual.id])).toBe(true)
    expect(getEditorClipboardSnapshot()?.rootIds).toEqual([runId, manual.id])
    expect(getEditorClipboardSnapshot()?.nodes.some((node) => node.id === derived.id)).toBe(false)
    const result = pasteEditorClipboardToLevel(targetLevelId)
    expect(result?.pastedIds).toHaveLength(2)
    expect(
      Object.values(useScene.getState().nodes).filter(
        (node) => node.type === 'slab' && node.parentId === targetLevelId,
      ),
    ).toHaveLength(1)
  })

  test('copies a selected cabinet run as one subtree instead of independent modules', () => {
    const copied = copySelectedNodesToEditorClipboard([runId, leftModuleId, rightModuleId])

    expect(copied).toBe(true)
    expect(getEditorClipboardSnapshot()?.rootIds).toEqual([runId])

    const result = pasteEditorClipboardToLevel(targetLevelId)
    expect(result?.pastedIds).toHaveLength(1)

    const pastedRun = pastedCabinetRun()
    expect(pastedRun).toBeDefined()
    expect(pastedRun?.parentId).toBe(targetLevelId)
    expect(pastedRun?.children).toHaveLength(2)

    for (const childId of pastedRun?.children ?? []) {
      const child = useScene.getState().nodes[childId as AnyNodeId]
      expect(child?.type).toBe('cabinet-module')
      expect(child?.parentId).toBe(pastedRun?.id)
    }

    const sourceRun = useScene.getState().nodes[runId]
    expect(sourceRun?.type).toBe('cabinet')
    expect((sourceRun as CabinetNodeType | undefined)?.children).toEqual([
      leftModuleId,
      rightModuleId,
    ] satisfies CabinetModuleNodeType['id'][])
  })

  test('promotes a complete module selection to the cabinet run before copying', () => {
    const copied = copySelectedNodesToEditorClipboard([leftModuleId, rightModuleId])

    expect(copied).toBe(true)
    expect(getEditorClipboardSnapshot()?.rootIds).toEqual([runId])

    const result = pasteEditorClipboardToLevel(targetLevelId)
    expect(result?.pastedIds).toHaveLength(1)
    expect(pastedCabinetRun()?.children).toHaveLength(2)
  })

  test('copies one cabinet of a run as a run of its own, and a cut takes only that one', () => {
    expect(copySelectedNodesToEditorClipboard([rightModuleId])).toBe(true)
    expect(clipboardSourceIds()).toEqual([rightModuleId])

    expect(pasteEditorClipboardToLevel(targetLevelId)?.pastedIds).toHaveLength(1)
    const { nodes } = useScene.getState()
    const pasted = pastedCabinetRun()
    expect(pasted?.children).toHaveLength(1)
    expect(nodes[pasted!.children[0] as AnyNodeId]).toMatchObject({
      parentId: pasted!.id,
      position: [0.45, 0.1, 0],
    })
    expect((nodes[runId] as CabinetNodeType).children).toHaveLength(2)

    copySelectedNodesToEditorClipboard([leftModuleId, rightModuleId])
    expect(clipboardSourceIds()).toEqual([runId])
  })

  test('remaps a measurement association when its host is copied with it', () => {
    const wall = WallNode.parse({
      id: 'wall_clipboard-host',
      type: 'wall',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [3, 0],
    })
    const measurement = MeasurementNode.parse({
      id: 'measurement_clipboard-associated',
      type: 'measurement',
      parentId: sourceLevelId,
      measurement: {
        kind: 'distance',
        points: [
          {
            kind: 'feature',
            reference: { nodeId: wall.id, featureId: 'wall:face:left', parameters: { t: 0 } },
            fallback: [0, 0, 0],
          },
          [3, 0, 0],
        ],
      },
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id, measurement.id]),
        [wall.id]: wall,
        [measurement.id]: measurement,
      },
    }))

    expect(copySelectedNodesToEditorClipboard([wall.id, measurement.id])).toBe(true)
    expect(pasteEditorClipboardToLevel(targetLevelId)?.pastedIds).toHaveLength(2)

    const pastedWall = Object.values(useScene.getState().nodes).find(
      (node) => isNativeWall(node) && node.id !== wall.id,
    )
    const pastedMeasurement = Object.values(useScene.getState().nodes).find(
      (node) => node.type === 'measurement' && node.id !== measurement.id,
    )
    expect(pastedWall?.type).toBe('wall')
    expect(pastedMeasurement?.type).toBe('measurement')
    if (
      !isNativeWall(pastedWall) ||
      pastedMeasurement?.type !== 'measurement' ||
      pastedMeasurement.measurement.kind !== 'distance'
    ) {
      return
    }
    const anchor = pastedMeasurement.measurement.points[0]
    expect(Array.isArray(anchor)).toBe(false)
    if (!Array.isArray(anchor)) expect(anchor.reference.nodeId).toBe(pastedWall.id)
  })

  test('detaches a standalone copied opening so its move tool can rehost it', () => {
    const wall = WallNode.parse({
      id: 'wall_clipboard-window-host',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [3, 0],
    })
    const window = WindowNode.parse({
      id: 'window_clipboard-standalone',
      parentId: wall.id,
      wallId: wall.id,
      position: [1.5, 1.2, 0],
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
        [wall.id]: { ...wall, children: [window.id] },
        [window.id]: window,
      },
    }))

    expect(copySelectedNodesToEditorClipboard([window.id])).toBe(true)
    const result = pasteEditorClipboardToLevel(targetLevelId)
    expect(result?.pastedIds).toHaveLength(1)

    const pastedWindow = result?.pastedIds[0]
      ? useScene.getState().nodes[result.pastedIds[0]]
      : undefined
    expect(pastedWindow?.type).toBe('window')
    if (isNativeWindow(pastedWindow)) {
      expect(pastedWindow.parentId).toBe(targetLevelId)
      expect(pastedWindow.wallId).toBeUndefined()
      expect(pastedWindow.roofSegmentId).toBeUndefined()
    }
  })

  test('an opening copied alone is as high as it was over the floor worked on', () => {
    const wall = WallNode.parse({
      id: 'wall_clipboard-tall',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [3, 0],
      top: { target: targetLevelId, feature: 'top', offset: 0 },
    })
    const window = WindowNode.parse({
      id: 'window_clipboard-upstairs',
      parentId: wall.id,
      wallId: wall.id,
      height: 1,
      position: [1.5, 4.4, 0],
    })
    const building = BuildingNode.parse({
      id: 'building_clipboard',
      children: [sourceLevelId, targetLevelId],
    })
    const storey = { parentId: building.id, height: 3 }
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [building.id]: building,
        [sourceLevelId]: { ...makeLevel(sourceLevelId, [wall.id]), ...storey } as AnyNode,
        [targetLevelId]: { ...makeLevel(targetLevelId), ...storey, level: 1 } as AnyNode,
        [wall.id]: { ...wall, children: [window.id] },
        [window.id]: window,
      },
    }))
    const copiedOn = (levelId: LevelNode['id']) => {
      useViewer.getState().setSelection({ buildingId: building.id, levelId })
      copySelectedNodesToEditorClipboard([window.id])
      const { pastedIds } = pasteEditorClipboardToLevel(targetLevelId)!
      return (useScene.getState().nodes[pastedIds[0]!] as WindowNode).position[1]
    }
    expect(copiedOn(targetLevelId)).toBeCloseTo(1.4, 6)
    expect(copiedOn(sourceLevelId)).toBeCloseTo(4.4, 6)
  })

  test('a cut taller than the copied wall explains the refusal before adding anything', () => {
    const wall = WallNode.parse({
      id: 'wall_short',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [6, 0],
      height: 2,
    })
    const pane = WindowNode.parse({
      id: 'window_tall',
      parentId: wall.id,
      wallId: wall.id,
      position: [3, 2, 0],
      height: 3,
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
        [wall.id]: { ...wall, children: [pane.id] },
        [pane.id]: pane,
      },
    }))
    useFloorplanMode.getState().dismissNotice()
    const before = useScene.getState().nodes
    expect(copySelectedNodesToEditorClipboard([wall.id])).toBe(true)
    const result = pasteEditorClipboardToLevel(targetLevelId)
    expect(result?.pastedIds).toEqual([])
    expect(useFloorplanMode.getState().notice?.message).toContain('exceeds its wall top')
    expect(useScene.getState().nodes).toBe(before)
  })

  test('windows pasted with their wall fit under its top, sill at the floor when taller', () => {
    const wall = WallNode.parse({
      id: 'wall_clipboard-low',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [6, 0],
      height: 2.5,
    })
    const fanlight = WindowNode.parse({
      id: 'window_clipboard-fanlight',
      parentId: wall.id,
      wallId: wall.id,
      position: [1, 1.8, 0],
      height: 1.5,
    })
    const scripted = WindowNode.parse({
      id: 'window_clipboard-tall-script',
      parentId: wall.id,
      wallId: wall.id,
      position: [4, 2, 0],
      height: 1,
      source: {
        kind: 'script',
        script: 'a'.repeat(64),
        artifact: 'b'.repeat(64),
        manifest: { bounds: { min: [-0.5, 0, -0.1], max: [0.5, 3, 0.1] }, triangles: 12 },
      },
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
        [wall.id]: { ...wall, children: [fanlight.id, scripted.id] },
        [fanlight.id]: fanlight,
        [scripted.id]: scripted,
      },
    }))

    expect(copySelectedNodesToEditorClipboard([wall.id])).toBe(true)
    const pastedWallId = pasteEditorClipboardToLevel(targetLevelId)!.pastedIds[0]!
    const pasted = useScene.getState().nodes[pastedWallId] as WallNode
    const [fanlightY, scriptedY] = pasted.children.map(
      (id) => (useScene.getState().nodes[id as AnyNodeId] as WindowNode).position[1],
    )
    expect(fanlightY).toBeCloseTo(2.5 - 1.5 / 2)
    expect(scriptedY).toBeCloseTo(3 / 2)
  })

  test('doors pasted with their wall fit with their side panels, transom and operator box', () => {
    const wall = WallNode.parse({
      id: 'wall_clipboard-entrance',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [6, 0],
      height: 2.5,
    })
    // Its 0.9 m side panels reach past the wall's start: the leaf centre is only 0.9 m along.
    const entrance = DoorNode.parse({
      id: 'door_clipboard-entrance',
      parentId: wall.id,
      wallId: wall.id,
      position: [0.9, 1.05, 0],
      doorType: 'sliding',
      slidingStyle: 'bi-parting',
      leafCount: 2,
      width: 1.6,
      height: 2.1,
      sidelightLeft: 0.9,
      sidelightRight: 0.9,
      transomHeight: 0.5,
      operator: 'exposed',
    })
    // An opening past its wall's end is only found in a stored scene: an edit refuses it.
    const { nodes: before, rootNodeIds } = useScene.getState()
    useScene.getState().setScene(
      {
        ...before,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
        [wall.id]: { ...wall, children: [entrance.id] },
        [entrance.id]: entrance,
      },
      rootNodeIds,
    )

    expect(copySelectedNodesToEditorClipboard([wall.id])).toBe(true)
    const pastedWallId = pasteEditorClipboardToLevel(targetLevelId)!.pastedIds[0]!
    const pasted = useScene.getState().nodes[pastedWallId] as WallNode
    const door = useScene.getState().nodes[pasted.children[0] as AnyNodeId] as DoorNode
    // Slid along so the whole 3.4 m cutout is on the wall…
    expect(door.position[0]).toBeCloseTo(1.7)
    // …and the transom shrunk to what the leaves and the 0.15 m head leave of the 2.5 m wall.
    expect(door.transomHeight).toBeCloseTo(0.25)
  })

  test('a pasted automatic door gives up its whole transom where the wall has no room over it', () => {
    // 2.1 m leaves under a 0.15 m box fill the 2.25 m wall.
    const wall = WallNode.parse({
      id: 'wall_clipboard-full',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [6, 0],
      height: 2.25,
    })
    const boxed = DoorNode.parse({
      id: 'door_clipboard-full',
      parentId: wall.id,
      wallId: wall.id,
      position: [3, 1.05, 0],
      width: 1,
      height: 2.1,
      doorType: 'sliding',
      slidingStyle: 'single',
      sidelightLeft: 1.1,
      operator: 'exposed',
      transomHeight: 0.5,
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
        [wall.id]: { ...wall, children: [boxed.id] },
        [boxed.id]: boxed,
      },
    }))
    expect(copySelectedNodesToEditorClipboard([wall.id])).toBe(true)
    const pastedWallId = pasteEditorClipboardToLevel(targetLevelId)!.pastedIds[0]!
    const pasted = useScene.getState().nodes[pastedWallId] as WallNode
    const door = useScene.getState().nodes[pasted.children[0] as AnyNodeId] as DoorNode
    expect(door.transomHeight).toBe(0)
  })

  test('an ordinary door pasted with its wall keeps its transom, and is slid whole onto the wall', () => {
    // A hinged door 2.1 m high under a 0.5 m transom, its wall 2.4 m: only the door tools shrink it.
    const wall = WallNode.parse({
      id: 'wall_clipboard-plain',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [6, 0],
      height: 2.4,
    })
    const plain = DoorNode.parse({
      id: 'door_clipboard-transom',
      parentId: wall.id,
      wallId: wall.id,
      position: [0.3, 1.05, 0],
      width: 0.9,
      height: 2.1,
      sidelightLeft: 0.4,
      transomHeight: 0.5,
    })
    // An opening past its wall's end is only found in a stored scene: an edit refuses it.
    const { nodes: before, rootNodeIds } = useScene.getState()
    useScene.getState().setScene(
      {
        ...before,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
        [wall.id]: { ...wall, children: [plain.id] },
        [plain.id]: plain,
      },
      rootNodeIds,
    )

    expect(copySelectedNodesToEditorClipboard([wall.id])).toBe(true)
    const pastedWallId = pasteEditorClipboardToLevel(targetLevelId)!.pastedIds[0]!
    const pasted = useScene.getState().nodes[pastedWallId] as WallNode
    const door = useScene.getState().nodes[pasted.children[0] as AnyNodeId] as DoorNode
    expect(door.transomHeight).toBe(0.5)
    // Its cutout, 0.4 m side panel included, starts at the wall's end.
    expect(door.position[0]).toBeCloseTo(0.85)
    expect(door.position[1]).toBeCloseTo(1.05)
  })

  for (const [name, top] of [
    ['flat', { height: 2.2 }],
    ['sloped', { height: 2.2, endHeightOffset: -0.6 }],
  ] as const)
    test(`a door the ${name} wall pasted with it is too low for is left out, as the panel refuses`, () => {
      const wall = WallNode.parse({
        id: 'wall_clipboard-too-low',
        parentId: sourceLevelId,
        start: [0, 0],
        end: [6, 0],
        ...top,
      })
      const door = (id: DoorNode['id'], x: number, fields: Partial<DoorNode>) =>
        DoorNode.parse({
          id,
          parentId: wall.id,
          wallId: wall.id,
          position: [x, 1.05, 0],
          width: 1,
          height: 2.1,
          ...fields,
        })
      const automatic = { doorType: 'sliding', slidingStyle: 'single', sidelightLeft: 1.1 } as const
      // 2.1 m leaves under a 0.15 m box in the reveal need 2.25 m; nowhere is the wall that high.
      const boxed = door('door_clipboard-boxed', 2, { ...automatic, operator: 'exposed' })
      // 2.1 m leaves lapping the head by 0.15 m, their rail over them: 2.28 m on the face.
      const lapping = door('door_clipboard-lapping', 4.5, {
        ...automatic,
        mounting: 'face',
        mountingOverlap: 0.15,
      })
      // A plain door keeps today's paste.
      const plain = door('door_clipboard-plain', 1, { width: 0.9 })
      useScene.setState((state) => ({
        nodes: {
          ...state.nodes,
          [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
          [wall.id]: { ...wall, children: [boxed.id, lapping.id, plain.id] },
          [boxed.id]: boxed,
          [lapping.id]: lapping,
          [plain.id]: plain,
        },
      }))

      expect(copySelectedNodesToEditorClipboard([wall.id])).toBe(true)
      const result = pasteEditorClipboardToLevel(targetLevelId)!
      const nodes = useScene.getState().nodes
      const pasted = nodes[result.pastedIds[0]!] as WallNode
      const doors = Object.values(nodes).filter(
        (node) => node.type === 'door' && node.parentId === pasted.id,
      )
      expect(doors.map((node) => (node as DoorNode).doorType)).toEqual(['hinged'])
      expect(pasted.children as string[]).toEqual([doors[0]!.id])
      expect(result.skippedIds).toEqual([boxed.id, lapping.id])
    })

  // A roof lives on the level above the walls that carry it: a paste puts it there, and walls
  // pasted on the roof level's row go to the storey it covers.
  function roofedRoomOn(levelId: LevelNode['id']) {
    const corners: [number, number][] = [
      [0, 0],
      [8, 0],
      [8, 6],
      [0, 6],
    ]
    const walls = corners.map((start, i) =>
      WallNode.parse({ parentId: levelId, start, end: corners[(i + 1) % 4], height: 2.5 }),
    )
    const segment = RoofSegmentNode.parse({ width: 8, depth: 6, wallHeight: 0 })
    const roof = RoofNode.parse({
      parentId: levelId,
      position: [4, 2.5, 3],
      children: [segment.id],
    })
    return {
      walls,
      roof,
      segment: RoofSegmentNode.parse({
        ...segment,
        parentId: roof.id,
        containedIn: roof.containedIn,
      }),
    }
  }

  function seedHouse(...levels: LevelNode[]) {
    const building = BuildingNode.parse({ children: levels.map((level) => level.id) })
    const { walls, roof, segment } = roofedRoomOn(sourceLevelId)
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [...walls.map((wall) => wall.id), roof.id]),
        ...Object.fromEntries(walls.map((wall) => [wall.id, wall])),
        [roof.id]: roof,
        [segment.id]: segment,
        [building.id]: building,
        ...Object.fromEntries(
          levels.map((level) => [level.id, { ...level, parentId: building.id }]),
        ),
      },
    }))
    return { walls, roof }
  }

  test('a pasted dormer follows a copied support but preserves an external support', () => {
    const storey = LevelNode.parse({ level: 0 })
    const { roof } = seedHouse(storey)
    const support = { kind: 'roof', roofSegmentId: roof.children[0], localPosition: [1, 2] }
    const dormer = RoofNode.parse({ parentId: sourceLevelId, support })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [dormer.id]: dormer,
        [sourceLevelId]: makeLevel(sourceLevelId, [roof.id, dormer.id]),
      },
    }))
    expect(copySelectedNodesToEditorClipboard([roof.id, dormer.id])).toBe(true)
    const { pastedIds } = pasteEditorClipboardToLevel(storey.id)!
    const nodes = useScene.getState().nodes
    const copies = pastedIds.map((id) => nodes[id] as RoofNode)
    const host = copies.find((n) => n.support.kind !== 'roof')!
    expect(host.children[0]).not.toBe(roof.children[0])
    expect(copies.find((n) => n.support.kind === 'roof')?.support).toMatchObject({
      ...support,
      roofSegmentId: host.children[0],
    })
    expect((nodes[dormer.id] as RoofNode).support).toMatchObject(support)
    expect(copySelectedNodesToEditorClipboard([dormer.id])).toBe(true)
    const single = pasteEditorClipboardToLevel(storey.id)!
    expect((useScene.getState().nodes[single.pastedIds[0]!] as RoofNode).support).toMatchObject(
      support,
    )
  })

  test('a roof copied with an opening keeps the opening on the copied segment', () => {
    const storey = LevelNode.parse({ level: 0 })
    const { roof } = seedHouse(storey)
    const segment = useScene.getState().nodes[roof.children[0]! as AnyNodeId] as RoofSegmentNode
    const window = WindowNode.parse({
      parentId: segment.id,
      roofSegmentId: segment.id,
      roofFace: 'front',
      position: [2, 1, 0],
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [segment.id]: { ...segment, children: [window.id] },
        [window.id]: window,
      },
    }))
    expect(copySelectedNodesToEditorClipboard([roof.id])).toBe(true)
    const { pastedIds } = pasteEditorClipboardToLevel(storey.id)!
    const nodes = useScene.getState().nodes
    const copy = nodes[pastedIds[0]!] as RoofNode
    const copiedSegment = nodes[copy.children[0]! as AnyNodeId] as RoofSegmentNode
    expect(copiedSegment.id).not.toBe(segment.id)
    expect(nodes[copiedSegment.children[0]! as AnyNodeId]).toMatchObject({
      parentId: copiedSegment.id,
      roofSegmentId: copiedSegment.id,
      roofFace: 'front',
    })
    expect((nodes[window.id] as WindowNode).roofSegmentId).toBe(segment.id)
  })

  test('walls pasted with the roof they carry: the roof lands on a new Roof level, in one undo step', () => {
    const storey = LevelNode.parse({ level: 0 })
    const { walls, roof } = seedHouse(storey)
    const before = Object.keys(useScene.getState().nodes).length
    expect(copySelectedNodesToEditorClipboard([...walls.map((wall) => wall.id), roof.id])).toBe(
      true,
    )
    const { pastedIds } = pasteEditorClipboardToLevel(storey.id)!
    const nodes = useScene.getState().nodes
    const pastedRoof = pastedIds.map((id) => nodes[id]!).find(isNativeRoof)!
    const roofLevel = nodes[pastedRoof.parentId as AnyNodeId] as LevelNode
    expect(roofLevel).toMatchObject({ type: 'level', level: 1, metadata: { role: 'roof' } })
    expect(roofLevel.children).toEqual([pastedRoof.id])
    expect((nodes[storey.id] as LevelNode).children).toHaveLength(4)
    useScene.temporal.getState().undo()
    expect(Object.keys(useScene.getState().nodes)).toHaveLength(before)
  })

  test('a roof is not pasted into a built storey: the scene stays as it was and the person is told', () => {
    const storey = LevelNode.parse({ level: 0 })
    const above = LevelNode.parse({ level: 1 })
    const { walls, roof } = seedHouse(storey, above)
    const upper = roofedRoomOn(above.id).walls
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [above.id]: { ...state.nodes[above.id]!, children: upper.map((wall) => wall.id) },
        ...Object.fromEntries(upper.map((wall) => [wall.id, wall])),
      } as typeof state.nodes,
    }))
    expect(copySelectedNodesToEditorClipboard([...walls.map((wall) => wall.id), roof.id])).toBe(
      true,
    )
    const before = useScene.getState().nodes
    expect(pasteEditorClipboardToLevel(storey.id)).toMatchObject({
      blockedBy: 'roof',
      pastedIds: [],
    })
    expect(useScene.getState().nodes).toEqual(before)
    expect(useFloorplanMode.getState().notice?.message).toBe(
      'A storey above is in the way of this roof, so nothing was changed.',
    )
  })

  test('walls pasted on the roof level go to the storey it covers, the selection with them', () => {
    const storey = LevelNode.parse({ level: 0 })
    const roofLevel = LevelNode.parse({ level: 1, metadata: { role: 'roof' } })
    const { walls } = seedHouse(storey, roofLevel)
    expect(copySelectedNodesToEditorClipboard([walls[0]!.id])).toBe(true)
    const [pastedId] = pasteEditorClipboardToLevel(roofLevel.id)!.pastedIds
    expect(useScene.getState().nodes[pastedId!]?.parentId).toBe(storey.id)
    expect(useViewer.getState().selection.levelId).toBe(storey.id)
  })

  test('a retained roof pasted onto a roof level keeps its roof ownership and can be undone', () => {
    const storey = LevelNode.parse({ level: 0 })
    const roofLevel = LevelNode.parse({ level: 1, metadata: { role: 'roof' } })
    seedHouse(storey, roofLevel)
    const retained = ItemNode.parse({
      parentId: sourceLevelId,
      position: [1, 0.25, 2],
      metadata: { role: 'roof' },
      asset: {
        id: 'retained',
        name: 'Authored roof',
        category: 'custom',
        thumbnail: '',
        src: '/roof.glb',
      },
      provenance: { refs: [{ ns: 'source', id: 'building/roof' }] },
    })
    useScene.getState().createNode(retained, sourceLevelId)
    expect(copySelectedNodesToEditorClipboard([retained.id])).toBe(true)
    const [pastedId] = pasteEditorClipboardToLevel(roofLevel.id)!.pastedIds
    const pasted = useScene.getState().nodes[pastedId!] as typeof retained
    expect(pasted.parentId).toBe(roofLevel.id)
    expect(pasted.metadata.role).toBe('roof')
    expect(pasted.asset).toEqual(retained.asset)
    expect(pasted.provenance).toEqual(retained.provenance)
    expect(useViewer.getState().selection.levelId).toBe(roofLevel.id)
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[pastedId!]).toBeUndefined()
    expect(useScene.getState().nodes[retained.id]).toBeDefined()
  })

  // Measurements, cabinets and the like stayed on the roof level at its floor while the walls
  // copied with them went down: a paste lands on one level.
  test('a paste carrying walls lands whole on the storey a roof level covers', () => {
    const storey = LevelNode.parse({ level: 0 })
    const roofLevel = LevelNode.parse({ level: 1, metadata: { role: 'roof' } })
    const { walls } = seedHouse(storey, roofLevel)
    const measurement = MeasurementNode.parse({
      parentId: sourceLevelId,
      measurement: {
        kind: 'distance',
        points: [
          [0, 0, 0],
          [8, 0, 0],
        ],
      },
    })
    useScene.setState((state) => {
      const source = state.nodes[sourceLevelId] as LevelNode
      return {
        nodes: {
          ...state.nodes,
          [measurement.id]: measurement,
          [sourceLevelId]: { ...source, children: [...source.children, measurement.id] },
        },
      }
    })
    expect(copySelectedNodesToEditorClipboard([walls[0]!.id, measurement.id])).toBe(true)
    const { pastedIds } = pasteEditorClipboardToLevel(roofLevel.id)!
    const nodes = useScene.getState().nodes
    expect(pastedIds.map((id) => nodes[id]?.parentId)).toEqual([storey.id, storey.id])
    expect((nodes[roofLevel.id] as LevelNode).children).toEqual([])
  })

  // Pasted corner windows kept naming the originals, so the copies drew as plain windows that
  // could not be joined while the originals stood.
  test('a corner window pasted with both its walls joins its own copies; one side alone is plain', () => {
    const south = WallNode.parse({
      id: 'wall_clipboard-south',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [4, 0],
    })
    const east = WallNode.parse({
      id: 'wall_clipboard-east',
      parentId: sourceLevelId,
      start: [4, 0],
      end: [4, 3],
    })
    const onSouth = WindowNode.parse({
      id: 'window_clipboard-south',
      parentId: south.id,
      wallId: south.id,
      position: [3.4, 1.2, 0],
      width: 1.2,
      corner: { end: 'end', partnerId: 'window_clipboard-east', post: 'none' },
    })
    const onEast = WindowNode.parse({
      id: 'window_clipboard-east',
      parentId: east.id,
      wallId: east.id,
      position: [0.6, 1.2, 0],
      width: 1.2,
      corner: { end: 'start', partnerId: onSouth.id, post: 'none' },
    })
    initializeWallLayout([south, east, onSouth, onEast])
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [south.id, east.id]),
        [south.id]: { ...south, children: [onSouth.id] },
        [east.id]: { ...east, children: [onEast.id] },
        [onSouth.id]: onSouth,
        [onEast.id]: onEast,
      },
    }))
    const windowsOf = (wallIds: readonly AnyNodeId[]) =>
      wallIds.flatMap((id) =>
        (useScene.getState().nodes[id] as WallNode).children.map(
          (child) => useScene.getState().nodes[child as AnyNodeId] as WindowNode,
        ),
      )

    expect(copySelectedNodesToEditorClipboard([south.id, east.id])).toBe(true)
    const [a, b] = windowsOf(pasteEditorClipboardToLevel(targetLevelId)!.pastedIds)
    expect(a?.corner?.partnerId).toBe(b?.id)
    expect(b?.corner?.partnerId).toBe(a?.id)

    expect(copySelectedNodesToEditorClipboard([south.id])).toBe(true)
    const [alone] = windowsOf(pasteEditorClipboardToLevel(targetLevelId)!.pastedIds)
    expect(alone?.corner).toBeUndefined()
  })

  test('pasting into another building level drops foreign grid display ids and freezes column bindings', () => {
    const restore = nodeRegistry._snapshot()
    try {
      nodeRegistry._register({
        kind: 'structural-grid',
        schemaVersion: 2,
        schema: StructuralGridNode,
        defaults: () => ({}),
        category: 'structure',
        capabilities: { duplicable: true },
        floorplanScope: 'building',
      })
      const source = BuildingNode.parse({ id: 'building_copy_source' })
      const target = BuildingNode.parse({ id: 'building_copy_target' })
      const sourceLevel = LevelNode.parse({ id: sourceLevelId, parentId: source.id })
      const targetLevel = LevelNode.parse({ id: targetLevelId, parentId: target.id })
      const axis = StructuralGridNode.parse({
        id: 'structural-grid_copy',
        parentId: source.id,
        start: [0, 3],
        end: [10, 3],
        showOnLevels: [sourceLevel.id],
      })
      const col = ColumnNode.parse({
        id: 'column_copy',
        parentId: sourceLevel.id,
        position: [2, 0, 3],
        planBinding: { primary: { target: axis.id, offset: 0 }, along: 2 },
      })
      useScene.setState({
        nodes: Object.fromEntries(
          [source, target, sourceLevel, targetLevel, axis, col].map((node) => [node.id, node]),
        ),
        rootNodeIds: [source.id, target.id],
      })
      expect(copySelectedNodesToEditorClipboard([axis.id])).toBe(true)
      const pastedGridId = pasteEditorClipboardToLevel(targetLevel.id)!.pastedIds[0]!
      const pastedGrid = useScene.getState().nodes[pastedGridId] as StructuralGridNode
      expect(pastedGrid.parentId).toBe(target.id)
      expect(pastedGrid.showOnLevels).toBeUndefined()
      expect(copySelectedNodesToEditorClipboard([col.id])).toBe(true)
      const pastedColumnId = pasteEditorClipboardToLevel(targetLevel.id)!.pastedIds[0]!
      const pastedColumn = useScene.getState().nodes[pastedColumnId] as ColumnNode
      expect(pastedColumn.parentId).toBe(targetLevel.id)
      expect(pastedColumn.planBinding).toBeUndefined()
      expect(pastedColumn.position).toEqual(col.position)
    } finally {
      restore()
    }
  })

  test('a paste keeps collection membership on both sides in one undo step, or drops collections the scene lacks', () => {
    const collectionId = 'collection_clipboard-lighting' as CollectionId
    const lamp = ItemNode.parse({
      id: 'item_clipboard-lamp',
      parentId: sourceLevelId,
      asset: { id: 'lamp', name: 'Lamp', category: 'lighting', thumbnail: '', src: 'asset://lamp' },
      collectionIds: [collectionId],
    })
    const lighting = { id: collectionId, name: 'Lighting', nodeIds: [lamp.id] }
    useScene.setState((state) => ({
      collections: { [collectionId]: lighting },
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [lamp.id]),
        [lamp.id]: lamp,
      },
    }))
    expect(copySelectedNodesToEditorClipboard([lamp.id])).toBe(true)

    const pastedId = pasteEditorClipboardToLevel(targetLevelId)!.pastedIds[0]!
    expect(useScene.getState().nodes[pastedId]).toMatchObject({ collectionIds: [collectionId] })
    expect(useScene.getState().collections[collectionId]?.nodeIds).toEqual([lamp.id, pastedId])
    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[pastedId]).toBeUndefined()
    expect(useScene.getState().collections[collectionId]).toEqual(lighting)

    useScene.setState({ collections: {} })
    const elsewhereId = pasteEditorClipboardToLevel(targetLevelId)!.pastedIds[0]!
    expect(useScene.getState().nodes[elsewhereId]).toMatchObject({ collectionIds: [] })
    expect(useScene.getState().collections).toEqual({})
  })

  test('round-trips nodes and custom scene materials through the browser clipboard', async () => {
    let systemClipboardText = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => systemClipboardText,
        writeText: async (text: string) => {
          systemClipboardText = text
        },
      },
    })

    const materialId = 'mat_clipboard-blue' as SceneMaterialId
    const material = SceneMaterial.parse({
      id: materialId,
      name: 'Clipboard blue',
      material: { properties: { color: '#2266dd' } },
    })
    const wall = WallNode.parse({
      id: 'wall_clipboard-material',
      parentId: sourceLevelId,
      start: [0, 0],
      end: [3, 0],
      slots: { exterior: `scene:${materialId}` },
    })
    useScene.setState((state) => ({
      materials: { [materialId]: material },
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [wall.id]),
        [wall.id]: wall,
      },
    }))

    expect(copySelectedNodesToEditorClipboard([wall.id])).toBe(true)
    expect(systemClipboardText).toContain('pascal.scene-nodes')

    useScene.setState({
      materials: {},
      nodes: {
        [targetLevelId]: makeLevel(targetLevelId),
      },
      rootNodeIds: [targetLevelId],
    } as never)
    useViewer.getState().setSelection({ levelId: targetLevelId, selectedIds: [] })

    const result = await pasteSystemEditorClipboardToLevel()
    expect(result?.pastedIds).toHaveLength(1)
    expect(result?.createdMaterialIds).toEqual([materialId])
    expect(useScene.getState().materials[materialId]).toEqual(material)

    const pastedWall = Object.values(useScene.getState().nodes).find((node) => isNativeWall(node))
    expect(pastedWall?.type).toBe('wall')
    if (isNativeWall(pastedWall)) {
      expect(pastedWall.slots?.exterior).toBe(`scene:${materialId}`)
    }
  })

  test('waits for an in-flight copy before reading the browser clipboard', async () => {
    let systemClipboardText = 'older clipboard contents'
    let finishWrite!: () => void
    const readText = mock(async () => systemClipboardText)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText,
        writeText: (text: string) =>
          new Promise<void>((resolve) => {
            finishWrite = () => {
              systemClipboardText = text
              resolve()
            }
          }),
      },
    })

    expect(copySelectedNodesToEditorClipboard([runId])).toBe(true)
    const paste = pasteSystemEditorClipboardToLevel(targetLevelId)
    await Promise.resolve()
    expect(readText).not.toHaveBeenCalled()

    finishWrite()
    const result = await paste
    expect(readText).toHaveBeenCalledTimes(1)
    expect(result?.pastedIds).toHaveLength(1)
  })

  test('a paste from another project brings its scripted nodes artifacts, or leaves the node out', async () => {
    let systemClipboardText = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => systemClipboardText,
        writeText: async (text: string) => {
          systemClipboardText = text
        },
      },
    })
    const scripted = (id: string, script: string, artifact: string) =>
      WindowNode.parse({
        id,
        parentId: sourceLevelId,
        position: [0, 1.2, 0],
        source: {
          kind: 'script',
          script: script.repeat(64),
          artifact: artifact.repeat(64),
          manifest: { bounds: { min: [-0.5, 0, -0.1], max: [0.5, 1, 0.1] }, triangles: 12 },
        },
      })
    const readable = scripted('window_clipboard-readable', 'a', 'c')
    const tier = 'e'.repeat(64)
    readable.source!.manifest.lods = {
      version: 1,
      generatorVersion: 1,
      lod0: tierCost,
      lod1: { kind: 'mesh', artifact: tier, slotIds: [], cost: tierCost },
      lod2: { kind: 'reuse', level: 1 },
    }
    const unreadable = scripted('window_clipboard-unreadable', 'b', 'd')
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [sourceLevelId]: makeLevel(sourceLevelId, [readable.id, unreadable.id]),
        [readable.id]: readable,
        [unreadable.id]: unreadable,
      },
    }))
    useViewer.getState().setProjectId('project_clipboard-source')
    expect(copySelectedNodesToEditorClipboard([readable.id, unreadable.id])).toBe(true)

    useViewer.getState().setProjectId('project_clipboard-target')
    // The source project can no longer be read: neither its geometry nor its code comes.
    const copyFrom = mock(async (_projectId: string, _sha256s: string[]) => [
      unreadable.source!.script,
      unreadable.source!.artifact,
    ])
    const previousStore = getArtifactStore()
    configureArtifactStore({ ...previousStore, copyFrom })
    try {
      const result = await pasteSystemEditorClipboardToLevel(targetLevelId)
      expect(copyFrom).toHaveBeenCalledTimes(1)
      expect(copyFrom.mock.calls[0]![0]).toBe('project_clipboard-source')
      expect(new Set(copyFrom.mock.calls[0]![1])).toEqual(
        new Set([
          readable.source!.script,
          readable.source!.artifact,
          tier,
          unreadable.source!.script,
          unreadable.source!.artifact,
        ]),
      )
      expect(result?.refusedIds).toEqual([unreadable.id])
      expect(result?.refusal).toBe('no-access')
      expect(result?.pastedIds).toHaveLength(1)
      const pasted = useScene.getState().nodes[result!.pastedIds[0]!]
      expect(isNativeWindow(pasted) && pasted.source?.artifact).toBe(readable.source!.artifact)
    } finally {
      configureArtifactStore(previousStore)
      useViewer.getState().setProjectId(null)
    }
  })

  const floorScript = {
    kind: 'script',
    script: 'e'.repeat(64),
    artifact: 'f'.repeat(64),
    inputs: 'key',
    manifest: { bounds: { min: [0, 0, 0], max: [3, 0.01, 3] }, triangles: 2 },
  } as const
  const square: [number, number][] = [
    [0, 0],
    [3, 0],
    [3, 3],
    [0, 3],
  ]
  for (const [what, host] of [
    [
      "a room copied to another project brings its floor script's artifacts",
      () =>
        ZoneNode.parse({
          id: 'zone_clipboard-floor-script',
          parentId: sourceLevelId,
          name: 'Hall',
          polygon: square,
          floor: { script: floorScript },
        }),
    ],
    [
      "a room copied to another project brings its ceiling script's artifacts",
      () =>
        ZoneNode.parse({
          id: 'zone_clipboard-ceiling-script',
          parentId: sourceLevelId,
          name: 'Hall',
          polygon: square,
          ceiling: { script: floorScript },
        }),
    ],
    [
      "a slab copied to another project brings its surface script's artifacts",
      () =>
        SlabNode.parse({
          id: 'slab_clipboard-surface-script',
          parentId: sourceLevelId,
          name: 'Terrace',
          polygon: square,
          surfaceScript: floorScript,
        }),
    ],
  ] as const) {
    test(what, async () => {
      let systemClipboardText = ''
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          readText: async () => systemClipboardText,
          writeText: async (text: string) => {
            systemClipboardText = text
          },
        },
      })
      const node = host()
      useScene.setState((state) => ({
        nodes: {
          ...state.nodes,
          [sourceLevelId]: makeLevel(sourceLevelId, [node.id]),
          [node.id]: node,
        },
      }))
      useViewer.getState().setProjectId('project_clipboard-source')
      expect(copySelectedNodesToEditorClipboard([node.id])).toBe(true)
      useViewer.getState().setProjectId('project_clipboard-target')
      const copyFrom = mock(async (_projectId: string, _sha256s: string[]) => [] as string[])
      const previousStore = getArtifactStore()
      configureArtifactStore({ ...previousStore, copyFrom })
      try {
        await pasteSystemEditorClipboardToLevel(targetLevelId)
        expect(new Set(copyFrom.mock.calls[0]![1])).toEqual(
          new Set(['e'.repeat(64), 'f'.repeat(64)]),
        )
      } finally {
        configureArtifactStore(previousStore)
        useViewer.getState().setProjectId(null)
      }
    })
  }

  test('navigation during artifact copy does not paste into the next project', async () => {
    copyScriptedWindow()
    const previousStore = getArtifactStore()
    const started = Promise.withResolvers<void>()
    const copied = Promise.withResolvers<string[]>()
    configureArtifactStore({
      ...previousStore,
      copyFrom: async () => {
        started.resolve()
        return copied.promise
      },
    })
    try {
      const pending = pasteSystemEditorClipboardToLevel(targetLevelId)
      await started.promise
      useViewer.getState().setProjectId('project_clipboard-next')
      copied.resolve([])
      expect(await pending).toBeNull()
      expect((useScene.getState().nodes[targetLevelId] as LevelNode).children).toEqual([])
    } finally {
      configureArtifactStore(previousStore)
      useViewer.getState().setProjectId(null)
    }
  })

  test('a local paste refuses missing artifacts and keeps objects whose artifacts are available', async () => {
    const node = copyScriptedWindow()
    const previousStore = getArtifactStore()
    const present = new Set<string>()
    configureArtifactStore({
      ...previousStore,
      copyFrom: undefined,
      url: (sha) => (present.has(sha) ? `artifact://${sha}` : null),
    })
    try {
      const missing = await pasteSystemEditorClipboardToLevel(targetLevelId)
      expect(missing?.refusedIds).toEqual([node.id])
      expect(missing?.pastedIds).toEqual([])
      present.add(node.source!.script)
      present.add(node.source!.artifact)
      const available = await pasteSystemEditorClipboardToLevel(targetLevelId)
      expect(available?.refusedIds).toEqual([])
      expect(available?.pastedIds).toHaveLength(1)
      useScene.temporal.getState().undo()
      expect(useScene.getState().nodes[available!.pastedIds[0]!]).toBeUndefined()
    } finally {
      configureArtifactStore(previousStore)
      useViewer.getState().setProjectId(null)
    }
  })

  const [script, artifact, lod1, lod2] = ['a', 'b', 'c', 'd'].map((c) => c.repeat(64))
  test.each([
    ['script', script!, 'no-copies'],
    ['base model', artifact!, 'no-access'],
    ['first tier', lod1!, 'no-access'],
    ['far tier', lod2!, 'no-access'],
  ] as const)(
    'a paste or build file whose %s cannot come leaves its object out',
    async (_, lost, refusal) => {
      const node = copyScriptedWindow(undefined, {
        version: 1,
        generatorVersion: 1,
        lod0: tierCost,
        lod1: { kind: 'mesh', artifact: lod1!, slotIds: [], cost: tierCost },
        lod2: { kind: 'mesh', artifact: lod2!, slotIds: [], cost: tierCost },
      })
      const build = {
        projectId: 'project_clipboard-source',
        nodes: { [sourceLevelId]: makeLevel(sourceLevelId, [node.id]), [node.id]: node },
        rootNodeIds: [sourceLevelId],
      }
      const previousStore = getArtifactStore()
      const copyFrom = mock(async (_projectId: string, _hashes: string[]) => [lost as string])
      configureArtifactStore({ ...previousStore, copyFrom })
      try {
        const pasted = await pasteSystemEditorClipboardToLevel(targetLevelId)
        expect(pasted).toMatchObject({ pastedIds: [], refusedIds: [node.id], refusal })
        const imported = await bringBuildArtifacts(build)
        expect(imported).toMatchObject({ refusedIds: [node.id], refusal })
        expect(imported.build.nodes[node.id]).toBeUndefined()
        for (const [, asked] of copyFrom.mock.calls)
          expect(new Set(asked)).toEqual(new Set([script!, artifact!, lod1!, lod2!]))

        configureArtifactStore({ ...previousStore, copyFrom: async () => [] })
        expect((await bringBuildArtifacts(build)).build.nodes[node.id]).toEqual(node)
        expect((await pasteSystemEditorClipboardToLevel(targetLevelId))?.pastedIds).toHaveLength(1)
      } finally {
        configureArtifactStore(previousStore)
        useViewer.getState().setProjectId(null)
      }
    },
  )

  test('hosted paste requires artifact origin but does not copy again within the same project', async () => {
    const node = copyScriptedWindow(null)
    const previousStore = getArtifactStore()
    const copyFrom = mock(async () => [])
    configureArtifactStore({ ...previousStore, copyFrom })
    try {
      const missingOrigin = await pasteSystemEditorClipboardToLevel(targetLevelId)
      expect(missingOrigin?.refusedIds).toEqual([node.id])
      expect(missingOrigin?.pastedIds).toEqual([])
      copyScriptedWindow('project_clipboard-target')
      const sameProject = await pasteSystemEditorClipboardToLevel(targetLevelId)
      expect(sameProject?.pastedIds).toHaveLength(1)
      expect(copyFrom).not.toHaveBeenCalled()
    } finally {
      configureArtifactStore(previousStore)
      useViewer.getState().setProjectId(null)
    }
  })

  test('build files verify artifacts even when their origin is absent or names the current project', async () => {
    const node = copyScriptedWindow()
    const previousStore = getArtifactStore()
    const copyFrom = mock(async (_projectId: string, _hashes: string[]) => [node.source!.script])
    configureArtifactStore({ ...previousStore, copyFrom })
    try {
      for (const projectId of [undefined, 'project_clipboard-target', 'project_unreadable']) {
        const result = await bringBuildArtifacts({
          projectId,
          nodes: {
            [sourceLevelId]: makeLevel(sourceLevelId, [node.id]),
            [node.id]: node,
          },
          rootNodeIds: [sourceLevelId],
        })
        expect(copyFrom.mock.calls.at(-1)?.[0]).toBe(projectId ?? 'project_clipboard-target')
        expect(result.refusedIds).toEqual([node.id])
        expect(result.build.nodes[node.id]).toBeUndefined()
        expect((result.build.nodes[sourceLevelId] as LevelNode).children).toEqual([])
      }
      configureArtifactStore({ ...previousStore, copyFrom: async () => [] })
      const available = await bringBuildArtifacts({
        nodes: { [sourceLevelId]: makeLevel(sourceLevelId, [node.id]), [node.id]: node },
        rootNodeIds: [sourceLevelId],
      })
      expect(available.refusedIds).toEqual([])
      expect(available.build.nodes[node.id]).toEqual(node)
    } finally {
      configureArtifactStore(previousStore)
      useViewer.getState().setProjectId(null)
    }
  })

  test('refusing a scripted node terminates even when another clipboard root has a cyclic parent', async () => {
    const scripted = copyScriptedWindow()
    const cyclic = ColumnNode.parse({
      id: 'column_clipboard-cycle',
      parentId: 'column_clipboard-cycle',
    })
    const text = JSON.stringify({
      kind: 'pascal.scene-nodes',
      version: 1,
      payload: {
        ...getEditorClipboardSnapshot(),
        nodes: [scripted, cyclic],
        rootIds: [scripted.id, cyclic.id],
      },
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: async () => text },
    })
    const previousStore = getArtifactStore()
    configureArtifactStore({ ...previousStore, copyFrom: async () => [scripted.source!.script] })
    try {
      const result = await pasteSystemEditorClipboardToLevel(targetLevelId)
      expect(result?.refusedIds).toEqual([scripted.id])
      expect(result?.pastedIds).toHaveLength(1)
      expect(useScene.getState().nodes[result!.pastedIds[0]!]!.parentId).toBe(targetLevelId)
    } finally {
      configureArtifactStore(previousStore)
      useViewer.getState().setProjectId(null)
    }
  })
})

test.each([false, true])(
  'cross-building paste remaps an internal pair or strips an external target (pair=%s)',
  (pair) => {
    const restore = nodeRegistry._snapshot()
    registerNode({
      kind: 'pipe-segment',
      schemaVersion: 4,
      elementBase: true,
      category: 'utility',
      schema: PipeSegmentNode,
      capabilities: { duplicable: true },
      defaults: () => ({}),
    } as never)
    try {
      const source = BuildingNode.parse({}),
        target = BuildingNode.parse({ position: [20, 0, 0] })
      const aLevel = LevelNode.parse({ parentId: source.id }),
        bLevel = LevelNode.parse({ parentId: target.id })
      const a = PipeSegmentNode.parse({
          parentId: aLevel.id,
          path: [
            [0, 0, 0],
            [1, 0, 0],
          ],
        }),
        b = PipeSegmentNode.parse({
          parentId: aLevel.id,
          path: [
            [1, 0, 0],
            [2, 0, 0],
          ],
        })
      source.children = [aLevel.id]
      target.children = [bLevel.id]
      aLevel.children = [a.id, b.id]
      const nodes: Record<string, AnyNode> = Object.fromEntries(
        [source, target, aLevel, bLevel, a, b].map((n) => [n.id, n]),
      )
      for (const update of setPortLink((id) => nodes[id], a.id, 'end', b.id, 'start', 'linked'))
        Object.assign(nodes[update.id]!, update.data)
      useScene.setState({ nodes, rootNodeIds: [source.id, target.id] } as never)
      expect(copySelectedNodesToEditorClipboard(pair ? [a.id, b.id] : [a.id])).toBe(true)
      const result = pasteEditorClipboardToLevel(bLevel.id)!
      expect(result.pastedIds).toHaveLength(pair ? 2 : 1)
      for (const id of result.pastedIds) {
        const copy = useScene.getState().nodes[id]!
        expect(linksOf(copy)).toHaveLength(pair ? 1 : 0)
        if (pair) expect(result.pastedIds).toContain(linksOf(copy)[0]!.target)
      }
    } finally {
      restore()
    }
  },
)

test('v1 browser clipboard upgrades a whole detached service and roof before paste', async () => {
  seedCabinetRun()
  const pipe = {
    id: 'supply-old',
    type: 'pipe-segment',
    diameter: 2,
    path: [
      [0, 0, 0],
      [2, 0, 0],
    ],
  }
  const roof = {
    id: 'roof_top',
    type: 'roof',
    children: ['rseg_part'],
    support: {
      kind: 'roof',
      roofSegmentId: 'rseg_external',
      curbHeight: 0.24,
      localPosition: [0, 1],
    },
  }
  const part = { id: 'rseg_part', type: 'roof-segment', parentId: roof.id, children: [] }
  const text = JSON.stringify({
    kind: 'pascal.scene-nodes',
    version: 1,
    payload: { copiedAt: 1, rootIds: [pipe.id, roof.id], nodes: [pipe, roof, part] },
  })
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { readText: async () => text },
  })
  const result = await pasteSystemEditorClipboardToLevel(targetLevelId)
  expect(result?.pastedIds).toHaveLength(2)
  const copied = result!.pastedIds.map((id) => useScene.getState().nodes[id])
  expect(copied[0]?.id).toStartWith('pipe-segment_')
  expect(copied[0]).toMatchObject({ diameter: 0.0508, containedIn: targetLevelId })
  expect(copied[1]).toMatchObject({ support: { kind: 'level' } })
  expect(copied[1]).not.toHaveProperty('supportedBy')
})

describe('a group that holds an object of a plugin', () => {
  const boxKind = 'clipboard-plugin:box'
  const BoxNode = z.object({
    object: z.literal('node').default('node'),
    id: z.string(),
    type: z.literal(boxKind),
    parentId: z.string().nullable(),
    visible: z.boolean().default(true),
    metadata: z.record(z.string(), z.unknown()).default({}),
    children: z.array(z.string()).default([]),
    position: z.array(z.number()).length(3),
    size: z.number().positive(),
  })
  const box = BoxNode.parse({
    id: 'clipboard-box_a',
    type: boxKind,
    parentId: sourceLevelId,
    position: [1, 0, 1],
    size: 3,
  })
  const column = ColumnNode.parse({ id: 'column_beside-box', parentId: sourceLevelId })
  let restore: () => void
  let clipboardText = ''

  beforeEach(() => {
    restore = nodeRegistry._snapshot()
    registerNode({
      kind: boxKind,
      schemaVersion: 1,
      schema: BoxNode,
      category: 'structure',
      defaults: () => ({}),
      capabilities: { duplicable: true },
    } as never)
    open([column, box])
    clipboardText = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => clipboardText,
        writeText: async (text: string) => {
          clipboardText = text
        },
      },
    })
  })
  afterEach(() => restore())

  const open = (
    nodes: { id: string; parentId?: string | null; children?: string[]; metadata?: unknown }[],
  ) => {
    const source = makeLevel(
      sourceLevelId,
      nodes.map((node) => node.id as AnyNodeId),
    )
    useScene.setState({
      nodes: Object.fromEntries(
        [source, makeLevel(targetLevelId), ...nodes].map((node) => [node.id, node]),
      ),
      rootNodeIds: [sourceLevelId, targetLevelId],
      materials: {},
    } as never)
    useViewer.getState().setSelection({ levelId: sourceLevelId, selectedIds: [] })
  }
  const group = [box.id, column.id] as AnyNodeId[]
  const run = async (how: string, ids: AnyNodeId[], levelId: AnyNodeId) => {
    if (how === 'duplicate') return duplicateNodesToLevel(ids, levelId)
    expect(copySelectedNodesToEditorClipboard(ids)).toBe(true)
    return how === 'system'
      ? pasteSystemEditorClipboardToLevel(levelId)
      : pasteEditorClipboardToLevel(levelId)
  }
  const ways = [
    ['paste', sourceLevelId],
    ['paste', targetLevelId],
    ['duplicate', sourceLevelId],
    ['system', targetLevelId],
  ] as const
  const boxes = () =>
    Object.values(useScene.getState().nodes).filter((node) => (node.type as string) === boxKind)

  const said = () => useFloorplanMode.getState().notice?.message
  const placed = (ids: string[] = []) =>
    ids.map((id) => useScene.getState().nodes[id as AnyNodeId] as never as typeof box)

  test.each(ways)('%s on %s brings it with the rest of the group', async (how, levelId) => {
    const result = await run(how, group, levelId)
    expect(result?.skippedIds).toEqual([])
    const [copy, beside] = placed(result?.pastedIds)
    expect(copy).toMatchObject({ type: boxKind, parentId: levelId, position: [1, 0, 1], size: 3 })
    expect(beside).toMatchObject({ type: column.type, parentId: levelId })
    expect(boxes()).toHaveLength(2)
    expect(useScene.getState().nodes[box.id as AnyNodeId]).toEqual(box as never)
  })

  test('one with a link nobody declares stays out with all it holds and what holds it', () => {
    const fitting = {
      ...box,
      id: 'clipboard-box_fitting',
      parentId: box.id,
      metadata: { of: box.id },
    }
    const marked = { ...column, metadata: { holeFor: box.id }, mark: column.id }
    const joint = { ...box, id: 'clipboard-box_joint', name: 'Joint', metadata: { of: column.id } }
    const on = { ...column, id: 'column_on-joint', parentId: joint.id }
    open([{ ...box, children: [fitting.id] }, fitting, marked, { ...joint, children: [on.id] }, on])
    const result = duplicateNodesToLevel([...group, joint.id as AnyNodeId], targetLevelId)
    expect(placed(result?.pastedIds)).toMatchObject([
      { metadata: marked.metadata, mark: column.id },
    ])
    expect(Object.keys(useScene.getState().nodes)).toHaveLength(8)
    expect(said()).toBe(
      `Not copied: ${boxKind}, Joint. Its plugin does not say all it is linked to.`,
    )
    expect(duplicateNodesToLevel([joint.id as AnyNodeId])).toBeNull()
  })

  test('what its host holds goes with the host', () => {
    const host = ColumnNode.parse({ id: 'column_host', parentId: sourceLevelId })
    const held = { ...box, id: 'clipboard-box_held', parentId: host.id }
    open([{ ...host, children: [held.id] } as never, held])
    const [copy] = placed(duplicateNodesToLevel([host.id], targetLevelId)?.pastedIds)
    expect(placed(copy!.children)).toMatchObject([{ type: boxKind, parentId: copy!.id }])
  })

  test('one whose plugin is not here is left out of a paste from another project', async () => {
    clipboardText = JSON.stringify({
      kind: 'pascal.scene-nodes',
      version: 1,
      payload: { copiedAt: 1, rootIds: group, nodes: [{ ...box, type: 'absent:box' }, column] },
    })
    const result = await pasteSystemEditorClipboardToLevel(targetLevelId)
    expect(result?.skippedIds).toEqual([box.id as AnyNodeId])
    expect(result?.pastedIds).toHaveLength(1)
    expect(said()).toBe(
      'Not copied: absent:box. Its plugin is missing here, or is another version.',
    )
  })

  test('a cut takes only what a paste brings back', () => {
    const host = ColumnNode.parse({ id: 'column_host', parentId: sourceLevelId })
    const metadata = { of: 'clipboard-box_elsewhere' }
    const shelved = { ...box, id: 'clipboard-box_b', parentId: host.id, metadata }
    const elsewhere = { ...box, id: 'clipboard-box_elsewhere' }
    open([column, box, { ...host, children: [shelved.id] } as never, shelved, elsewhere])
    const cut = (selectedIds: string[]) => {
      useViewer.getState().setSelection({ selectedIds: selectedIds as AnyNodeId[] })
      return cutSelectionToEditorClipboard()
    }
    expect(cut([...group, host.id])).toBe(true)
    const { nodes } = useScene.getState()
    for (const id of group) expect(nodes[id]).toBeUndefined()
    for (const id of [host.id, shelved.id]) expect(nodes[id as AnyNodeId]).toBeDefined()
  })
})
