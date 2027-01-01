import { beforeEach, describe, expect, test } from 'bun:test'
import {
  type AnyNode,
  type AnyNodeDefinition,
  type AnyNodeId,
  BuildingNode,
  beginSceneHistoryPauseSession,
  CabinetModuleNode,
  CabinetNode,
  cloneNodesInto,
  collectSubtree,
  DormerNode,
  ElementNode,
  ElementTypeNode,
  findLevelAncestorId,
  getSceneHistoryPauseDepth,
  initializeWallLayout,
  LevelNode,
  nodeRegistry,
  pauseSceneHistory,
  RoofNode,
  RoofSegmentNode,
  registerNode,
  resumeSceneHistory,
  type SceneCommit,
  StructuralGridNode,
  subscribeSceneCommits,
  useScene,
  WallNode,
  WindowNode,
} from '@pascal-app/core'
import { z } from 'zod'
import useFloorplanMode from '../store/use-floorplan-mode'
import {
  commitFreshPlacementSubtree,
  createFreshPlacementSubtree,
  duplicatesAsFreshSubtree,
  prepareFreshPlacementRootDuplicate,
} from './fresh-planar-placement'
import { duplicateWithoutMove } from './node-action-movement'
import { copySelectedNodesToEditorClipboard, pasteEditorClipboardToLevel } from './scene-clipboard'

