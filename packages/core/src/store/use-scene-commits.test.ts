import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { z } from 'zod'
import { initSpaceDetectionSync, type Space } from '../lib/space-detection'
import { nodeRegistry } from '../registry/registry'
import type { AnyNodeDefinition } from '../registry/types'
import { BuildingNode } from '../schema/nodes/building'
import { CeilingNode } from '../schema/nodes/ceiling'
import { ItemNode } from '../schema/nodes/item'
import { LevelNode } from '../schema/nodes/level'
import { SlabNode } from '../schema/nodes/slab'
import { WallNode } from '../schema/nodes/wall'
import { WindowNode } from '../schema/nodes/window'
import { SceneMaterial, type SceneMaterialId } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { migrateCeilingRoomLinks, migrateRoomZones } from '../utils/room-zone-migration'
import {
  acquireSceneCommitAuthor,
  areSceneSnapshotsEqual,
  pauseSceneHistory,
  resumeSceneHistory,
  runAsSceneCommitAuthor,
  runAsSingleSceneHistoryStep,
  type SceneCommit,
  type SceneSnapshot,
  subscribeSceneCommits,
} from './history-control'
import useLiveNodeOverrides from './use-live-node-overrides'
import useLiveTransforms from './use-live-transforms'
import useScene, {
  acquireSceneReadOnlyLease,
  applySceneOperationPatch,
  applyScenePatch,
  applySceneSnapshot,
  beginSceneHistoryDraft,
  clearSceneHistory,
  getSceneDocument,
  type SceneOperationPatch,
} from './use-scene'

