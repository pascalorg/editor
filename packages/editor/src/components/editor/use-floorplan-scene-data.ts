'use client'
import {
  type AnyNode,
  type BuildingNode,
  type CeilingNode,
  type DoorNode,
  type FenceNode,
  type GuideNode,
  isNativeRoof,
  isNativeSlab,
  isNativeWall,
  type LevelNode,
  type RoofNode,
  type SiteNode,
  type SlabNode,
  type SpawnNode,
  useLiveTransforms,
  useScene,
  type WallNode,
  type WindowNode,
  type ZoneNode as ZoneNodeType,
} from '@pascal-app/core'
import { useCallback, useRef, useSyncExternalStore } from 'react'
import { shallow } from 'zustand/shallow'
import { collectLevelDescendants } from '../../lib/floorplan'
import useEditor from '../../store/use-editor'
import { isViewVisible, VIEW_2D } from '../../store/view-layout'

type OpeningNode = WindowNode | DoorNode

type ReadableStore<S> = {
  getState: () => S
  subscribe: (listener: () => void) => () => void
}

const noSubscription = () => () => {}

/**
 * A store selector that goes quiet while the plan is not on screen: hidden, it
 * neither subscribes nor runs the selector, and keeps returning what it last
 * read; shown again, it reads the current state. The panel stays mounted in a
 * 3D-only layout, so without this every edit there re-ran the plan's scene
 * queries and re-rendered the whole panel for nothing.
 */