type RafFn = (cb: (time: number) => void) => number
;(globalThis as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= ((
  cb: (time: number) => void,
) => {
  cb(0)
  return 0
}) as RafFn
;(globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame ??= () => {}

const LEVEL_ID = 'level_test' as AnyNodeId
const SHELF_ID = 'shelf_draft' as AnyNodeId
const CABINET_RUN_ID = 'cabinet_original-run' as AnyNodeId
const CABINET_LEFT_ID = 'cabinet-module_original-left' as AnyNodeId
const CABINET_RIGHT_ID = 'cabinet-module_original-right' as AnyNodeId
const CABINET_CHILD_RUN_ID = 'cabinet_child-run' as AnyNodeId
const CABINET_CHILD_MODULE_ID = 'cabinet-module_child-module' as AnyNodeId

function registerCabinetClonePrepTestKind() {
  if (nodeRegistry.has('cabinet')) return

  registerNode({
    kind: 'cabinet',
    schemaVersion: 1,
    schema: z.any() as never,
    category: 'furnish',
    defaults: () => ({}),
    capabilities: {
      duplicable: {
        subtree: true,
        prepareSubtreeClone: ({ root, descendants, rootId, nodes }) => {
          const parent = root.parentId ? nodes[root.parentId as AnyNodeId] : null
          if (root.type !== 'cabinet' || parent?.type !== 'cabinet') {
            return { root, descendants }
          }
          const parentPosition = (parent as { position: [number, number, number] }).position
          const parentRotation = (parent as { rotation: number }).rotation
          const childPosition = (root as { position: [number, number, number] }).position
          const childRotation = (root as { rotation: number }).rotation
          const cos = Math.cos(parentRotation)
          const sin = Math.sin(parentRotation)
          const {
            cabinetCornerDerivedRun: _derived,
            nodeSelectionProxyId: _proxy,
            ...metadata
          } = (root.metadata ?? {}) as Record<string, unknown>
          return {
            root: {
              ...root,
              parentId: findLevelAncestorId(rootId, nodes),
              position: [
                parentPosition[0] + childPosition[0] * cos + childPosition[2] * sin,
                parentPosition[1] + childPosition[1],
                parentPosition[2] - childPosition[0] * sin + childPosition[2] * cos,
              ],
              rotation: parentRotation + childRotation,
              metadata,
            } as AnyNode,
            descendants,
            parentId: findLevelAncestorId(rootId, nodes),
          }
        },
      },
    },
    renderer: { kind: 'parametric', module: async () => ({ default: () => null }) },
  } as AnyNodeDefinition)
}

function level(children: AnyNodeId[]): AnyNode {
  return {
    id: LEVEL_ID,
    type: 'level',
    object: 'node',
    parentId: null,
    visible: true,
    metadata: {},
    children,
    level: 0,
  } as AnyNode
}

function shelf(): AnyNode {
  return {
    id: SHELF_ID,
    type: 'shelf',
    object: 'node',
    parentId: LEVEL_ID,
    visible: false,
    metadata: { isNew: true, label: 'draft' },
    children: [],
    position: [0, 0, 0],
    rotation: [0, 0, 0],
    width: 1.2,
    depth: 0.3,
    thickness: 0.04,
    height: 0.9,
    style: 'wall-shelf',
    rows: 1,
    columns: 1,
    withBack: false,
    withSides: true,
    withBottom: false,
    bracketStyle: 'minimal',
  } as AnyNode
}

function seedCabinetRun() {
  const run = CabinetNode.parse({
    id: CABINET_RUN_ID,
    parentId: LEVEL_ID,
    position: [0, 0, 0],
    rotation: 0,
    children: [CABINET_LEFT_ID, CABINET_RIGHT_ID],
    showPlinth: true,
    withCountertop: true,
  })
  const left = CabinetModuleNode.parse({
    id: CABINET_LEFT_ID,
    parentId: CABINET_RUN_ID,
    position: [-0.45, 0.1, 0],
    width: 0.9,
  })
  const right = CabinetModuleNode.parse({
    id: CABINET_RIGHT_ID,
    parentId: CABINET_RUN_ID,
    position: [0.45, 0.1, 0],
    width: 0.9,
  })

  useScene.setState({
    nodes: {
      [LEVEL_ID]: level([CABINET_RUN_ID]),
      [CABINET_RUN_ID]: run as AnyNode,
      [CABINET_LEFT_ID]: left as AnyNode,
      [CABINET_RIGHT_ID]: right as AnyNode,
    },
    rootNodeIds: [LEVEL_ID],
    collections: {},
    dirtyNodes: new Set(),
  } as never)
}

describe('commitFreshPlacementSubtree', () => {
  beforeEach(() => {
    useScene.setState({
      nodes: {
        [LEVEL_ID]: level([SHELF_ID]),
        [SHELF_ID]: shelf(),
      },
      rootNodeIds: [LEVEL_ID],
      collections: {},
      dirtyNodes: new Set(),
    } as never)
    useScene.temporal.getState().clear()
    useScene.temporal.getState().resume()
  })

  test('commits a fresh draft as one undoable clean subtree', () => {
    const commits: SceneCommit[] = []
    const unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))
    useScene.temporal.getState().pause()

    const committedId = commitFreshPlacementSubtree(SHELF_ID, {
      position: [2, 0, 3],
      visible: true,
    } as Partial<AnyNode>)
    unsubscribe()

    // A legacy caller's raw pause is kept after the one recorded step.
    expect(useScene.temporal.getState().isTracking).toBe(false)
    expect(committedId).toBeTruthy()
    expect(committedId).not.toBe(SHELF_ID)
    const finalId = committedId as AnyNodeId
    expect(useScene.getState().nodes[SHELF_ID]).toBeUndefined()

    const committed = useScene.getState().nodes[finalId] as
      | (AnyNode & { position: [number, number, number]; metadata?: Record<string, unknown> })
      | undefined
    expect(committed?.position).toEqual([2, 0, 3])
    expect(committed?.visible).toBe(true)
    expect(committed?.metadata?.isNew).toBeUndefined()
    expect(committed?.metadata?.label).toBe('draft')
    expect((useScene.getState().nodes[LEVEL_ID] as { children: AnyNodeId[] }).children).toEqual([
      finalId,
    ])
    expect(commits).toHaveLength(1)
    expect(commits[0]?.origin).toBe('local')
    expect(commits[0]?.before.nodes[SHELF_ID]).toBeUndefined()
    expect(commits[0]?.before.nodes[finalId]).toBeUndefined()
    expect(commits[0]?.current.nodes[SHELF_ID]).toBeUndefined()
    expect(commits[0]?.current.nodes[finalId]).toEqual(committed)

    useScene.temporal.getState().resume()
    useScene.temporal.getState().undo()

    expect(useScene.getState().nodes[finalId]).toBeUndefined()
    expect(useScene.getState().nodes[SHELF_ID]).toBeUndefined()
    expect((useScene.getState().nodes[LEVEL_ID] as { children: AnyNodeId[] }).children).toEqual([])
  })

  // A roof lives on the level above the walls that carry it: one dropped onto them (a duplicate
  // in hand) goes there in the placement's one step.
  function roofInHand(above?: LevelNode) {
    const corners: [number, number][] = [
      [0, 0],
      [8, 0],
      [8, 6],
      [0, 6],
    ]
    const wallsOn = (parentId: AnyNodeId) =>
      corners.map((start, i) =>
        WallNode.parse({ parentId, start, end: corners[(i + 1) % 4], height: 2.5 }),
      )
    const walls = wallsOn(LEVEL_ID)
    const upper = above ? wallsOn(above.id) : []
    const segment = RoofSegmentNode.parse({ width: 8, depth: 6, wallHeight: 0 })
    const draft = RoofNode.parse({
      parentId: LEVEL_ID,
      visible: false,
      metadata: { isNew: true },
      children: [segment.id],
    })
    const building = BuildingNode.parse({ children: above ? [LEVEL_ID, above.id] : [LEVEL_ID] })
    useScene.setState({
      nodes: {
        [building.id]: building,
        [LEVEL_ID]: {
          ...level([...walls.map((wall) => wall.id), draft.id]),
          parentId: building.id,
          height: 2.5,
        },
        ...(above && {
          [above.id]: { ...above, parentId: building.id, children: upper.map((wall) => wall.id) },
        }),
        ...Object.fromEntries([...walls, ...upper].map((wall) => [wall.id, wall])),
        [draft.id]: draft,
        [segment.id]: RoofSegmentNode.parse({
          ...segment,
          parentId: draft.id,
          containedIn: draft.containedIn,
        }),
      },
      rootNodeIds: [building.id],
      collections: {},
      dirtyNodes: new Set(),
    } as never)
    useScene.temporal.getState().clear()
    const drop = () =>
      commitFreshPlacementSubtree(draft.id, {
        position: [4, 2.5, 3],
        visible: true,
      } as Partial<AnyNode>)
    return { building, drop }
  }

  test('a roof dropped onto the walls that carry it lands on a new Roof level, in the one step', () => {
    const { building, drop } = roofInHand()
    const committedId = drop()!
    const nodes = useScene.getState().nodes
    const roofLevel = nodes[nodes[committedId]!.parentId as AnyNodeId] as LevelNode
    expect(roofLevel).toMatchObject({ type: 'level', metadata: { role: 'roof' } })
    expect(roofLevel.children as string[]).toEqual([committedId])
    expect((nodes[LEVEL_ID] as LevelNode).children as string[]).not.toContain(committedId)
    expect(useScene.getState().rootNodeIds).toEqual([building.id])

    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[committedId]).toBeUndefined()
    expect(useScene.getState().nodes[roofLevel.id]).toBeUndefined()
  })

  test('a roof dropped into a built storey stays in hand, and the person is told why', () => {
    const { drop } = roofInHand(LevelNode.parse({ level: 1 }))
    const before = useScene.getState().nodes
    expect(drop()).toBeNull()
    expect(useScene.getState().nodes).toBe(before)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useFloorplanMode.getState().notice?.message).toBe(
      'A storey above is in the way of this roof, so nothing was changed.',
    )
  })

  test('a window joined at a corner while in hand stays joined: its partner names the committed window', () => {
    const wall = WallNode.parse({ id: 'wall_a', parentId: LEVEL_ID, start: [4, 0], end: [0, 0] })
    const other = WallNode.parse({ id: 'wall_b', parentId: LEVEL_ID, start: [0, 0], end: [0, 3] })
    const draft = WindowNode.parse({
      id: 'window_draft',
      parentId: wall.id,
      wallId: wall.id,
      position: [3.5, 1.5, 0],
      width: 1,
      visible: false,
      metadata: { isNew: true },
      corner: { end: 'end', partnerId: 'window_partner', post: 'none' },
    })
    const partner = WindowNode.parse({
      id: 'window_partner',
      parentId: other.id,
      wallId: other.id,
      position: [0.5, 1.5, 0],
      width: 1,
      corner: { end: 'start', partnerId: draft.id, post: 'none' },
    })
    initializeWallLayout([wall, other, draft, partner])
    useScene.setState({
      nodes: {
        [LEVEL_ID]: level([wall.id as AnyNodeId, other.id as AnyNodeId]),
        [wall.id]: { ...wall, children: [draft.id] } as AnyNode,
        [other.id]: { ...other, children: [partner.id] } as AnyNode,
        [draft.id]: draft as AnyNode,
        [partner.id]: partner as AnyNode,
      },
      rootNodeIds: [LEVEL_ID],
      collections: {},
      dirtyNodes: new Set(),
    } as never)

    const committedId = commitFreshPlacementSubtree(draft.id as AnyNodeId, { visible: true })

    const nodes = useScene.getState().nodes as Record<string, AnyNode>
    expect(committedId).toBeTruthy()
    expect((nodes[committedId!] as WindowNode).corner?.partnerId).toBe(partner.id)
    expect((nodes[partner.id] as WindowNode).corner?.partnerId).toBe(committedId!)
  })

  test("never records inside another owner's pause", () => {
    pauseSceneHistory(useScene)
    try {
      const committedId = commitFreshPlacementSubtree(SHELF_ID, {
        position: [2, 0, 3],
        visible: true,
      } as Partial<AnyNode>)
      expect(committedId).toBeTruthy()
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      expect(useScene.temporal.getState().isTracking).toBe(false)
      expect(getSceneHistoryPauseDepth()).toBe(1)
    } finally {
      resumeSceneHistory(useScene)
    }
  })

  test("lifts the moving node's gesture session for its one step and keeps it after", () => {
    const overlay = beginSceneHistoryPauseSession(useScene, { gesture: SHELF_ID })
    const committedId = commitFreshPlacementSubtree(SHELF_ID, {
      position: [2, 0, 3],
      visible: true,
    } as Partial<AnyNode>)
    expect(committedId).toBeTruthy()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    expect(useScene.temporal.getState().isTracking).toBe(false)
    overlay.end()
    expect(getSceneHistoryPauseDepth()).toBe(0)
    expect(useScene.temporal.getState().isTracking).toBe(true)
  })

  test('uses the subtree contract for childless variants and never aliases root-only children', () => {
    registerCabinetClonePrepTestKind()
    const childlessCabinet = {
      ...shelf(),
      type: 'cabinet',
      children: [],
      metadata: { isTransient: true, label: 'source' },
    } as AnyNode
    expect(duplicatesAsFreshSubtree(childlessCabinet)).toBe(true)

    const source = {
      ...shelf(),
      children: ['item_original' as AnyNodeId],
      metadata: { isTransient: true, label: 'source' },
    } as AnyNode
    const duplicate = prepareFreshPlacementRootDuplicate(source) as AnyNode & {
      children: AnyNodeId[]
      id?: AnyNodeId
      metadata?: Record<string, unknown>
    }

    expect(duplicate.id).toBeUndefined()
    expect(duplicate.children).toEqual([])
    expect(duplicate.metadata).toEqual({ isNew: true, label: 'source' })
    expect((source as AnyNode & { children: AnyNodeId[] }).children).toEqual(['item_original'])
  })

  // A copy of one side of a corner window kept naming the original's partner, which never named it
  // back: a link that made the copy refuse to join another window.
  test('a copy of one side of a corner window is a plain window', () => {
    const side = WindowNode.parse({
      corner: { end: 'end', partnerId: 'window_partner', post: 'none' },
    })
    expect((prepareFreshPlacementRootDuplicate(side) as WindowNode).corner).toBeUndefined()
    expect(side.corner?.partnerId).toBe('window_partner')
  })

  test('dormer draft and final subtree remap hosted children before publication, preserving history and external references', () => {
    const roof = RoofNode.parse({
      id: 'roof_dormer',
      parentId: LEVEL_ID,
      children: ['rseg_dormer'],
    })
    const segment = RoofSegmentNode.parse({
      id: 'rseg_dormer',
      parentId: roof.id,
      children: ['dormer_source'],
    })
    const dormer = DormerNode.parse({
      id: 'dormer_source',
      parentId: segment.id,
      roofSegmentId: segment.id,
      position: [0, 4.123, 2],
      rotation: 0.37,
      children: ['window_source'],
      metadata: { focusWindowId: 'window_source', externalRoofId: roof.id },
      provenance: {
        refs: [{ ns: 'fixture', id: 'dormer_source' }],
        lineage: { op: 'duplicate', fromIds: ['dormer_source'] },
      },
    })
    const window = WindowNode.parse({
      id: 'window_source',
      parentId: dormer.id,
      containedIn: LEVEL_ID,
      dormerId: dormer.id,
      dormerFace: 'left',
      position: [0.13, -0.2, 0.01],
      width: 0.54,
      height: 0.45,
      metadata: { owner: dormer.id, externalRoofId: roof.id },
      provenance: { refs: [{ ns: 'fixture', id: dormer.id }] },
    })
    useScene.setState({
      nodes: {
        [LEVEL_ID]: level([roof.id]),
        [roof.id]: roof,
        [segment.id]: segment,
        [dormer.id]: dormer,
        [window.id]: window,
      },
      rootNodeIds: [LEVEL_ID],
      collections: {},
      dirtyNodes: new Set(),
    })
    useScene.temporal.getState().clear()
    const before = structuredClone(useScene.getState().nodes)
    const pair = (nodes: Record<string, AnyNode>, rootId: AnyNodeId) => {
      const root = nodes[rootId]
      if (root?.type !== 'dormer') throw new Error('Expected copied dormer')
      expect(root.children).toHaveLength(1)
      const child = nodes[root.children[0]!]
      if (child?.type !== 'window') throw new Error('Expected copied hosted window')
      expect(child.id).not.toBe(window.id)
      expect(child).toMatchObject({
        parentId: root.id,
        dormerId: root.id,
        dormerFace: 'left',
        position: [0.13, -0.2, 0.01],
        width: 0.54,
        height: 0.45,
        metadata: { owner: root.id, externalRoofId: roof.id },
      })
      expect(root).toMatchObject({
        parentId: segment.id,
        roofSegmentId: segment.id,
        rotation: 0.37,
        metadata: { focusWindowId: child.id, externalRoofId: roof.id },
      })
      // Provenance IDs are historical identity, not live graph links.
      expect(root.provenance).toEqual(dormer.provenance)
      expect(child.provenance).toEqual(window.provenance)
      expect(nodes[dormer.id]).toEqual(dormer)
      expect(nodes[window.id]).toEqual(window)
      return { root, child }
    }
    useScene.temporal.getState().pause()
    try {
      const draftId = createFreshPlacementSubtree(dormer.id)
      if (!draftId) throw new Error('Expected real subtree draft')
      const draft = pair(useScene.getState().nodes, draftId)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      const observed: Record<string, AnyNode>[] = []
      const unsubscribe = subscribeSceneCommits((commit) => {
        // Capture at publication: a later repair cannot make this observation green.
        observed.push(structuredClone(commit.current.nodes))
      })
      let finalId: AnyNodeId | null
      try {
        finalId = commitFreshPlacementSubtree(draftId, { position: [3, 4.123, 2] })
      } finally {
        unsubscribe()
      }
      if (!finalId) throw new Error('Expected committed copied subtree')
      expect(observed).toHaveLength(1)
      const final = pair(observed[0]!, finalId)
      expect(final.child.id).not.toBe(draft.child.id)
      expect(final.root.position).toEqual([3, 4.123, 2])
      expect(observed[0]![draftId]).toBeUndefined()
      expect(observed[0]![draft.child.id]).toBeUndefined()
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      const after = structuredClone(useScene.getState().nodes)
      useScene.temporal.getState().resume()
      useScene.temporal.getState().undo()
      expect(useScene.getState().nodes).toEqual(before)
      useScene.temporal.getState().redo()
      expect(useScene.getState().nodes).toEqual(after)
    } finally {
      useScene.temporal.getState().resume()
    }
  })

  test('commits a duplicated cabinet draft without deleting the original modules', () => {
    seedCabinetRun()
    useScene.temporal.getState().clear()
    useScene.temporal.getState().pause()

    const draftId = createFreshPlacementSubtree(CABINET_RUN_ID)
    expect(draftId).toBeTruthy()
    expect(draftId).not.toBe(CABINET_RUN_ID)

    const draft = useScene.getState().nodes[draftId as AnyNodeId] as
      | (AnyNode & { children: AnyNodeId[]; metadata?: Record<string, unknown> })
      | undefined
    expect(draft?.metadata?.isNew).toBe(true)
    expect(draft?.children).toHaveLength(2)
    expect(draft?.children).not.toContain(CABINET_LEFT_ID)
    expect(draft?.children).not.toContain(CABINET_RIGHT_ID)

    const finalId = commitFreshPlacementSubtree(
      draftId as AnyNodeId,
      {
        position: [2, 0, 3],
        visible: true,
      } as Partial<AnyNode>,
    )
    expect(finalId).toBeTruthy()

    const nodes = useScene.getState().nodes
    expect(nodes[CABINET_RUN_ID]).toBeDefined()
    expect(nodes[CABINET_LEFT_ID]).toBeDefined()
    expect(nodes[CABINET_RIGHT_ID]).toBeDefined()

    const finalRun = nodes[finalId as AnyNodeId] as
      | (AnyNode & { children: AnyNodeId[]; metadata?: Record<string, unknown> })
      | undefined
    expect(finalRun?.children).toHaveLength(2)
    expect(finalRun?.metadata?.isNew).toBeUndefined()
    for (const childId of finalRun?.children ?? []) {
      const child = nodes[childId]
      expect(child?.type).toBe('cabinet-module')
      expect(child?.parentId).toBe(finalId)
    }
  })

  test('takes with it what the same step has changed in the draft', () => {
    seedCabinetRun()
    const draftId = createFreshPlacementSubtree(CABINET_RUN_ID) as AnyNodeId
    const [part] = (useScene.getState().nodes[draftId] as CabinetNode).children
    const placed = useScene.document.transact({ origin: 'local', history: 'record' }, (tx) => {
      tx.updateNode(part as AnyNodeId, { name: 'Fitted' })
      return commitFreshPlacementSubtree(draftId, { visible: true }, undefined, tx)
    }).result
    const { nodes } = useScene.getState()
    const [child] = (nodes[placed!] as CabinetNode).children
    expect(nodes[child as AnyNodeId]?.name).toBe('Fitted')
  })

  test('flattens duplicated nested cabinet runs into level coordinates before dragging', () => {
    registerCabinetClonePrepTestKind()
    const parentRun = {
      id: CABINET_RUN_ID,
      type: 'cabinet',
      object: 'node',
      visible: true,
      metadata: {},
      parentId: LEVEL_ID,
      position: [4, 0, 5],
      rotation: Math.PI / 2,
      children: [CABINET_LEFT_ID, CABINET_CHILD_RUN_ID],
      width: 0.6,
      depth: 0.58,
      carcassHeight: 0.72,
      plinthHeight: 0.1,
      toeKickDepth: 0.075,
      boardThickness: 0.018,
      countertopThickness: 0.02,
      countertopOverhang: 0.02,
      countertopBackOverhang: 0,
      withFinishedBack: false,
      withWaterfall: false,
      frontThickness: 0.018,
      frontGap: 0.003,
      frontStyle: 'slab',
      handleStyle: 'bar',
      handlePosition: 'auto',
      frontOverlay: 'full',
      withBottomPanel: true,
      showPlinth: true,
      withCountertop: true,
      operationState: 0,
      runTier: 'base',
    } as AnyNode
    const parentModule = CabinetModuleNode.parse({
      id: CABINET_LEFT_ID,
      parentId: CABINET_RUN_ID,
      position: [0.5, 0.1, 0],
      width: 1,
    })
    const childRun = CabinetNode.parse({
      id: CABINET_CHILD_RUN_ID,
      parentId: CABINET_RUN_ID,
      position: [1, 0, 0.25],
      rotation: Math.PI / 2,
      children: [CABINET_CHILD_MODULE_ID],
      metadata: {
        cabinetCornerDerivedRun: { role: 'base-leg', side: 'right', sourceRunId: CABINET_RUN_ID },
        nodeSelectionProxyId: CABINET_RUN_ID,
      },
    })
    const childModule = CabinetModuleNode.parse({
      id: CABINET_CHILD_MODULE_ID,
      parentId: CABINET_CHILD_RUN_ID,
      position: [0, 0.1, 0],
      width: 0.9,
    })
    useScene.setState({
      nodes: {
        [LEVEL_ID]: level([CABINET_RUN_ID]),
        [CABINET_RUN_ID]: parentRun as AnyNode,
        [CABINET_LEFT_ID]: parentModule as AnyNode,
        [CABINET_CHILD_RUN_ID]: childRun as AnyNode,
        [CABINET_CHILD_MODULE_ID]: childModule as AnyNode,
      },
      rootNodeIds: [LEVEL_ID],
      collections: {},
      dirtyNodes: new Set(),
    } as never)

    const draftId = createFreshPlacementSubtree(CABINET_CHILD_RUN_ID)
    const draft = useScene.getState().nodes[draftId as AnyNodeId] as
      | (AnyNode & {
          children: AnyNodeId[]
          metadata?: Record<string, unknown>
          position: [number, number, number]
          rotation: number
        })
      | undefined

    expect(draft).toBeDefined()
    expect(draft?.parentId).toBe(LEVEL_ID)
    expect(draft?.position[0]).toBeCloseTo(4.25)
    expect(draft?.position[2]).toBeCloseTo(4)
    expect(draft?.rotation).toBeCloseTo(Math.PI)
    expect(draft?.metadata?.isNew).toBe(true)
    expect(draft?.metadata?.cabinetCornerDerivedRun).toBeUndefined()
    expect(draft?.metadata?.nodeSelectionProxyId).toBeUndefined()
    expect(draft?.children).toHaveLength(1)
    expect(draft?.children).not.toContain(CABINET_CHILD_MODULE_ID)
  })
})