type RafFn = (cb: (time: number) => void) => number
;(globalThis as unknown as { requestAnimationFrame?: RafFn }).requestAnimationFrame ??= (cb) => {
  cb(0)
  return 0
}
;(globalThis as unknown as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame ??=
  () => {}

const BUILDING_ID = 'building_commit' as AnyNodeId
const LEVEL_ID = 'level_commit' as AnyNodeId

let unsubscribe = () => {}

function resetScene(): void {
  const level = LevelNode.parse({
    id: LEVEL_ID,
    parentId: BUILDING_ID,
    children: [],
    level: 0,
  })
  const building = BuildingNode.parse({
    id: BUILDING_ID,
    parentId: null,
    children: [LEVEL_ID],
  })
  useScene.setState({
    nodes: { [BUILDING_ID]: building, [LEVEL_ID]: level },
    rootNodeIds: [BUILDING_ID],
    dirtyNodes: new Set<AnyNodeId>(),
    collections: {},
    materials: {},
    readOnly: false,
  } as never)
  clearSceneHistory()
  useLiveNodeOverrides.getState().clearAll()
  useLiveTransforms.getState().clearAll()
}

function levelNumber(): number {
  return (useScene.getState().nodes[LEVEL_ID] as { level: number }).level
}

function currentSnapshot(): SceneSnapshot {
  const {
    familyVersions,
    quarantine,
    nodes,
    rootNodeIds,
    collections,
    materials,
    installedPlugins,
    hasExplicitPluginInstallState,
  } = useScene.getState()
  return {
    familyVersions,
    quarantine,
    nodes,
    rootNodeIds,
    collections,
    materials,
    installedPlugins,
    hasExplicitPluginInstallState,
  }
}

function applyHostNodePatches(
  nodeUpdates: Array<
    Omit<Parameters<typeof applyScenePatch>[0]['nodeUpdates'][number], 'removeFields'>
  >,
) {
  return applyScenePatch({
    materialChanges: [],
    nodeUpdates: nodeUpdates.map((update) => ({ ...update, removeFields: [] })),
  })
}

function operationPatchFromCommit(commit: SceneCommit): SceneOperationPatch {
  const equal = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
  const nodeCreates = Object.values(commit.current.nodes)
    .filter((node) => !commit.before.nodes[node.id])
    .map((node) => {
      const siblings = node.parentId
        ? ((commit.current.nodes[node.parentId as AnyNodeId] as { children?: AnyNodeId[] })
            ?.children ?? [])
        : commit.current.rootNodeIds
      return { node, position: siblings.indexOf(node.id) }
    })
  const nodeDeletes = Object.values(commit.before.nodes)
    .filter((node) => !commit.current.nodes[node.id])
    .map((node) => {
      const siblings = node.parentId
        ? ((commit.before.nodes[node.parentId as AnyNodeId] as { children?: AnyNodeId[] })
            ?.children ?? [])
        : commit.before.rootNodeIds
      return { node, position: siblings.indexOf(node.id) }
    })
  const nodeUpdates = Object.values(commit.current.nodes).flatMap((node) => {
    const before = commit.before.nodes[node.id]
    if (!before) return []
    const data: Record<string, unknown> = {}
    const removeFields: string[] = []
    for (const key of new Set([...Object.keys(before), ...Object.keys(node)])) {
      if (key === 'children') continue
      if (!Object.hasOwn(node, key)) removeFields.push(key)
      else if (!equal(before[key as keyof AnyNode], node[key as keyof AnyNode])) {
        data[key] = node[key as keyof AnyNode]
      }
    }
    return Object.keys(data).length > 0 || removeFields.length > 0
      ? [{ id: node.id, data: data as Partial<AnyNode>, removeFields }]
      : []
  })
  const materialChanges = new Set([
    ...Object.keys(commit.before.materials),
    ...Object.keys(commit.current.materials),
  ])
    .values()
    .filter(
      (id) =>
        !equal(
          commit.before.materials[id as SceneMaterialId],
          commit.current.materials[id as SceneMaterialId],
        ),
    )
    .map((id) => ({
      id: id as SceneMaterialId,
      material: commit.current.materials[id as SceneMaterialId] ?? null,
    }))
    .toArray()
  return { materialChanges, nodeCreates, nodeDeletes, nodeUpdates }
}

describe('scene commit boundary', () => {
  beforeEach(() => {
    unsubscribe()
    unsubscribe = () => {}
    resetScene()
  })

  afterEach(() => {
    unsubscribe()
    unsubscribe = () => {}
  })

  test('emits one local commit with before/current snapshots and skips semantic no-ops', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    useScene.getState().updateNode(LEVEL_ID, { level: 1 } as Partial<AnyNode>)
    expect(commits).toHaveLength(1)
    expect(commits[0]?.origin).toBe('local')
    expect((commits[0]!.before.nodes[LEVEL_ID] as { level: number }).level).toBe(0)
    expect((commits[0]!.current.nodes[LEVEL_ID] as { level: number }).level).toBe(1)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    useScene.getState().updateNode(LEVEL_ID, { level: 1 } as Partial<AnyNode>)
    expect(commits).toHaveLength(1)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('excludes fresh placement subtrees until they become a committed undo step', () => {
    const draftLevel = LevelNode.parse({
      id: 'level_fresh_placement',
      parentId: BUILDING_ID,
      children: [],
      level: 1,
      metadata: { isNew: true },
    })
    const draftWall = WallNode.parse({
      id: 'wall_fresh_placement',
      parentId: draftLevel.id,
      start: [0, 0],
      end: [4, 0],
    })
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    useScene.getState().createNodes([
      { node: draftLevel, parentId: BUILDING_ID },
      { node: draftWall, parentId: draftLevel.id },
    ])
    useScene.getState().updateNode(draftWall.id, { end: [5, 0] })

    expect(useScene.getState().nodes[draftLevel.id]).toBeDefined()
    expect(useScene.getState().nodes[draftWall.id]).toBeDefined()
    expect(commits).toHaveLength(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    useScene.getState().updateNode(draftLevel.id, { metadata: {} })

    expect(commits).toHaveLength(1)
    expect(commits[0]?.before.nodes[draftLevel.id]).toBeUndefined()
    expect(commits[0]?.before.nodes[draftWall.id]).toBeUndefined()
    expect(commits[0]?.current.nodes[draftLevel.id]).toBeDefined()
    expect(commits[0]?.current.nodes[draftWall.id]).toBeDefined()
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    useScene.temporal.getState().undo()
    expect(useScene.getState().nodes[draftLevel.id]).toBeUndefined()
    expect(useScene.getState().nodes[draftWall.id]).toBeUndefined()

    useScene.temporal.getState().redo()
    expect(useScene.getState().nodes[draftLevel.id]).toBeDefined()
    expect(useScene.getState().nodes[draftWall.id]).toBeDefined()
  })

  test('saves leave out only the drafts an interaction owns, never a node by its metadata', () => {
    expect(getSceneDocument().nodes).toBe(useScene.getState().nodes)
    // A preset tile clones its subtree into the level before any click (place-preset).
    const presetDraft = WindowNode.parse({
      id: 'window_preset_draft',
      parentId: LEVEL_ID,
      metadata: { isNew: true, presetId: 'item_window_preset' },
    })
    // A draw tool's draft is registered as a created carry draft instead.
    const toolDraft = ItemNode.parse({
      id: 'item_tool_draft',
      parentId: LEVEL_ID,
      metadata: { isTransient: true },
      asset: { id: 'chair', name: 'Chair', category: 'seating', thumbnail: '', src: '/chair.glb' },
    })
    // Some movers commit a duplicate in place and leave its `isNew` flag on: it is the user's.
    const placedDuplicate = WallNode.parse({
      id: 'wall_placed_duplicate',
      parentId: LEVEL_ID,
      start: [0, 0],
      end: [4, 0],
      metadata: { isNew: true },
    })
    useScene.getState().createNode(placedDuplicate, LEVEL_ID)
    useScene.getState().createNode(presetDraft, LEVEL_ID)
    pauseSceneHistory(useScene)
    useScene.getState().createNode(toolDraft, LEVEL_ID)
    const endToolDraft = beginSceneHistoryDraft(toolDraft.id, null)

    const armed = getSceneDocument([presetDraft.id])
    expect(armed.nodes[presetDraft.id]).toBeUndefined()
    expect(armed.nodes[toolDraft.id]).toBeUndefined()
    expect(armed.nodes[placedDuplicate.id]).toBeDefined()
    expect((armed.nodes[LEVEL_ID] as { children: string[] }).children).toEqual([placedDuplicate.id])
    expect(useScene.getState().nodes[presetDraft.id]).toBeDefined()

    useScene.getState().deleteNode(toolDraft.id)
    endToolDraft()
    resumeSceneHistory(useScene)
    useScene.getState().updateNode(presetDraft.id, { metadata: { presetId: 'item_window_preset' } })

    const placed = Object.values(getSceneDocument().nodes).filter((node) => node.type === 'window')
    expect(placed.map((node) => node.id)).toEqual([presetDraft.id])
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
  })

  test('coalesces a compound transaction into one commit and one undo step', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    runAsSingleSceneHistoryStep(useScene, () => {
      useScene.getState().updateNode(LEVEL_ID, { level: 1 } as Partial<AnyNode>)
      useScene.getState().updateNode(LEVEL_ID, { level: 2 } as Partial<AnyNode>)
    })

    expect(commits).toHaveLength(1)
    expect((commits[0]!.before.nodes[LEVEL_ID] as { level: number }).level).toBe(0)
    expect((commits[0]!.current.nodes[LEVEL_ID] as { level: number }).level).toBe(2)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)

    useScene.temporal.getState().undo()
    expect(levelNumber()).toBe(0)
  })

  test('reports every node changed by a structural mutation', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))
    const wall = WallNode.parse({
      id: 'wall_changed_closure',
      parentId: LEVEL_ID,
      start: [0, 0],
      end: [4, 0],
    })

    useScene.getState().createNode(wall, LEVEL_ID)

    expect(commits).toHaveLength(1)
    expect(commits[0]?.changedNodeIds).toEqual(new Set([LEVEL_ID, wall.id]))
  })

  test('includes cascade-deleted descendants and their surviving parent', () => {
    const wall = WallNode.parse({
      id: 'wall_cascade_closure',
      parentId: LEVEL_ID,
      start: [0, 0],
      end: [4, 0],
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [LEVEL_ID]: { ...state.nodes[LEVEL_ID], children: [wall.id] } as AnyNode,
        [wall.id]: wall,
      },
    }))
    clearSceneHistory()
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    useScene.getState().deleteNode(LEVEL_ID)

    expect(commits).toHaveLength(1)
    expect(commits[0]?.changedNodeIds).toEqual(new Set([BUILDING_ID, LEVEL_ID, wall.id]))
  })

  test('includes both structural parents when a node is reparented', () => {
    const otherLevel = LevelNode.parse({
      id: 'level_commit_other',
      parentId: BUILDING_ID,
      children: [],
      level: 1,
    })
    const wall = WallNode.parse({
      id: 'wall_reparent_closure',
      parentId: LEVEL_ID,
      start: [0, 0],
      end: [4, 0],
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [BUILDING_ID]: {
          ...state.nodes[BUILDING_ID],
          children: [LEVEL_ID, otherLevel.id],
        } as AnyNode,
        [LEVEL_ID]: { ...state.nodes[LEVEL_ID], children: [wall.id] } as AnyNode,
        [otherLevel.id]: otherLevel,
        [wall.id]: wall,
      },
    }))
    clearSceneHistory()
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    useScene.getState().updateNode(wall.id, { parentId: otherLevel.id })

    expect(commits[0]?.changedNodeIds).toEqual(new Set([LEVEL_ID, otherLevel.id, wall.id]))
  })

  test('reports the complete closure of an atomic node-change plan', () => {
    const wall = WallNode.parse({
      id: 'wall_atomic_closure',
      parentId: LEVEL_ID,
      start: [0, 0],
      end: [4, 0],
    })
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    useScene.getState().applyNodeChanges({ create: [{ node: wall, parentId: LEVEL_ID }] })

    expect(commits[0]?.changedNodeIds).toEqual(new Set([LEVEL_ID, wall.id]))
  })

  test('publishes wall-driven slabs, ceilings, and wall sides in the originating commit', () => {
    const walls = [
      WallNode.parse({ id: 'wall_commit_a', parentId: LEVEL_ID, start: [0, 0], end: [4, 0] }),
      WallNode.parse({ id: 'wall_commit_b', parentId: LEVEL_ID, start: [4, 0], end: [4, 4] }),
      WallNode.parse({ id: 'wall_commit_c', parentId: LEVEL_ID, start: [4, 4], end: [0, 4] }),
    ]
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [LEVEL_ID]: { ...state.nodes[LEVEL_ID], children: walls.map((wall) => wall.id) } as AnyNode,
        ...Object.fromEntries(walls.map((wall) => [wall.id, wall])),
      },
    }))
    clearSceneHistory()

    let spaces: Record<string, Space> = {}
    const editorStore = {
      getState: () => ({
        spaces,
        setSpaces: (next: Record<string, Space>) => {
          spaces = next
        },
      }),
    }
    let stopDetection = initSpaceDetectionSync(useScene, editorStore)
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    try {
      const closingWall = WallNode.parse({
        id: 'wall_commit_d',
        parentId: LEVEL_ID,
        start: [0, 4],
        end: [0, 0],
      })
      useScene.getState().createNode(closingWall, LEVEL_ID)

      expect(commits).toHaveLength(1)
      const commit = commits[0]!
      const publishedNodes = Object.values(commit.current.nodes)
      expect(publishedNodes.filter((node) => node.type === 'wall')).toHaveLength(4)
      expect(
        publishedNodes.filter((node) => node.type === 'slab' && node.autoFromWalls),
      ).toHaveLength(1)
      expect(
        publishedNodes.filter((node) => node.type === 'ceiling' && node.autoFromWalls),
      ).toHaveLength(1)
      expect(
        publishedNodes
          .filter((node) => node.type === 'wall')
          .every((wall) => wall.frontSide !== 'unknown' || wall.backSide !== 'unknown'),
      ).toBe(true)
      const semanticallyChangedNodeIds = new Set(
        new Set([...Object.keys(commit.before.nodes), ...Object.keys(commit.current.nodes)])
          .values()
          .filter((id) => commit.before.nodes[id] !== commit.current.nodes[id]),
      )
      expect(commit.changedNodeIds).toEqual(semanticallyChangedNodeIds)
      expect(currentSnapshot()).toEqual(commit.current)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)

      const operationPatch = operationPatchFromCommit(commit)
      expect(operationPatch.nodeCreates.map(({ node }) => node.type).sort()).toEqual([
        'ceiling',
        'slab',
        'wall',
        'zone',
      ])

      stopDetection()
      unsubscribe()
      unsubscribe = () => {}
      spaces = {}
      useScene.setState({
        ...commit.before,
        dirtyNodes: new Set<AnyNodeId>(),
        readOnly: false,
      } as never)
      clearSceneHistory()
      stopDetection = initSpaceDetectionSync(useScene, editorStore)
      expect(applySceneOperationPatch(operationPatch)).toBe(true)
      expect(areSceneSnapshotsEqual(commit.current, currentSnapshot())).toBe(true)
      expect(Object.values(spaces)).toHaveLength(1)

      const divider = WallNode.parse({
        id: 'wall_commit_divider',
        parentId: LEVEL_ID,
        start: [2, 0],
        end: [2, 4],
      })
      useScene.getState().createNode(divider, LEVEL_ID)

      const receiverNodes = Object.values(useScene.getState().nodes)
      expect(Object.values(spaces)).toHaveLength(2)
      expect(
        receiverNodes.filter((node) => node.type === 'slab' && node.autoFromWalls),
      ).toHaveLength(1)
      expect(
        receiverNodes.filter((node) => node.type === 'ceiling' && node.autoFromWalls),
      ).toHaveLength(2)
    } finally {
      stopDetection()
    }
  })

  test('host split and merge patches reparent ceiling children without deriving or losing identities', () => {
    const polygon: [number, number][] = [
      [0, 0],
      [8, 0],
      [8, 4],
      [0, 4],
    ]
    const editor = {
      spaces: {},
      setSpaces(spaces: Record<string, Space>) {
        this.spaces = spaces
      },
    }
    let stop = initSpaceDetectionSync(useScene, { getState: () => editor })
    try {
      useScene.getState().createNodes(
        polygon.map((start, i) => ({
          node: WallNode.parse({
            id: `wall_host_${i}`,
            parentId: LEVEL_ID,
            start,
            end: polygon[(i + 1) % 4],
          }),
          parentId: LEVEL_ID,
        })),
      )
      const ceiling = Object.values(useScene.getState().nodes).find(
        (node): node is CeilingNode => node.type === 'ceiling',
      )!
      const item = ItemNode.parse({
        id: 'item_host_light',
        parentId: ceiling.id,
        position: [1, 0, 2],
        asset: {
          id: 'light',
          name: 'Light',
          category: 'lighting',
          thumbnail: '',
          src: '/light.glb',
        },
      })
      useScene.getState().createNode(item, ceiling.id)
      const commits: SceneCommit[] = []
      unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))
      const divider = WallNode.parse({
        id: 'wall_host_divider',
        parentId: LEVEL_ID,
        start: [2, 0],
        end: [2, 4],
      })
      useScene.getState().createNode(divider, LEVEL_ID)
      useScene.getState().deleteNode(divider.id)
      const originals = [...commits]
      expect(originals).toHaveLength(2)
      for (const commit of originals) {
        stop()
        useScene.setState({ ...commit.before, readOnly: true })
        clearSceneHistory()
        stop = initSpaceDetectionSync(useScene, { getState: () => editor })
        commits.length = 0
        expect(applySceneOperationPatch(operationPatchFromCommit(commit))).toBe(true)
        expect(areSceneSnapshotsEqual(currentSnapshot(), commit.current)).toBe(true)
        expect(commits.map((value) => value.origin)).toEqual(['host'])
        expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      }
    } finally {
      stop()
    }
  })

  describe('wall move commit', () => {
    const roomWalls = () => [
      WallNode.parse({ id: 'wall_move_south', parentId: LEVEL_ID, start: [0, 0], end: [4, 0] }),
      WallNode.parse({ id: 'wall_move_east', parentId: LEVEL_ID, start: [4, 0], end: [4, 4] }),
      WallNode.parse({ id: 'wall_move_north', parentId: LEVEL_ID, start: [4, 4], end: [0, 4] }),
      WallNode.parse({ id: 'wall_move_west', parentId: LEVEL_ID, start: [0, 4], end: [0, 0] }),
      WallNode.parse({ id: 'wall_move_divider', parentId: LEVEL_ID, start: [2, 0], end: [2, 4] }),
    ]
    let stopDetection = () => {}
    let reconcilePasses = 0

    // Two rooms built through the live sync, then a settled history floor.
    beforeEach(() => {
      let spaces: Record<string, Space> = {}
      stopDetection = initSpaceDetectionSync(
        useScene,
        {
          getState: () => ({
            spaces,
            setSpaces: (next: Record<string, Space>) => {
              spaces = next
            },
          }),
        },
        {
          onTopologyReconcile: () => {
            reconcilePasses += 1
          },
        },
      )
      useScene.getState().applyNodeChanges({
        create: roomWalls().map((wall) => ({ node: wall, parentId: LEVEL_ID })),
      })
      clearSceneHistory()
      reconcilePasses = 0
    })
    afterEach(() => stopDetection())

    const polygonsOf = (type: 'zone' | 'ceiling') =>
      Object.values(useScene.getState().nodes).flatMap((node) =>
        node.type === type ? [node.polygon] : [],
      )

    test('a wall batch derives its rooms in the same step with one detection pass', () => {
      const before = currentSnapshot()
      const commits: SceneCommit[] = []
      unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

      runAsSingleSceneHistoryStep(useScene, () => {
        useScene.getState().applyNodeChanges({
          update: [
            {
              id: 'wall_move_divider' as AnyNodeId,
              data: { start: [2.5, 0], end: [2.5, 4] } as Partial<AnyNode>,
            },
          ],
        })
      })

      expect(reconcilePasses).toBe(1)
      expect(commits).toHaveLength(1)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
      // Rooms sit on wall centrelines, their ceilings on the wall faces.
      expect(polygonsOf('zone').flat()).toContainEqual([2.5, 0])
      expect(polygonsOf('zone').flat()).not.toContainEqual([2, 0])
      const ceilingXs = polygonsOf('ceiling')
        .flat()
        .map(([x]) => x)
      expect(ceilingXs.some((x) => Math.abs(x - 2.5) < 0.2)).toBe(true)
      expect(ceilingXs.some((x) => Math.abs(x - 2) < 0.2)).toBe(false)

      useScene.temporal.getState().undo()
      expect(areSceneSnapshotsEqual(currentSnapshot(), before)).toBe(true)
    })
  })

  test('keeps a triangular room valid when an inward wall curve reaches its neighbours', () => {
    const walls = [
      WallNode.parse({ id: 'wall_curve_base', parentId: LEVEL_ID, start: [0, 0], end: [4, 0] }),
      WallNode.parse({ id: 'wall_curve_right', parentId: LEVEL_ID, start: [4, 0], end: [2, 3] }),
      WallNode.parse({ id: 'wall_curve_left', parentId: LEVEL_ID, start: [2, 3], end: [0, 0] }),
    ]
    const polygon: Array<[number, number]> = [
      [0, 0],
      [4, 0],
      [2, 3],
    ]
    const slab = SlabNode.parse({
      id: 'slab_curve_triangle',
      parentId: LEVEL_ID,
      polygon,
      autoFromWalls: true,
      boundary: 'auto',
    })
    const ceiling = CeilingNode.parse({
      id: 'ceiling_curve_triangle',
      parentId: LEVEL_ID,
      polygon,
      autoFromWalls: true,
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [LEVEL_ID]: {
          ...state.nodes[LEVEL_ID],
          children: [...walls.map((wall) => wall.id), slab.id, ceiling.id],
        } as AnyNode,
        ...Object.fromEntries([...walls, slab, ceiling].map((node) => [node.id, node])),
      },
    }))
    clearSceneHistory()

    let spaces: Record<string, Space> = {}
    const editorStore = {
      getState: () => ({
        spaces,
        setSpaces: (next: Record<string, Space>) => {
          spaces = next
        },
      }),
    }
    useScene.setState({
      nodes: migrateCeilingRoomLinks(migrateRoomZones(useScene.getState().nodes).nodes)
        .nodes as Record<AnyNodeId, AnyNode>,
    })
    clearSceneHistory()
    const stopDetection = initSpaceDetectionSync(useScene, editorStore)

    try {
      useScene.getState().updateNode(walls[0]!.id, { curveOffset: -2 })

      const nodes = useScene.getState().nodes
      const curvedWall = nodes[walls[0]!.id]
      const updatedSlab = nodes[slab.id]
      const updatedCeiling = nodes[ceiling.id]
      expect(curvedWall?.type === 'wall' ? curvedWall.curveOffset : null).toBeGreaterThan(-2)
      expect(Object.values(spaces)).toHaveLength(1)
      expect(updatedSlab?.type === 'slab' ? updatedSlab.polygon.length : 0).toBeGreaterThan(3)
      expect(
        updatedCeiling?.type === 'ceiling' ? updatedCeiling.polygon.length : 0,
      ).toBeGreaterThan(3)
    } finally {
      stopDetection()
    }
  })

  test('keeps the full inward curve when a square room has enough clearance', () => {
    const walls = [
      WallNode.parse({ id: 'wall_square_base', parentId: LEVEL_ID, start: [0, 0], end: [4, 0] }),
      WallNode.parse({ id: 'wall_square_right', parentId: LEVEL_ID, start: [4, 0], end: [4, 3] }),
      WallNode.parse({ id: 'wall_square_top', parentId: LEVEL_ID, start: [4, 3], end: [0, 3] }),
      WallNode.parse({ id: 'wall_square_left', parentId: LEVEL_ID, start: [0, 3], end: [0, 0] }),
    ]
    const polygon: Array<[number, number]> = [
      [0, 0],
      [4, 0],
      [4, 3],
      [0, 3],
    ]
    const slab = SlabNode.parse({
      id: 'slab_curve_square',
      parentId: LEVEL_ID,
      polygon,
      autoFromWalls: true,
      boundary: 'auto',
    })
    const ceiling = CeilingNode.parse({
      id: 'ceiling_curve_square',
      parentId: LEVEL_ID,
      polygon,
      autoFromWalls: true,
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [LEVEL_ID]: {
          ...state.nodes[LEVEL_ID],
          children: [...walls.map((wall) => wall.id), slab.id, ceiling.id],
        } as AnyNode,
        ...Object.fromEntries([...walls, slab, ceiling].map((node) => [node.id, node])),
      },
    }))
    clearSceneHistory()

    let spaces: Record<string, Space> = {}
    useScene.setState({
      nodes: migrateCeilingRoomLinks(migrateRoomZones(useScene.getState().nodes).nodes)
        .nodes as Record<AnyNodeId, AnyNode>,
    })
    clearSceneHistory()
    const stopDetection = initSpaceDetectionSync(useScene, {
      getState: () => ({
        spaces,
        setSpaces: (next: Record<string, Space>) => {
          spaces = next
        },
      }),
    })

    try {
      useScene.getState().updateNode(walls[0]!.id, { curveOffset: -2 })

      const nodes = useScene.getState().nodes
      const curvedWall = nodes[walls[0]!.id]
      const updatedSlab = nodes[slab.id]
      const updatedCeiling = nodes[ceiling.id]
      expect(curvedWall?.type === 'wall' ? curvedWall.curveOffset : null).toBe(-2)
      expect(Object.values(spaces)).toHaveLength(1)
      expect(updatedSlab?.type === 'slab' ? updatedSlab.polygon.length : 0).toBeGreaterThan(4)
      expect(
        updatedCeiling?.type === 'ceiling' ? updatedCeiling.polygon.length : 0,
      ).toBeGreaterThan(4)
    } finally {
      stopDetection()
    }
  })

  test('drops a compound transaction that returns to its semantic baseline', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    runAsSingleSceneHistoryStep(useScene, () => {
      useScene.getState().updateNode(LEVEL_ID, { level: 1 } as Partial<AnyNode>)
      useScene.getState().updateNode(LEVEL_ID, { level: 0 } as Partial<AnyNode>)
    })

    expect(commits).toHaveLength(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('applies host patches without local history and marks node and parent dirty', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    expect(applyHostNodePatches([{ id: LEVEL_ID, data: { level: 3 } as Partial<AnyNode> }])).toBe(
      true,
    )

    expect(levelNumber()).toBe(3)
    expect(commits.map((commit) => commit.origin)).toEqual(['host'])
    expect(commits.filter((commit) => commit.origin === 'local')).toHaveLength(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useScene.getState().dirtyNodes.has(LEVEL_ID)).toBe(true)
    expect(useScene.getState().dirtyNodes.has(BUILDING_ID)).toBe(true)
  })

  test('applies material patches atomically and dirties nodes that reference them', () => {
    const materialId = 'mat_host' as SceneMaterialId
    const material = SceneMaterial.parse({
      id: materialId,
      name: 'Host red',
      material: { properties: { color: '#ff0000' } },
    })
    useScene.setState((state) => ({
      nodes: {
        ...state.nodes,
        [LEVEL_ID]: {
          ...state.nodes[LEVEL_ID],
          slots: { surface: `scene:${materialId}` },
        } as AnyNode,
      },
    }))
    clearSceneHistory()
    useScene.getState().dirtyNodes.clear()
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    expect(
      applyScenePatch({
        materialChanges: [{ id: materialId, material }],
        nodeUpdates: [],
      }),
    ).toBe(true)

    expect(useScene.getState().materials[materialId]).toEqual(material)
    expect(useScene.getState().dirtyNodes.has(LEVEL_ID)).toBe(true)
    expect(useScene.getState().dirtyNodes.has(BUILDING_ID)).toBe(true)
    expect(commits.map((commit) => commit.origin)).toEqual(['host'])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)

    expect(
      applyScenePatch({
        materialChanges: [{ id: materialId, material: null }],
        nodeUpdates: [{ id: LEVEL_ID, data: {}, removeFields: ['slots'] }],
      }),
    ).toBe(true)
    expect(useScene.getState().materials[materialId]).toBeUndefined()
    expect(useScene.getState().nodes[LEVEL_ID]).not.toHaveProperty('slots')
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('keeps host patches untracked across nested history pauses', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))
    const unsubscribeNestedPause = useScene.subscribe((state, previousState) => {
      if (state.nodes === previousState.nodes) return
      pauseSceneHistory(useScene)
      resumeSceneHistory(useScene)
    })

    try {
      expect(applyHostNodePatches([{ id: LEVEL_ID, data: { level: 3 } as Partial<AnyNode> }])).toBe(
        true,
      )
    } finally {
      unsubscribeNestedPause()
    }

    expect(levelNumber()).toBe(3)
    expect(commits.map((commit) => commit.origin)).toEqual(['host'])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('applies host patches through read-only and restores the UI lock', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))
    useScene.getState().setReadOnly(true)
    const beforeState = useScene.getState()
    const levelBefore = beforeState.nodes[LEVEL_ID]
    const buildingBefore = beforeState.nodes[BUILDING_ID]

    expect(applyHostNodePatches([{ id: LEVEL_ID, data: { level: 3 } as Partial<AnyNode> }])).toBe(
      true,
    )

    expect(levelNumber()).toBe(3)
    expect(useScene.getState().readOnly).toBe(true)
    expect(commits.map((commit) => commit.origin)).toEqual(['host'])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useScene.getState().nodes[LEVEL_ID]).toEqual({
      ...levelBefore,
      level: 3,
    } as AnyNode)
    expect(useScene.getState().nodes[BUILDING_ID]).toBe(buildingBefore)
    expect(useScene.getState().rootNodeIds).toBe(beforeState.rootNodeIds)
    expect(useScene.getState().collections).toBe(beforeState.collections)
    expect(useScene.getState().materials).toBe(beforeState.materials)

    useScene.getState().updateNode(LEVEL_ID, { level: 4 } as Partial<AnyNode>)
    expect(levelNumber()).toBe(3)
  })

  test('keeps read-only active until every owner releases its lease', () => {
    const releaseHost = acquireSceneReadOnlyLease()
    const releasePreview = acquireSceneReadOnlyLease()

    expect(useScene.getState().readOnly).toBe(true)
    releaseHost()
    expect(useScene.getState().readOnly).toBe(true)
    releaseHost()
    expect(useScene.getState().readOnly).toBe(true)
    releasePreview()
    expect(useScene.getState().readOnly).toBe(false)
  })

  test('restores read-only and history tracking when a host patch throws', () => {
    const throwingData = {} as Partial<AnyNode>
    Object.defineProperty(throwingData, 'level', {
      enumerable: true,
      get: () => {
        throw new Error('update failed')
      },
    })
    useScene.getState().setReadOnly(true)

    expect(() => applyHostNodePatches([{ id: LEVEL_ID, data: throwingData }])).toThrow(
      'update failed',
    )

    expect(levelNumber()).toBe(0)
    expect(useScene.getState().readOnly).toBe(true)
    expect(useScene.temporal.getState().isTracking).toBe(true)
  })

  test('rejects a host patch atomically when any target is missing', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    expect(
      applyHostNodePatches([
        { id: LEVEL_ID, data: { level: 4 } as Partial<AnyNode> },
        { id: 'level_missing' as AnyNodeId, data: { level: 5 } as Partial<AnyNode> },
      ]),
    ).toBe(false)

    expect(levelNumber()).toBe(0)
    expect(commits).toHaveLength(0)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('rejects patches that would change a node identity', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    expect(
      applyHostNodePatches([
        {
          id: LEVEL_ID,
          data: { id: 'level_rekeyed', level: 6 } as Partial<AnyNode>,
        },
      ]),
    ).toBe(false)

    expect(levelNumber()).toBe(0)
    expect(useScene.getState().nodes[LEVEL_ID]?.id).toBe(LEVEL_ID)
    expect(commits).toHaveLength(0)
  })

  test('applies a disjoint host patch while a local interaction has history paused', () => {
    useLiveNodeOverrides.getState().set(BUILDING_ID, { visible: false })
    pauseSceneHistory(useScene)
    try {
      expect(applyHostNodePatches([{ id: LEVEL_ID, data: { level: 7 } as Partial<AnyNode> }])).toBe(
        true,
      )
      expect(levelNumber()).toBe(7)
      expect(useScene.temporal.getState().isTracking).toBe(false)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
      expect(useLiveNodeOverrides.getState().get(BUILDING_ID)).toEqual({ visible: false })
    } finally {
      resumeSceneHistory(useScene)
    }
  })

  test('defers a host patch that collides with a live node or structural parent', () => {
    pauseSceneHistory(useScene)
    try {
      useLiveNodeOverrides.getState().set(LEVEL_ID, { level: 9 })
      expect(applyHostNodePatches([{ id: LEVEL_ID, data: { level: 7 } as Partial<AnyNode> }])).toBe(
        false,
      )
      expect(levelNumber()).toBe(0)
      expect(useLiveNodeOverrides.getState().get(LEVEL_ID)).toEqual({ level: 9 })

      useLiveNodeOverrides.getState().clear(LEVEL_ID)
      useLiveTransforms.getState().set(LEVEL_ID, { position: [1, 0, 1], rotation: 0 })
      expect(applyHostNodePatches([{ id: LEVEL_ID, data: { level: 7 } as Partial<AnyNode> }])).toBe(
        false,
      )
      expect(useLiveTransforms.getState().get(LEVEL_ID)).toEqual({
        position: [1, 0, 1],
        rotation: 0,
      })

      useLiveTransforms.getState().clear(LEVEL_ID)
      useLiveNodeOverrides.getState().set(BUILDING_ID, { visible: false })
      const child = LevelNode.parse({
        id: 'level_live_parent',
        parentId: BUILDING_ID,
        children: [],
        level: 1,
      })
      expect(
        applySceneOperationPatch({
          materialChanges: [],
          nodeCreates: [{ node: child, position: 1 }],
          nodeDeletes: [],
          nodeUpdates: [],
        }),
      ).toBe(false)
      expect(useScene.getState().nodes[child.id]).toBeUndefined()
      expect(useLiveNodeOverrides.getState().get(BUILDING_ID)).toEqual({ visible: false })

      const existingChild = useScene.getState().nodes[LEVEL_ID] as AnyNode
      expect(
        applySceneOperationPatch({
          materialChanges: [],
          nodeCreates: [],
          nodeDeletes: [{ node: existingChild, position: 0 }],
          nodeUpdates: [],
        }),
      ).toBe(false)
      expect(useScene.getState().nodes[LEVEL_ID]).toBe(existingChild)
      expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    } finally {
      resumeSceneHistory(useScene)
    }
  })

  test('a change that lands on an object saved with a fresh flag is told as landed', () => {
    const saved = WallNode.parse({
      id: 'wall_saved_fresh',
      parentId: LEVEL_ID,
      start: [0, 0],
      end: [4, 0],
      metadata: { isNew: true },
    })
    useScene.getState().createNode(saved, LEVEL_ID)
    const lengthen = () =>
      applySceneOperationPatch({
        materialChanges: [],
        nodeCreates: [],
        nodeDeletes: [],
        nodeUpdates: [{ id: saved.id, data: { end: [5, 0] }, removeFields: [] }],
      })
    expect(lengthen()).toBe(true)
    expect(useScene.getState().nodes[saved.id]).toMatchObject({ end: [5, 0] })
    expect(lengthen()).toBe(false)

    const snapshot = currentSnapshot()
    const shorter = { ...saved, end: [3, 0] } as AnyNode
    const load = () =>
      applySceneSnapshot(
        { ...snapshot, nodes: { ...snapshot.nodes, [saved.id]: shorter } },
        { origin: 'host' },
      )
    expect(load()).toBe(true)
    expect(useScene.getState().nodes[saved.id]).toMatchObject({ end: [3, 0] })
    expect(load()).toBe(false)
  })

  test('validates registered creates and updates without stripping forward-compatible fields', () => {
    const kind = 'test:operation-forward-compatible'
    if (!nodeRegistry.has(kind)) {
      nodeRegistry._register({
        capabilities: {},
        category: 'utility',
        defaults: () => ({}),
        kind,
        schema: z.object({
          id: z.string(),
          metadata: z.record(z.string(), z.unknown()).default({}),
          object: z.literal('node').default('node'),
          parentId: z.string().nullable().default(null),
          pluginValue: z.number(),
          type: z.literal(kind),
          visible: z.boolean().default(true),
        }),
        schemaVersion: 1,
      } as unknown as AnyNodeDefinition)
    }
    const id = 'plugin_forward_compatible' as AnyNodeId
    const node = {
      forwardCompatible: { retained: true },
      id,
      metadata: {},
      object: 'node',
      parentId: null,
      pluginValue: 1,
      type: kind,
      visible: true,
    } as unknown as AnyNode
    useScene.setState({
      collections: {},
      dirtyNodes: new Set<AnyNodeId>(),
      materials: {},
      nodes: {},
      rootNodeIds: [],
    })
    clearSceneHistory()

    expect(
      applySceneOperationPatch({
        materialChanges: [],
        nodeCreates: [{ node, position: 0 }],
        nodeDeletes: [],
        nodeUpdates: [],
      }),
    ).toBe(true)
    expect(useScene.getState().nodes[id]).toEqual(node)

    expect(
      applySceneOperationPatch({
        materialChanges: [],
        nodeCreates: [],
        nodeDeletes: [],
        nodeUpdates: [
          {
            data: { pluginValue: 2 } as Partial<AnyNode>,
            id,
            removeFields: [],
          },
        ],
      }),
    ).toBe(true)
    expect(useScene.getState().nodes[id]).toMatchObject({
      forwardCompatible: { retained: true },
      pluginValue: 2,
    })
  })

  test('applies exact structural, field, and material changes in one host commit', () => {
    const replacementId = 'level_replacement' as AnyNodeId
    const replacement = LevelNode.parse({
      id: replacementId,
      parentId: BUILDING_ID,
      children: [],
      level: 1,
    })
    const materialId = 'mat_operation' as SceneMaterialId
    const material = SceneMaterial.parse({
      id: materialId,
      name: 'Operation material',
      material: { properties: { color: '#112233' } },
    })
    const deleted = useScene.getState().nodes[LEVEL_ID] as AnyNode
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    expect(
      applySceneOperationPatch({
        materialChanges: [{ id: materialId, material }],
        nodeCreates: [{ node: replacement, position: 0 }],
        nodeDeletes: [{ node: deleted, position: 0 }],
        nodeUpdates: [
          {
            id: BUILDING_ID,
            data: { visible: false } as Partial<AnyNode>,
            removeFields: [],
          },
        ],
      }),
    ).toBe(true)

    const state = useScene.getState()
    expect(state.nodes[LEVEL_ID]).toBeUndefined()
    expect(state.nodes[replacementId]).toEqual(replacement)
    expect((state.nodes[BUILDING_ID] as { children: AnyNodeId[] }).children).toEqual([
      replacementId,
    ])
    expect(state.nodes[BUILDING_ID]?.visible).toBe(false)
    expect(state.materials[materialId]).toEqual(material)
    expect(state.rootNodeIds).toEqual([BUILDING_ID])
    expect(commits.map((commit) => commit.origin)).toEqual(['host'])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('does not leave deleted ancestors in the dirty set after subtree deletion', () => {
    const building = useScene.getState().nodes[BUILDING_ID] as AnyNode
    const level = useScene.getState().nodes[LEVEL_ID] as AnyNode

    expect(
      applySceneOperationPatch({
        materialChanges: [],
        nodeCreates: [],
        nodeDeletes: [
          { node: building, position: 0 },
          { node: level, position: 0 },
        ],
        nodeUpdates: [],
      }),
    ).toBe(true)

    expect(useScene.getState().nodes).toEqual({})
    expect(useScene.getState().rootNodeIds).toEqual([])
    expect(useScene.getState().dirtyNodes.has(BUILDING_ID)).toBe(false)
    expect(useScene.getState().dirtyNodes.has(LEVEL_ID)).toBe(false)
  })

  test('leaves untouched siblings clean after a remote structural deletion', () => {
    const siblingId = 'level_surviving_sibling' as AnyNodeId
    const sibling = LevelNode.parse({
      id: siblingId,
      parentId: BUILDING_ID,
      children: [],
      level: 1,
    })
    const building = useScene.getState().nodes[BUILDING_ID] as AnyNode
    useScene.setState({
      nodes: {
        ...useScene.getState().nodes,
        [BUILDING_ID]: { ...building, children: [LEVEL_ID, siblingId] },
        [siblingId]: sibling,
      },
      dirtyNodes: new Set<AnyNodeId>(),
    })

    expect(
      applySceneOperationPatch({
        materialChanges: [],
        nodeCreates: [],
        nodeDeletes: [{ node: useScene.getState().nodes[LEVEL_ID] as AnyNode, position: 0 }],
        nodeUpdates: [],
      }),
    ).toBe(true)

    expect(useScene.getState().dirtyNodes.has(siblingId)).toBe(false)
  })

  test('preserves an external tool history pause while applying a remote patch', () => {
    useScene.temporal.getState().pause()
    expect(useScene.temporal.getState().isTracking).toBe(false)

    try {
      expect(
        applySceneOperationPatch({
          materialChanges: [],
          nodeCreates: [],
          nodeDeletes: [],
          nodeUpdates: [
            {
              data: { level: 2 } as Partial<AnyNode>,
              id: LEVEL_ID,
              removeFields: [],
            },
          ],
        }),
      ).toBe(true)
      expect(useScene.temporal.getState().isTracking).toBe(false)
    } finally {
      useScene.temporal.getState().resume()
    }
  })

  test('rejects an invalid structural operation before mutating any field or material', () => {
    const missingParentId = 'building_missing' as AnyNodeId
    const orphan = LevelNode.parse({
      id: 'level_orphan',
      parentId: missingParentId,
      children: [],
      level: 1,
    })
    const materialId = 'mat_rejected' as SceneMaterialId
    const material = SceneMaterial.parse({
      id: materialId,
      name: 'Rejected material',
      material: { properties: { color: '#abcdef' } },
    })
    const before = currentSnapshot()

    expect(
      applySceneOperationPatch({
        materialChanges: [{ id: materialId, material }],
        nodeCreates: [{ node: orphan, position: 0 }],
        nodeDeletes: [],
        nodeUpdates: [
          {
            id: LEVEL_ID,
            data: { level: 5 } as Partial<AnyNode>,
            removeFields: [],
          },
        ],
      }),
    ).toBe(false)

    expect(currentSnapshot()).toEqual(before)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('keeps dirty work bounded when structurally patching a 10k-node scene', () => {
    const nodes: Record<AnyNodeId, AnyNode> = {}
    const rootNodeIds: AnyNodeId[] = []
    for (let index = 0; index < 10_000; index += 1) {
      const id = `level_scale_${index}` as AnyNodeId
      nodes[id] = LevelNode.parse({ id, parentId: null, children: [], level: index })
      rootNodeIds.push(id)
    }
    useScene.setState({
      nodes,
      rootNodeIds,
      dirtyNodes: new Set<AnyNodeId>(),
      collections: {},
      materials: {},
    })
    clearSceneHistory()
    const untouched = useScene.getState().nodes.level_scale_5000
    const created = LevelNode.parse({
      id: 'level_scale_created',
      parentId: null,
      children: [],
      level: 10_000,
    })

    expect(
      applySceneOperationPatch({
        materialChanges: [],
        nodeCreates: [{ node: created, position: rootNodeIds.length }],
        nodeDeletes: [],
        nodeUpdates: [],
      }),
    ).toBe(true)

    expect(useScene.getState().rootNodeIds.at(-1)).toBe(created.id)
    expect([...useScene.getState().dirtyNodes]).toEqual([created.id])
    expect(useScene.getState().nodes.level_scale_5000).toBe(untouched)
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
  })

  test('applies a host snapshot as a history floor and clears live state', () => {
    useScene.getState().updateNode(LEVEL_ID, { level: 1 } as Partial<AnyNode>)
    expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    useLiveNodeOverrides.getState().set(LEVEL_ID, { level: 99 })
    useLiveTransforms.getState().set(LEVEL_ID, { position: [1, 0, 1], rotation: 0 })

    const snapshot = currentSnapshot()
    snapshot.nodes = {
      ...snapshot.nodes,
      // Marker must survive the load migration: level ordinals renumber on
      // load, so the stored storey height marks the applied snapshot instead.
      [LEVEL_ID]: { ...snapshot.nodes[LEVEL_ID], height: 8 } as AnyNode,
    }
    snapshot.installedPlugins = ['pascal:trees']
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))
    useScene.getState().dirtyNodes.clear()

    expect(applySceneSnapshot(snapshot, { origin: 'host' })).toBe(true)
    expect((useScene.getState().nodes[LEVEL_ID] as { height?: number }).height).toBe(8)
    expect(useScene.getState().installedPlugins).toEqual(['pascal:trees'])
    expect(commits.map((commit) => commit.origin)).toEqual(['host'])
    expect(useScene.temporal.getState().pastStates).toHaveLength(0)
    expect(useScene.temporal.getState().futureStates).toHaveLength(0)
    expect(useScene.getState().dirtyNodes.has(LEVEL_ID)).toBe(true)
    expect(useScene.getState().dirtyNodes.has(BUILDING_ID)).toBe(true)
    expect(useLiveNodeOverrides.getState().get(LEVEL_ID)).toBeUndefined()
    expect(useLiveTransforms.getState().get(LEVEL_ID)).toBeUndefined()
  })

  test('a read-only scene can receive a host snapshot but not a local replacement', () => {
    const before = currentSnapshot()
    const empty = { ...before, nodes: {}, rootNodeIds: [] }
    const release = acquireSceneReadOnlyLease()
    try {
      expect(() => applySceneSnapshot(empty, { origin: 'local' })).toThrow('read-only')
      expect(currentSnapshot()).toEqual(before)
      expect(applySceneSnapshot(empty, { origin: 'host' })).toBe(true)
      expect(useScene.getState().rootNodeIds).toEqual([])
    } finally {
      release()
    }
  })

  test('rejects snapshot replacement during a paused interaction', () => {
    const snapshot = currentSnapshot()
    snapshot.nodes = {
      ...snapshot.nodes,
      [LEVEL_ID]: { ...snapshot.nodes[LEVEL_ID], level: 9 } as AnyNode,
    }

    pauseSceneHistory(useScene)
    try {
      expect(() => applySceneSnapshot(snapshot, { origin: 'host' })).toThrow('active interaction')
      expect(levelNumber()).toBe(0)
      expect(useScene.temporal.getState().isTracking).toBe(false)
    } finally {
      resumeSceneHistory(useScene)
    }
  })

  test('isolates a throwing listener so later listeners and Zundo still run', () => {
    const originalConsoleError = console.error
    const errorLog = mock(() => {})
    console.error = errorLog
    const stopThrowing = subscribeSceneCommits(() => {
      throw new Error('listener failed')
    })
    const healthyListener = mock(() => {})
    unsubscribe = subscribeSceneCommits(healthyListener)

    try {
      useScene.getState().updateNode(LEVEL_ID, { level: 2 } as Partial<AnyNode>)
      expect(healthyListener).toHaveBeenCalledTimes(1)
      expect(errorLog).toHaveBeenCalledTimes(1)
      expect(useScene.temporal.getState().pastStates).toHaveLength(1)
    } finally {
      stopThrowing()
      console.error = originalConsoleError
    }
  })

  test('semantic equality short-circuits shared nodes in a large scene', () => {
    const nodes: Record<AnyNodeId, AnyNode> = {}
    for (let index = 0; index < 1000; index += 1) {
      const id = `level_${index}` as AnyNodeId
      nodes[id] = { id, type: 'level', level: index, children: [] } as unknown as AnyNode
    }
    const left: SceneSnapshot = {
      nodes,
      rootNodeIds: [],
      collections: {},
      installedPlugins: [],
      materials: {},
    }
    const right: SceneSnapshot = {
      ...left,
      nodes: { ...nodes, level_999: { ...nodes.level_999 } as AnyNode },
    }

    expect(areSceneSnapshotsEqual(left, right)).toBe(true)
  })
})