export function useStoreWhileShown<S, T>(
  store: ReadableStore<S>,
  selector: (state: S) => T,
  shown: boolean,
  equal: (a: T, b: T) => boolean = Object.is,
): T {
  const last = useRef<{ value: T } | null>(null)
  const subscribe = useCallback(
    (listener: () => void) => (shown ? store.subscribe(listener) : noSubscription()),
    [store, shown],
  )
  const getSnapshot = () => {
    if (!shown && last.current) return last.current.value
    const next = selector(store.getState())
    if (last.current && equal(last.current.value, next)) return last.current.value
    last.current = { value: next }
    return next
  }
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

const DEFAULT_BUILDING_POSITION = [0, 0, 0] as const satisfies [number, number, number]

function useLevelChildren<TNode extends AnyNode>(
  levelId: LevelNode['id'] | null,
  typeGuard: (node: AnyNode | undefined) => node is TNode,
  shown: boolean,
) {
  return useStoreWhileShown(
    useScene,
    (state) => {
      if (!levelId) {
        return [] as TNode[]
      }

      const levelNode = state.nodes[levelId]
      if (levelNode?.type !== 'level') {
        return [] as TNode[]
      }

      return levelNode.children.map((childId) => state.nodes[childId]).filter(typeGuard)
    },
    shown,
    shallow,
  )
}

export function useFloorplanSceneData({
  buildingId,
  levelId,
}: {
  buildingId: BuildingNode['id'] | null
  levelId: LevelNode['id'] | null
}) {
  const shown = useEditor((state) => isViewVisible(state, VIEW_2D))
  const levelNode = useStoreWhileShown(
    useScene,
    (state) => (levelId ? (state.nodes[levelId] as LevelNode | undefined) : undefined),
    shown,
  )
  const currentBuildingId =
    levelNode?.type === 'level' && levelNode.parentId
      ? (levelNode.parentId as BuildingNode['id'])
      : buildingId

  // Live transform override — when the building is mid-drag (the move
  // tool publishes per-frame pose to useLiveTransforms), the floor-plan
  // follows that pose so the dimmed reference floor tracks the cursor
  // instead of snapping only on commit.
  const buildingLiveTransform = useStoreWhileShown(
    useLiveTransforms,
    (state) => (currentBuildingId ? state.transforms.get(currentBuildingId) : undefined),
    shown,
  )

  const committedBuildingRotationY = useStoreWhileShown(
    useScene,
    (state) => {
      if (!currentBuildingId) return 0
      const node = state.nodes[currentBuildingId]
      return node?.type === 'building' ? (node.rotation[1] ?? 0) : 0
    },
    shown,
  )
  const buildingRotationY = buildingLiveTransform?.rotation ?? committedBuildingRotationY

  const committedBuildingPosition = useStoreWhileShown(
    useScene,
    (state) => {
      if (!currentBuildingId) {
        return DEFAULT_BUILDING_POSITION
      }

      const node = state.nodes[currentBuildingId]
      return node?.type === 'building'
        ? (node.position as [number, number, number])
        : DEFAULT_BUILDING_POSITION
    },
    shown,
  )
  const buildingPosition = buildingLiveTransform?.position ?? committedBuildingPosition

  const site = useStoreWhileShown(
    useScene,
    (state) => {
      for (const rootNodeId of state.rootNodeIds) {
        const node = state.nodes[rootNodeId]
        if (node?.type === 'site') {
          return node as SiteNode
        }
      }

      return null
    },
    shown,
  )

  const floorplanLevels = useStoreWhileShown(
    useScene,
    (state) => {
      if (!currentBuildingId) {
        return [] as LevelNode[]
      }

      const buildingNode = state.nodes[currentBuildingId]
      if (buildingNode?.type !== 'building') {
        return [] as LevelNode[]
      }

      return buildingNode.children
        .map((childId) => state.nodes[childId])
        .filter((node): node is LevelNode => node?.type === 'level')
        .sort((a, b) => a.level - b.level)
    },
    shown,
    shallow,
  )

  const walls = useLevelChildren(levelId, (node): node is WallNode => isNativeWall(node), shown)
  const fences = useLevelChildren(
    levelId,
    (node): node is FenceNode => node?.type === 'fence',
    shown,
  )
  const slabs = useLevelChildren(levelId, (node): node is SlabNode => isNativeSlab(node), shown)
  const ceilings = useLevelChildren(
    levelId,
    (node): node is CeilingNode => node?.type === 'ceiling',
    shown,
  )
  const levelGuides = useLevelChildren(
    levelId,
    (node): node is GuideNode => node?.type === 'guide',
    shown,
  )
  const zones = useLevelChildren(
    levelId,
    (node): node is ZoneNodeType => node?.type === 'zone',
    shown,
  )
  const spawns = useLevelChildren(
    levelId,
    (node): node is SpawnNode => node?.type === 'spawn',
    shown,
  )
  const roofs = useStoreWhileShown(
    useScene,
    (state) => {
      if (!levelId) {
        return [] as RoofNode[]
      }

      const nextLevelNode = state.nodes[levelId]
      if (nextLevelNode?.type !== 'level') {
        return [] as RoofNode[]
      }

      return nextLevelNode.children
        .map((childId) => state.nodes[childId])
        .filter((node): node is RoofNode => isNativeRoof(node) && node.visible !== false)
    },
    shown,
    shallow,
  )
  const openings = useStoreWhileShown(
    useScene,
    (state) => {
      if (!levelId) {
        return [] as OpeningNode[]
      }

      const nextLevelNode = state.nodes[levelId]
      if (nextLevelNode?.type !== 'level') {
        return [] as OpeningNode[]
      }

      const nextWalls = nextLevelNode.children
        .map((childId) => state.nodes[childId])
        .filter((node): node is WallNode => isNativeWall(node))

      return nextWalls.flatMap((wall) =>
        wall.children
          .map((childId) => state.nodes[childId])
          .filter((node): node is OpeningNode => node?.type === 'window' || node?.type === 'door'),
      )
    },
    shown,
    shallow,
  )
  const levelDescendantNodes = useStoreWhileShown(
    useScene,
    (state) => {
      if (!levelId) {
        return [] as AnyNode[]
      }

      const nextLevelNode = state.nodes[levelId]
      if (nextLevelNode?.type !== 'level') {
        return [] as AnyNode[]
      }

      return collectLevelDescendants(nextLevelNode, state.nodes as Record<string, AnyNode>)
    },
    shown,
    shallow,
  )

  return {
    buildingPosition,
    committedBuildingPosition,
    buildingRotationY,
    currentBuildingId,
    ceilings,
    fences,
    floorplanLevels,
    levelDescendantNodes,
    levelGuides,
    levelNode,
    openings,
    roofs,
    site,
    slabs,
    spawns,
    walls,
    zones,
  }
}