for (const caller of ['movement', 'fresh', 'commit', 'clipboard'] as const)
  for (const internal of [false, true]) {
    test(`${caller} copy remaps internal targets and freezes external ones (internal=${internal})`, () => {
      if (!nodeRegistry.has('element'))
        registerNode({
          kind: 'element',
          schema: ElementNode,
          schemaVersion: 4,
          category: 'structure',
          defaults: () => ({}),
          capabilities: { duplicable: true },
        } as never)
      const building = BuildingNode.parse({ id: 'building_copy_a' })
      const other = BuildingNode.parse({ id: 'building_copy_b' })
      const level = LevelNode.parse({ id: 'level_copy_a', parentId: building.id })
      const target = LevelNode.parse({ id: 'level_copy_b', parentId: other.id })
      const axis = StructuralGridNode.parse({
        id: 'structural-grid_copy',
        parentId: level.id,
        start: [0, 0],
        end: [10, 0],
      })
      const node = ElementNode.parse({
        id: 'element_copy',
        bimClass: 'building-element-proxy',
        containedIn: level.id,
        parentId: level.id,
        shapeSource: { kind: 'none' },
        position: [2, 1, 3],
        planBinding: { primary: { target: axis.id, offset: 3 }, along: 2 },
      })
      building.children = [level.id]
      other.children = [target.id]
      Object.assign(level, { children: [axis.id, node.id] })
      // A datum and its follower are siblings in the copied assembly. Parenting
      // the datum under its own follower would now correctly form a pose cycle.
      const assembly = ElementNode.parse({
        id: 'element_copy_assembly',
        bimClass: 'building-element-proxy',
        containedIn: level.id,
        parentId: level.id,
        shapeSource: { kind: 'none' },
      })
      if (internal) {
        assembly.children = [axis.id, node.id]
        axis.parentId = assembly.id
        node.parentId = assembly.id
        node.partOf = { assemblyId: assembly.id, partId: 'component' }
        Object.assign(level, { children: [assembly.id] })
      }
      const sourceId = internal ? assembly.id : node.id
      const followerOf = (id: string) =>
        internal
          ? useScene.document
              .byParent(id)
              .find((child) => 'planBinding' in child && child.planBinding)!.id
          : id
      useScene
        .getState()
        .setScene(
          Object.fromEntries(
            [building, other, level, target, axis, node, ...(internal ? [assembly] : [])].map(
              (n) => [n.id, n],
            ),
          ),
          [building.id, other.id],
        )
      const copy = (outside: boolean) => {
        const parentId = outside ? target.id : level.id
        if (caller === 'movement') return duplicateWithoutMove(useScene.getState().nodes[sourceId]!)
        if (caller === 'fresh') return createFreshPlacementSubtree(sourceId, { parentId })
        if (caller === 'commit') {
          const draft = createFreshPlacementSubtree(sourceId)!
          return commitFreshPlacementSubtree(draft, { parentId })
        }
        expect(copySelectedNodesToEditorClipboard([sourceId])).toBe(true)
        return pasteEditorClipboardToLevel(parentId)?.pastedIds[0]
      }
      const same = followerOf(copy(false)!)
      expect(same).toBeTruthy()
      const binding = (useScene.getState().nodes[same] as ElementNode).planBinding!
      expect(binding).toBeDefined()
      if (internal) expect(binding.primary.target).not.toBe(axis.id)
      else expect(binding.primary.target).toBe(axis.id)
      expect((useScene.getState().nodes[same] as ElementNode).position).toEqual([2, 1, 3])
      if (caller !== 'movement') {
        const outside = followerOf(copy(true)!)
        expect(outside).toBeTruthy()
        const binding = (useScene.getState().nodes[outside] as ElementNode).planBinding
        if (internal) {
          expect(binding).toBeDefined()
          expect(binding!.primary.target).not.toBe(axis.id)
        } else expect(binding).toBeUndefined()
        expect((useScene.getState().nodes[outside] as ElementNode).position).toEqual([2, 1, 3])
      }
      useScene.getState().updateNode(binding.primary.target, { start: [0, 4], end: [10, 4] })
      expect((useScene.getState().nodes[same] as ElementNode).position).toEqual([2, 1, 7])
      useScene.getState().deleteNode(binding.primary.target)
      expect((useScene.getState().nodes[same] as ElementNode).planBinding).toBeUndefined()
      expect((useScene.getState().nodes[same] as ElementNode).position).toEqual([2, 1, 7])
    })
  }

