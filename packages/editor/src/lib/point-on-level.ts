import { relativeSurfaceFrame, useScene, worldPoses } from '@pascal-app/core'
import { transformPoint } from '@pascal-app/core/procedural-items'
import { useViewer } from '@pascal-app/viewer'

type Point = [number, number, number]

/** A point of a node's frame (the world's for null) on the storey worked on, where a reason is placed. */
export function pointOnLevel(frameId: string | null, at: Point): Point {
  const { levelId } = useViewer.getState().selection
  if (!levelId || frameId === levelId) return at
  const poses = worldPoses(useScene.getState().nodes, { explicitParents: true })
  const level = poses.pose(levelId)
  const from = frameId ? poses.pose(frameId) : WORLD
  return from && level ? transformPoint(relativeSurfaceFrame(from, level), at) : at
}

const WORLD: Parameters<typeof relativeSurfaceFrame>[0] = {
  position: [0, 0, 0],
  axes: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
}
