'use client'
import {
  type AnyNode,
  type BuildingNode,
  type FenceNode,
  type GuideNode,
  isNativeWall,
  type LevelNode,
  nodeAt,
  type SiteNode,
  useLiveTransforms,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { useCallback, useRef, useSyncExternalStore } from 'react'
import { shallow } from 'zustand/shallow'
import useEditor from '../../store/use-editor'
import { isViewVisible, VIEW_2D } from '../../store/view-layout'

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

      const levelNode = nodeAt(state.nodes, levelId, 'level')
      if (!levelNode) {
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
    (state) => nodeAt(state.nodes, levelId, 'level'),
    shown,
  )
  const currentBuildingId = levelNode?.parentId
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
      const node = nodeAt(state.nodes, currentBuildingId, 'building')
      return node ? (node.rotation[1] ?? 0) : 0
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

      const node = nodeAt(state.nodes, currentBuildingId, 'building')
      return node ? (node.position as [number, number, number]) : DEFAULT_BUILDING_POSITION
    },
    shown,
  )
  const buildingPosition = buildingLiveTransform?.position ?? committedBuildingPosition

  const site = useStoreWhileShown(
    useScene,
    (state) => {
      for (const rootNodeId of state.rootNodeIds) {
        const node = nodeAt(state.nodes, rootNodeId, 'site')
        if (node) {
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

      const buildingNode = nodeAt(state.nodes, currentBuildingId, 'building')
      if (!buildingNode) {
        return [] as LevelNode[]
      }

      return buildingNode.children
        .flatMap((childId) => nodeAt(state.nodes, childId, 'level') ?? [])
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
  const levelGuides = useLevelChildren(
    levelId,
    (node): node is GuideNode => node?.type === 'guide',
    shown,
  )
  return {
    buildingPosition,
    buildingRotationY,
    currentBuildingId,
    fences,
    floorplanLevels,
    levelGuides,
    levelNode,
    site,
    walls,
  }
}