for (const caller of ['duplicate', 'fresh', 'commit'] as const)
  for (const twoAxes of [false, true])
    test(`${caller} placement displaces a bound subtree (twoAxes=${twoAxes})`, () => {
      const building = BuildingNode.parse({ id: 'building_placement' })
      const level = LevelNode.parse({ id: 'level_placement', parentId: building.id })
      const x = StructuralGridNode.parse({
        id: 'structural-grid_x',
        parentId: level.id,
        start: [0, 0],
        end: [10, 0],
      })
      const z = StructuralGridNode.parse({
        id: 'structural-grid_z',
        parentId: level.id,
        start: [0, 0],
        end: [0, 10],
      })
      const node = ElementNode.parse({
        id: 'element_placement',
        bimClass: 'building-element-proxy',
        parentId: level.id,
        containedIn: level.id,
        shapeSource: { kind: 'none' },
        base: { target: level.id, offset: 1 },
        planBinding: {
          primary: { target: x.id, offset: 3 },
          ...(twoAxes ? { secondary: { target: z.id, offset: -2 } } : { along: 2 }),
        },
      })
      const child = ElementNode.parse({
        ...node,
        id: 'element_placement_child',
        parentId: node.id,
        partOf: { assemblyId: node.id, partId: 'child' },
        base: { target: level.id, offset: 2 },
        planBinding: { primary: { target: x.id, offset: 5 }, along: 4 },
      })
      const grandchild = ElementNode.parse({
        ...child,
        id: 'element_placement_grandchild',
        parentId: child.id,
        partOf: { assemblyId: child.id, partId: 'grandchild' },
        base: { target: level.id, offset: 3 },
        planBinding: { primary: { target: x.id, offset: 7 }, along: 5 },
      })
      const relative = ElementNode.parse({
        ...child,
        id: 'element_placement_relative',
        position: [0.5, 0.25, 1],
        base: undefined,
        planBinding: undefined,
      })
      node.children = [child.id, relative.id]
      child.children = [grandchild.id]
      useScene
        .getState()
        .setScene(
          Object.fromEntries(
            [building, level, x, z, node, child, grandchild, relative].map((entry) => [
              entry.id,
              entry,
            ]),
          ),
          [building.id],
        )
      const sources = structuredClone(collectSubtree(useScene.getState().nodes, node.id))
      const position: [number, number, number] = [6, 2.5, 1]
      const duplicate = () => {
        const subtree = collectSubtree(useScene.getState().nodes, node.id)!
        const cloned = cloneNodesInto(
          [subtree.root, ...subtree.descendants],
          { rootId: node.id, parentId: level.id, position },
          (id) => useScene.getState().nodes[id],
        )
        useScene.getState().createNodes(cloned.nodes.map((node) => ({ node })))
        return cloned.rootId
      }
      const id =
        caller === 'duplicate'
          ? duplicate()
          : caller === 'fresh'
            ? createFreshPlacementSubtree(node.id, { position })
            : commitFreshPlacementSubtree(createFreshPlacementSubtree(node.id)!, { position })
      expect(id).toBeTruthy()
      const copy = useScene.getState().nodes[id!] as ElementNode
      expect(copy.position).toEqual(position)
      expect(copy.base?.offset).toBe(2.5)
      expect(copy.planBinding?.primary).toMatchObject({ target: x.id, offset: 1 })
      if (twoAxes) expect(copy.planBinding?.secondary).toMatchObject({ target: z.id, offset: -6 })
      else expect(copy.planBinding?.along).toBe(6)
      const copiedChild = useScene.getState().nodes[copy.children[0]!] as ElementNode
      const copiedGrandchild = useScene.getState().nodes[copiedChild.children[0]!] as ElementNode
      const copiedRelative = useScene.getState().nodes[copy.children[1]!] as ElementNode
      expect(copiedChild.position).toEqual([8, 3.5, 3])
      expect(copiedChild.base).toMatchObject({ target: level.id, offset: 3.5 })
      expect(copiedChild.planBinding).toMatchObject({
        primary: { target: x.id, offset: 3 },
        along: 8,
      })
      expect(copiedGrandchild.position).toEqual([9, 4.5, 5])
      expect(copiedGrandchild.base).toMatchObject({ target: level.id, offset: 4.5 })
      expect(copiedGrandchild.planBinding).toMatchObject({
        primary: { target: x.id, offset: 5 },
        along: 9,
      })
      expect(copiedRelative.position).toEqual(relative.position)
      expect(collectSubtree(useScene.getState().nodes, node.id)).toEqual(sources)
      useScene.getState().updateNode(x.id, { start: [0, 4], end: [10, 4] })
      expect((useScene.getState().nodes[id!] as ElementNode).position).toEqual([6, 2.5, 5])
      expect((useScene.getState().nodes[copiedChild.id] as ElementNode).position).toEqual([
        8, 3.5, 7,
      ])
      expect((useScene.getState().nodes[copiedGrandchild.id] as ElementNode).position).toEqual([
        9, 4.5, 9,
      ])
      expect((useScene.getState().nodes[copiedRelative.id] as ElementNode).position).toEqual(
        relative.position,
      )
    })