describe('commit author', () => {
  beforeEach(() => {
    unsubscribe()
    resetScene()
  })

  afterEach(() => {
    unsubscribe()
    unsubscribe = () => {}
  })

  function wall(id: string) {
    return WallNode.parse({ id, parentId: LEVEL_ID, start: [0, 0], end: [4, 0] })
  }

  test("an agent scope tags its commits; the person's edits stay untagged", () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    runAsSceneCommitAuthor('agent', () =>
      useScene.getState().createNode(wall('wall_agent'), LEVEL_ID),
    )
    useScene.getState().createNode(wall('wall_person'), LEVEL_ID)

    expect(commits.map((commit) => commit.author)).toEqual(['agent', undefined])
    expect(commits[1]).not.toHaveProperty('author')
  })

  test('one undo step written by an agent is one tagged commit', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    runAsSceneCommitAuthor('agent', () =>
      runAsSingleSceneHistoryStep(useScene, () => {
        useScene.getState().createNode(wall('wall_a'), LEVEL_ID)
        useScene.getState().createNode(wall('wall_b'), LEVEL_ID)
      }),
    )

    expect(commits).toHaveLength(1)
    expect(commits[0]?.author).toBe('agent')
    expect(commits[0]?.origin).toBe('local')
  })

  test('a held author tags every commit until released', () => {
    const commits: SceneCommit[] = []
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    const release = acquireSceneCommitAuthor('agent')
    useScene.getState().createNode(wall('wall_held_a'), LEVEL_ID)
    useScene.getState().createNode(wall('wall_held_b'), LEVEL_ID)
    release()
    release()
    useScene.getState().createNode(wall('wall_after'), LEVEL_ID)

    expect(commits.map((commit) => commit.author)).toEqual(['agent', 'agent', undefined])
  })

  test('a load keeps its origin under an agent scope', () => {
    const commits: SceneCommit[] = []
    const snapshot = currentSnapshot()
    const loaded = wall('wall_loaded')
    unsubscribe = subscribeSceneCommits((commit) => commits.push(commit))

    runAsSceneCommitAuthor('agent', () =>
      applySceneSnapshot(
        {
          ...snapshot,
          nodes: {
            ...snapshot.nodes,
            [loaded.id]: loaded,
            [LEVEL_ID]: { ...snapshot.nodes[LEVEL_ID], children: [loaded.id] } as AnyNode,
          },
        },
        { origin: 'load' },
      ),
    )

    expect(commits).toHaveLength(1)
    expect(commits[0]?.origin).toBe('load')
  })
})
