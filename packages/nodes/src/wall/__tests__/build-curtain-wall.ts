import { expect } from 'bun:test'
import { useScene, type WallNode } from '@pascal-app/core'
import { runWallBuildFrame } from '@pascal-app/viewer'
import { curtainWallGeometryAdapter } from '../curtain-wall-adapter'

/** A busy frame can yield before the first wall. The scheduler admits it on the next frame. */
export function buildCurtainWall(id: WallNode['id']) {
  runWallBuildFrame(curtainWallGeometryAdapter)
  if (useScene.getState().dirtyNodes.has(id)) runWallBuildFrame(curtainWallGeometryAdapter)
  expect(useScene.getState().dirtyNodes.has(id)).toBe(false)
}