for (const caller of ['copy', 'paste', 'duplicate'] as const)
  test(`${caller} onto another level rebinds the base and keeps same-building targets`, () => {
    if (!nodeRegistry.has('element'))
      registerNode({
        kind: 'element',
        schema: ElementNode,
        schemaVersion: 4,
        category: 'structure',
        defaults: () => ({}),
        capabilities: { duplicable: true },
      } as never)
    const building = BuildingNode.parse({ id: 'building_copy_levels' })
    const source = LevelNode.parse({
      id: 'level_copy_source',
      parentId: building.id,
      level: 0,
      height: 3,
    })
    const destination = LevelNode.parse({
      id: 'level_copy_destination',
      parentId: building.id,
      level: 1,
      height: 4,
    })
    const axis = StructuralGridNode.parse({
      id: 'structural-grid_copy_levels',
      parentId: source.id,
      start: [0, 0],
      end: [10, 0],
    })
    const type = ElementTypeNode.parse({
      id: 'element-type_copy_levels',
      bimClass: 'building-element-proxy',
      shapeSource: { kind: 'none' },
      paramSchema: [{ id: 'height', kind: 'number', default: 2, axis: 'y' }],
    })
    const node = ElementNode.parse({
      id: 'element_copy_levels',
      bimClass: 'building-element-proxy',
      typeId: type.id,
      params: { height: 2 },
      containedIn: source.id,
      parentId: source.id,
      shapeSource: { kind: 'none' },
      position: [2, 1, 3],
      base: { target: source.id, offset: 1 },
      top: { target: destination.id, feature: 'top', offset: 0 },
      planBinding: { primary: { target: axis.id, offset: 3 }, along: 2 },
    })
    building.children = [source.id, destination.id]
    Object.assign(source, { children: [axis.id, node.id] })
    useScene
      .getState()
      .setScene(
        Object.fromEntries([building, source, destination, axis, type, node].map((n) => [n.id, n])),
        [building.id, type.id],
      )
    let id: AnyNodeId | undefined
    if (caller === 'copy')
      id = createFreshPlacementSubtree(node.id, { parentId: destination.id }) ?? undefined
    else if (caller === 'paste') {
      expect(copySelectedNodesToEditorClipboard([node.id])).toBe(true)
      id = pasteEditorClipboardToLevel(destination.id)?.pastedIds[0]
    } else {
      const draft = createFreshPlacementSubtree(node.id)!
      id = commitFreshPlacementSubtree(draft, { parentId: destination.id }) ?? undefined
    }
    expect(id).toBeDefined()
    const copied = useScene.getState().nodes[id!] as ElementNode
    expect(copied.containedIn).toBe(destination.id)
    expect(copied.base).toEqual({ target: destination.id, offset: 1, value: 1 })
    expect(copied.top?.target).toBe(destination.id)
    expect(copied.planBinding?.primary.target).toBe(axis.id)
    expect(copied.position).toEqual([2, 1, 3])
  })

test('a root copy renews a roof part key and disconnects service peers', () => {
  const segment = prepareFreshPlacementRootDuplicate({
    id: 'rseg_old',
    type: 'roof-segment',
    shapeSource: { kind: 'native', recipeId: 'roof-segment' },
    partOf: { assemblyId: 'roof_main', partId: 'rseg_old' },
    parentId: 'roof_main',
    containedIn: 'level_main',
    children: ['gutter_one'],
  } as unknown as AnyNode)
  expect(segment.id).not.toBe('rseg_old')
  expect(segment).toMatchObject({
    partOf: { assemblyId: 'roof_main', partId: segment.id },
    children: [],
  })
  for (const type of ['gutter', 'downspout', 'pipe-fitting', 'duct-terminal']) {
    const original = {
      id: `${type}_one`,
      type,
      shapeSource: { kind: 'native', recipeId: type },
      links: [{ target: 'other', mode: 'linked' }],
    }
    expect(prepareFreshPlacementRootDuplicate(original as unknown as AnyNode)).toMatchObject({
      links: [],
    })
    expect(original.links).toHaveLength(1)
  }
})
